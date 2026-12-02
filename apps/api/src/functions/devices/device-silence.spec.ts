import type { InvocationContext } from '@azure/functions';

import {
  FakeTemperaturesContainer,
  routedDocument,
} from '../../shared/cosmos/fake-temperatures-container.testing';
import { TemperaturesRepository } from '../../shared/cosmos/temperatures-repository';
import {
  DEVICE_SILENCE_MARKER,
  DEVICE_SILENCE_SCHEDULE,
  SILENT_AFTER_MS,
  checkDeviceSilence,
  deviceSilenceHandler,
  formatDeviceSilence,
  isSilent,
  type DeviceSilenceDeps,
} from './device-silence';

const NOW = new Date('2026-11-28T12:00:00.000Z');
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

/** Seeds one routed Reading for `deviceId`, enqueued and device-stamped `minutes` ago. */
function seedReading(
  temperatures: FakeTemperaturesContainer,
  deviceId: string,
  minutes: number
): void {
  temperatures.seed(routedDocument({ deviceId, enqueuedTime: minutesAgo(minutes) }));
}

function deps(temperatures: FakeTemperaturesContainer, deviceIds: string[]): DeviceSilenceDeps {
  return {
    listActiveCookDevices: async () => deviceIds,
    getTemperatures: () => new TemperaturesRepository(temperatures.asContainer()),
    now: () => NOW,
  };
}

/** The devices whose newest Reading the check asked for, in order. */
function readDevices(temperatures: FakeTemperaturesContainer): unknown[] {
  return temperatures.queries.map(q => q.options['partitionKey']);
}

function fakeContext(): InvocationContext & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    invocationId: 'inv-1',
    log: (message: string) => lines.push(message),
    error: (message: string) => errors.push(message),
  } as unknown as InvocationContext & { lines: string[]; errors: string[] };
}

describe('isSilent', () => {
  it('is silent when the newest Reading is at least SILENT_AFTER_MS old', () => {
    expect(SILENT_AFTER_MS).toBe(10 * 60_000);
    expect(isSilent(minutesAgo(10), NOW)).toBe(true);
    expect(isSilent(minutesAgo(45), NOW)).toBe(true);
  });

  it('is silent when the device has no Reading at all', () => {
    expect(isSilent(null, NOW)).toBe(true);
  });

  it('is not silent while the newest Reading is under SILENT_AFTER_MS old', () => {
    expect(isSilent(new Date(NOW.getTime() - SILENT_AFTER_MS + 1).toISOString(), NOW)).toBe(false);
    expect(isSilent(minutesAgo(0), NOW)).toBe(false);
  });

  it('is not silent when the device clock stamps the Reading ahead of now', () => {
    expect(isSilent(minutesAgo(-2), NOW)).toBe(false);
  });
});

describe('checkDeviceSilence', () => {
  it('counts a device that sent no Reading for SILENT_AFTER_MS as silent, connected or not (#427)', async () => {
    // pi-stuck stays connected to IoT Hub (the pusher runs) but its collector
    // stopped: the twin would say Connected, the Readings say silent.
    const temperatures = new FakeTemperaturesContainer();
    seedReading(temperatures, 'pi-stuck', 30);
    seedReading(temperatures, 'pi-stuck', 12);

    const counts = await checkDeviceSilence(deps(temperatures, ['pi-stuck']));

    expect(counts).toEqual({
      activeCooks: 1,
      silent: 1,
      reporting: 0,
      unknown: 0,
      silentDevices: ['pi-stuck'],
    });
  });

  it('does not count a device whose newest Reading is recent, even during a network blip', async () => {
    // pi-blip's twin would say Disconnected right now; it sent a Reading
    // 2 minutes ago and its queue resends what it buffers, so it is not silent.
    const temperatures = new FakeTemperaturesContainer();
    seedReading(temperatures, 'pi-blip', 20);
    seedReading(temperatures, 'pi-blip', 2);

    const counts = await checkDeviceSilence(deps(temperatures, ['pi-blip']));

    expect(counts).toEqual({
      activeCooks: 1,
      silent: 0,
      reporting: 1,
      unknown: 0,
      silentDevices: [],
    });
  });

  it('reads only the devices that hold an active cook', async () => {
    const temperatures = new FakeTemperaturesContainer();
    seedReading(temperatures, 'pi-cooking-ok', 1);
    seedReading(temperatures, 'pi-cooking-dead', 20);
    // pi-never-sent holds an active cook and has no Reading at all.
    // Off between cooks: quiet for days, but holds no active cook, so the
    // listing never returns it. That the listing returns only `active` cooks is
    // proven in shared/cosmos/active-cook-devices.spec.ts; this proves the
    // check reads only what the listing returns.
    seedReading(temperatures, 'pi-off', 3000);

    const counts = await checkDeviceSilence(
      deps(temperatures, ['pi-cooking-ok', 'pi-cooking-dead', 'pi-never-sent'])
    );

    expect(counts).toEqual({
      activeCooks: 3,
      silent: 2,
      reporting: 1,
      unknown: 0,
      silentDevices: ['pi-cooking-dead', 'pi-never-sent'],
    });
    expect(readDevices(temperatures)).toEqual([
      'pi-cooking-ok',
      'pi-cooking-dead',
      'pi-never-sent',
    ]);
    expect(readDevices(temperatures)).not.toContain('pi-off');
  });

  it('measures from the newest Reading, not the newest document that fails to map', async () => {
    const temperatures = new FakeTemperaturesContainer();
    seedReading(temperatures, 'pi-1', 30);
    // A newer document under another hub identity is not this device's Reading.
    temperatures.seed(
      routedDocument({ deviceId: 'pi-1', enqueuedTime: minutesAgo(1), systemDeviceId: 'pi-2' })
    );

    const counts = await checkDeviceSilence(deps(temperatures, ['pi-1']));

    expect(counts.silentDevices).toEqual(['pi-1']);
  });

  it("measures the age from the Reading's own timestamp, else from its enqueued time", async () => {
    const temperatures = new FakeTemperaturesContainer();
    // Enqueued a minute ago, stamped 12 minutes ago by the device clock: silent.
    temperatures.seed(
      routedDocument({
        deviceId: 'pi-clock-behind',
        enqueuedTime: minutesAgo(1),
        body: { timestamp: minutesAgo(12), smokerTemp: 225 },
      })
    );
    // Enqueued 12 minutes ago, stamped a minute ago: reporting.
    temperatures.seed(
      routedDocument({
        deviceId: 'pi-clock-ahead',
        enqueuedTime: minutesAgo(12),
        body: { timestamp: minutesAgo(1), smokerTemp: 225 },
      })
    );
    // No timestamp in the body: the enqueued time counts.
    temperatures.seed(
      routedDocument({
        deviceId: 'pi-no-clock-old',
        enqueuedTime: minutesAgo(12),
        body: { smokerTemp: 225 },
      })
    );
    temperatures.seed(
      routedDocument({
        deviceId: 'pi-no-clock-new',
        enqueuedTime: minutesAgo(1),
        body: { smokerTemp: 225 },
      })
    );

    const counts = await checkDeviceSilence(
      deps(temperatures, [
        'pi-clock-behind',
        'pi-clock-ahead',
        'pi-no-clock-old',
        'pi-no-clock-new',
      ])
    );

    expect(counts).toEqual({
      activeCooks: 4,
      silent: 2,
      reporting: 2,
      unknown: 0,
      silentDevices: ['pi-clock-behind', 'pi-no-clock-old'],
    });
  });

  it('reads each device once even when it holds more than one active cook', async () => {
    const temperatures = new FakeTemperaturesContainer();
    seedReading(temperatures, 'pi-1', 30);

    const counts = await checkDeviceSilence(deps(temperatures, ['pi-1', 'pi-1']));

    expect(counts).toEqual({
      activeCooks: 2,
      silent: 1,
      reporting: 0,
      unknown: 0,
      silentDevices: ['pi-1'],
    });
    expect(readDevices(temperatures)).toEqual(['pi-1']);
  });

  it('counts a device whose Readings cannot be read as unknown, not silent, and reads the rest', async () => {
    const temperatures = new FakeTemperaturesContainer();
    seedReading(temperatures, 'pi-2', 30);
    temperatures.failNext(503);

    const counts = await checkDeviceSilence(deps(temperatures, ['pi-1', 'pi-2']));

    expect(counts).toEqual({
      activeCooks: 2,
      silent: 1,
      reporting: 0,
      unknown: 1,
      silentDevices: ['pi-2'],
    });
  });

  it('with no active cooks reads no Reading', async () => {
    const temperatures = new FakeTemperaturesContainer();
    const counts = await checkDeviceSilence(deps(temperatures, []));
    expect(counts).toEqual({
      activeCooks: 0,
      silent: 0,
      reporting: 0,
      unknown: 0,
      silentDevices: [],
    });
    expect(temperatures.queries).toEqual([]);
  });
});

describe('formatDeviceSilence', () => {
  it('is the marker, the counts, then the silent device ids: the alert query extracts silent=<n>', () => {
    expect(DEVICE_SILENCE_MARKER).toBe('deviceSilence');
    const line = formatDeviceSilence({
      activeCooks: 3,
      silent: 2,
      reporting: 1,
      unknown: 0,
      silentDevices: ['sim-b', 'sim-a'],
    });
    expect(line).toBe(
      'deviceSilence activeCooks=3 silent=2 reporting=1 unknown=0 silentDevices=sim-a,sim-b'
    );
    // The alert's query, in apps/infrastructure/modules/monitoring/main.tf.
    expect(line.startsWith('deviceSilence ')).toBe(true);
    expect(/silent=(\d+)/.exec(line)?.[1]).toBe('2');
  });

  it('ends in an empty silentDevices= when no device is silent', () => {
    expect(
      formatDeviceSilence({
        activeCooks: 1,
        silent: 0,
        reporting: 1,
        unknown: 0,
        silentDevices: [],
      })
    ).toBe('deviceSilence activeCooks=1 silent=0 reporting=1 unknown=0 silentDevices=');
  });
});

describe('deviceSilenceHandler', () => {
  it('runs every 5 minutes', () => {
    expect(DEVICE_SILENCE_SCHEDULE).toBe('0 */5 * * * *');
  });

  it('logs one line: the counts and the silent device ids, never a reporting one (#345)', async () => {
    const temperatures = new FakeTemperaturesContainer();
    seedReading(temperatures, 'sim-silent', 20);
    seedReading(temperatures, 'pi-reporting', 1);
    const context = fakeContext();

    await deviceSilenceHandler(
      {} as never,
      context,
      deps(temperatures, ['pi-reporting', 'sim-silent'])
    );

    expect(context.lines).toEqual([
      'deviceSilence activeCooks=2 silent=1 reporting=1 unknown=0 silentDevices=sim-silent',
    ]);
    expect(context.lines.join(' ')).not.toContain('pi-reporting');
  });

  it('logs an error and does not throw when the active cooks cannot be listed', async () => {
    const context = fakeContext();
    const failing: DeviceSilenceDeps = {
      listActiveCookDevices: async () => {
        throw Object.assign(new Error('secret cosmos text'), { statusCode: 503 });
      },
      getTemperatures: () =>
        new TemperaturesRepository(new FakeTemperaturesContainer().asContainer()),
      now: () => NOW,
    };

    await expect(deviceSilenceHandler({} as never, context, failing)).resolves.toBeUndefined();

    expect(context.lines).toEqual([]);
    expect(context.errors).toEqual(['deviceSilence failed: active cooks not listed']);
  });
});
