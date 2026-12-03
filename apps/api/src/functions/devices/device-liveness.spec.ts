/**
 * #297 — each Device's `liveness` on GET /devices: its state (Live / Online /
 * Offline, or none for "Status unknown") and its latest Reading's time,
 * read from the real TemperaturesRepository over the in-memory container and
 * judged at an injected clock.
 */
import type { Device, DeviceConnection } from '@meatgeekv2/api-interfaces';

import {
  FakeTemperaturesContainer,
  TEMPERATURES_QUERY_CHARGE,
  routedDocument,
} from '../../shared/cosmos/fake-temperatures-container.testing';
import { TemperaturesRepository } from '../../shared/cosmos/temperatures-repository';
import { withLiveness } from './device-liveness';

const T0 = Date.parse('2026-12-03T12:00:00.000Z');
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();
const clock = (seconds: number): Date => new Date(T0 + seconds * 1000);

function device(
  id: string,
  state: DeviceConnection['state'],
  overrides: Partial<Device> = {}
): Device {
  return {
    id,
    userId: 'tid:oid',
    name: id,
    model: 'MeatGeek',
    isActive: true,
    configuration: { temperatureUnit: 'fahrenheit', pollingInterval: 5 },
    connection: { state, lastActivityAt: null },
    ...overrides,
  };
}

function setup() {
  const container = new FakeTemperaturesContainer();
  const repository = new TemperaturesRepository(container.asContainer());
  return { container, getTemperatures: () => repository };
}

/** A Reading the hub enqueued at `enqueued` seconds, stamped `stamped` seconds by the device. */
function seedReading(
  container: FakeTemperaturesContainer,
  deviceId: string,
  stamped: number,
  enqueued = stamped
): void {
  container.seed(
    routedDocument({
      deviceId,
      enqueuedTime: at(enqueued),
      body: { deviceId, timestamp: at(stamped), smokerTemp: 225 },
    })
  );
}

describe('#297 withLiveness', () => {
  it('a Reading 15 s old at a 5 s interval is Live, whatever IoT Hub says', async () => {
    const { container, getTemperatures } = setup();
    seedReading(container, 'a', 0);
    seedReading(container, 'b', 0);

    const result = await withLiveness(
      [device('a', 'disconnected'), device('b', 'unknown')],
      getTemperatures,
      clock(15)
    );

    expect(result.devices.map(d => d.liveness)).toEqual([
      { state: 'live', latestReadingAt: at(0) },
      { state: 'live', latestReadingAt: at(0) },
    ]);
  });

  it('at 16 s it is no longer Live: Online when connected, Offline when not', async () => {
    const { container, getTemperatures } = setup();
    seedReading(container, 'a', 0);
    seedReading(container, 'b', 0);
    seedReading(container, 'c', 0);

    const result = await withLiveness(
      [device('a', 'connected'), device('b', 'disconnected'), device('c', 'unknown')],
      getTemperatures,
      clock(16)
    );

    // Strict: an unknown state is an absent `state`, not `state: undefined`.
    expect(result.devices.map(d => d.liveness)).toStrictEqual([
      { state: 'online', latestReadingAt: at(0) },
      { state: 'offline', latestReadingAt: at(0) },
      { latestReadingAt: at(0) },
    ]);
    expect(result.devices[2].liveness).not.toHaveProperty('state');
    expect(result.counts).toEqual({ live: 0, online: 1, offline: 1, unknown: 1 });
  });

  it('the latest Reading is the newest one the hub enqueued', async () => {
    const { container, getTemperatures } = setup();
    seedReading(container, 'a', -60);
    seedReading(container, 'a', -2);

    const result = await withLiveness([device('a', 'connected')], getTemperatures, clock(0));

    expect(result.devices[0].liveness).toEqual({ state: 'live', latestReadingAt: at(-2) });
  });

  it('a Device with no Reading has latestReadingAt null', async () => {
    const { getTemperatures } = setup();

    const result = await withLiveness(
      [device('a', 'connected'), device('b', 'disconnected')],
      getTemperatures,
      clock(0)
    );

    expect(result.devices.map(d => d.liveness)).toEqual([
      { state: 'online', latestReadingAt: null },
      { state: 'offline', latestReadingAt: null },
    ]);
  });

  it('Readings from before the caller claimed the Device do not count', async () => {
    const { container, getTemperatures } = setup();
    seedReading(container, 'a', -5);

    const result = await withLiveness(
      [device('a', 'connected', { claimedAt: at(-1) })],
      getTemperatures,
      clock(0)
    );

    expect(result.devices[0].liveness).toEqual({ state: 'online', latestReadingAt: null });
    expect(container.queries[0].parameters).toContainEqual({ name: '@notBefore', value: at(-1) });
  });

  it('uses the Device reading interval, 30 s when it has none', async () => {
    const { container, getTemperatures } = setup();
    seedReading(container, 'a', 0);

    const result = await withLiveness(
      [device('a', 'connected', { configuration: undefined })],
      getTemperatures,
      clock(90)
    );

    expect(result.devices[0].liveness?.state).toBe('live');
  });

  it('a Readings read that fails makes that Device unknown; the others still answer', async () => {
    const { container, getTemperatures } = setup();
    seedReading(container, 'b', 0);
    const repository = getTemperatures();
    const read = repository.getLatestReading.bind(repository);
    jest.spyOn(repository, 'getLatestReading').mockImplementation(async (id, options) => {
      if (id === 'a') throw Object.assign(new Error('boom'), { code: 503 });
      return read(id, options);
    });

    const result = await withLiveness(
      [device('a', 'connected'), device('b', 'connected')],
      getTemperatures,
      clock(1)
    );

    expect(result.devices.map(d => d.liveness)).toStrictEqual([
      { latestReadingAt: null },
      { state: 'live', latestReadingAt: at(0) },
    ]);
    expect(result.counts).toEqual({ live: 1, online: 0, offline: 0, unknown: 1 });
  });

  it('a temperatures repository that cannot be built makes every Device unknown', async () => {
    const result = await withLiveness(
      [device('a', 'connected')],
      () => {
        throw new Error('no setting');
      },
      clock(0)
    );

    expect(result.devices[0].liveness).toStrictEqual({ latestReadingAt: null });
    expect(result.requestCharge).toBe(0);
  });

  it('adds up the RU of every Readings query', async () => {
    const { container, getTemperatures } = setup();
    seedReading(container, 'a', 0);

    const result = await withLiveness(
      [device('a', 'connected'), device('b', 'connected')],
      getTemperatures,
      clock(0)
    );

    expect(result.requestCharge).toBe(2 * TEMPERATURES_QUERY_CHARGE);
  });

  it('keeps every other field and the input order', async () => {
    const { getTemperatures } = setup();
    const devices = [device('b', 'connected'), device('a', 'disconnected')];

    const result = await withLiveness(devices, getTemperatures, clock(0));

    expect(result.devices.map(({ liveness: _liveness, ...rest }) => rest)).toEqual(devices);
  });
});
