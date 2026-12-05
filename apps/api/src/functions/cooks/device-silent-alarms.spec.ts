/**
 * #297 — the timer that raises the Device Silent Alarm on a running cook
 * whose Device has not been Live for 2 minutes. A fake clock and a fake
 * store; no test waits on real time.
 */
import { InvocationContext, type Timer } from '@azure/functions';

import type { StoredCookDocument } from '../../shared/cosmos/cooks-repository';
import { COOK_CHANGED, signalROutput } from '../signalr/envelope';
import {
  DEVICE_SILENT_ALARMS_SCHEDULE,
  deviceSilentAlarmsHandler,
  raiseDeviceSilentAlarms,
  type DeviceSilentAlarmsDeps,
} from './device-silent-alarms';

const HEARD = '2026-12-04T18:00:00.000Z';
const at = (seconds: number): Date => new Date(Date.parse(HEARD) + seconds * 1000);
const INVOCATION = 'inv-760';

function cook(overrides: Partial<StoredCookDocument> = {}): StoredCookDocument {
  return {
    id: 'cook-1',
    userId: 'owner-a',
    deviceId: 'smoker-a',
    name: 'Sunday brisket',
    status: 'active',
    startTime: '2026-12-04T12:00:00.000Z',
    targetTemps: { grill: 225 },
    alarmsStored: { deviceHeardAt: HEARD },
    ...overrides,
  };
}

/** One store of cooks by id, a clock and the Devices' reading intervals. */
function world(cooks: StoredCookDocument[], intervals: Record<string, number | undefined> = {}) {
  const current = new Map(cooks.map(c => [c.id, c]));
  let now = at(0);
  const deps: DeviceSilentAlarmsDeps = {
    getRepository: () => ({
      listActiveCooks: async () =>
        [...current.values()]
          .filter(c => c.status === 'active')
          .map(({ id, userId, deviceId }) => ({ id, userId, deviceId })),
      updateActiveCook: async (_userId, id, change) => {
        const stored = current.get(id);
        if (stored === undefined) throw new Error('cosmos unavailable');
        const fields = change(stored);
        if (fields === undefined) {
          return { outcome: 'unchanged', cook: stored, stored, requestCharge: 0 };
        }
        const next = { ...stored, ...fields };
        current.set(id, next);
        return { outcome: 'updated', cook: next, stored: next, requestCharge: 0 };
      },
    }),
    readingIntervalOf: async (_userId, deviceId) => intervals[deviceId],
    latestReadingAt: async () => undefined,
    now: () => now,
  };
  return {
    deps,
    cook: (id = 'cook-1') => current.get(id),
    setNow: (seconds: number) => {
      now = at(seconds);
    },
  };
}

describe('raiseDeviceSilentAlarms (#297)', () => {
  it('runs every 30 seconds, off the Alarm Notifications tick', async () => {
    expect(DEVICE_SILENT_ALARMS_SCHEDULE).toBe('15,45 * * * * *');
    // A module constant: read it from a fresh load too, so the mutation run
    // credits this test with it.
    await jest.isolateModulesAsync(async () => {
      const fresh = await import('./device-silent-alarms');
      expect(fresh.DEVICE_SILENT_ALARMS_SCHEDULE).toBe('15,45 * * * * *');
    });
  });

  it("raises nothing at 1:59 after the Device's Live window and the Alarm at 2:00", async () => {
    // A 10 s reading interval: Live for 30 s after the Reading arrived.
    const w = world([cook()], { 'smoker-a': 10 });

    w.setNow(30 + 119);
    await expect(raiseDeviceSilentAlarms(INVOCATION, w.deps)).resolves.toMatchObject({
      cooks: 1,
      raised: 0,
      failed: 0,
      messages: [],
    });
    expect(w.cook()?.alarms).toBeUndefined();

    w.setNow(30 + 120);
    await expect(raiseDeviceSilentAlarms(INVOCATION, w.deps)).resolves.toMatchObject({
      cooks: 1,
      raised: 1,
      failed: 0,
      // #760: the raise is a change the Owner sees.
      messages: [
        expect.objectContaining({
          target: COOK_CHANGED,
          userId: 'owner-a',
          arguments: [expect.objectContaining({ correlation: { id: INVOCATION } })],
        }),
      ],
    });
    const raisedAt = at(150).toISOString();
    expect(w.cook()?.alarms).toEqual([
      { id: `deviceSilent:${raisedAt}`, kind: 'deviceSilent', raisedAt },
    ]);

    // Raised once.
    w.setNow(600);
    await expect(raiseDeviceSilentAlarms(INVOCATION, w.deps)).resolves.toMatchObject({ raised: 0 });
    expect(w.cook()?.alarms).toHaveLength(1);
  });

  it('uses the default reading interval when the Device has none', async () => {
    // The default 30 s interval: Live for 90 s.
    const w = world([cook()]);

    w.setNow(90 + 119);
    await expect(raiseDeviceSilentAlarms(INVOCATION, w.deps)).resolves.toMatchObject({ raised: 0 });
    w.setNow(90 + 120);
    await expect(raiseDeviceSilentAlarms(INVOCATION, w.deps)).resolves.toMatchObject({ raised: 1 });
  });

  it("checks no cook whose Device's interval cannot be read, and the others still", async () => {
    // smoker-a sends every 120 s: the default window would call it silent.
    const w = world([cook(), cook({ id: 'cook-2', deviceId: 'smoker-b' })]);
    w.deps.readingIntervalOf = async (_userId, deviceId) => {
      if (deviceId === 'smoker-a') throw new Error('devices unavailable');
      return undefined;
    };

    w.setNow(90 + 120);
    await expect(raiseDeviceSilentAlarms(INVOCATION, w.deps)).resolves.toMatchObject({
      cooks: 2,
      raised: 1,
      failed: 1,
    });
    expect(w.cook()?.alarms).toBeUndefined();
    expect(w.cook('cook-2')?.alarms).toHaveLength(1);
  });

  it("counts a cook with no arrival stored from the Device's newest Reading", async () => {
    // Running when #297 deployed: started at 12:00, nothing stored since.
    const w = world([cook({ alarmsStored: undefined })]);
    w.deps.latestReadingAt = async () => HEARD;

    w.setNow(90 + 119);
    await expect(raiseDeviceSilentAlarms(INVOCATION, w.deps)).resolves.toMatchObject({ raised: 0 });
    w.setNow(90 + 120);
    await expect(raiseDeviceSilentAlarms(INVOCATION, w.deps)).resolves.toMatchObject({ raised: 1 });
  });

  it('checks no cook whose newest Reading cannot be read, and the others still', async () => {
    const w = world([
      cook({ alarmsStored: undefined }),
      cook({ id: 'cook-2', deviceId: 'smoker-b' }),
    ]);
    w.deps.latestReadingAt = async deviceId => {
      if (deviceId === 'smoker-a') throw new Error('readings unavailable');
      return undefined;
    };

    w.setNow(600);
    await expect(raiseDeviceSilentAlarms(INVOCATION, w.deps)).resolves.toMatchObject({
      cooks: 2,
      raised: 1,
      failed: 1,
    });
    expect(w.cook()?.alarms).toBeUndefined();
    expect(w.cook('cook-2')?.alarms).toHaveLength(1);
  });

  it('checks the other cooks when one cannot be written', async () => {
    const w = world([cook()]);
    const repository = w.deps.getRepository();
    w.deps.getRepository = () => ({
      ...repository,
      listActiveCooks: async () => [
        { id: 'missing', userId: 'owner-a', deviceId: 'smoker-a' },
        { id: 'cook-1', userId: 'owner-a', deviceId: 'smoker-a' },
      ],
    });

    w.setNow(600);
    await expect(raiseDeviceSilentAlarms(INVOCATION, w.deps)).resolves.toMatchObject({
      cooks: 2,
      raised: 1,
      failed: 1,
    });
  });

  it('never raises on a cook that stopped', async () => {
    const w = world([cook({ status: 'completed' })]);
    w.setNow(600);
    await expect(raiseDeviceSilentAlarms(INVOCATION, w.deps)).resolves.toMatchObject({
      cooks: 0,
      raised: 0,
      failed: 0,
    });
  });

  describe('deviceSilentAlarmsHandler', () => {
    const TIMER: Timer = {
      isPastDue: false,
      schedule: { adjustForDST: true },
      scheduleStatus: { last: HEARD, next: HEARD, lastUpdated: HEARD },
    };

    function logs() {
      const lines: Array<[string, string]> = [];
      const context = new InvocationContext({
        invocationId: 'inv-1',
        logHandler: (level, ...args) => lines.push([level, args.map(String).join(' ')]),
      });
      return { lines, context };
    }

    it('logs the counts of a tick that raised an Alarm, and sends it to the owner (#760)', async () => {
      const w = world([cook()]);
      w.setNow(600);
      const { lines, context } = logs();

      await deviceSilentAlarmsHandler(TIMER, context, w.deps);

      expect(lines).toEqual([['information', 'device-silent-alarms: cooks=1 raised=1 failed=0']]);
      expect(context.extraOutputs.get(signalROutput)).toEqual([
        expect.objectContaining({
          target: COOK_CHANGED,
          userId: 'owner-a',
          arguments: [expect.objectContaining({ correlation: { id: 'inv-1' } })],
        }),
      ]);
    });

    it('logs the counts of a tick where a cook could not be checked', async () => {
      const w = world([cook()]);
      w.deps.latestReadingAt = async () => {
        throw new Error('readings unavailable');
      };
      const { lines, context } = logs();

      await deviceSilentAlarmsHandler(TIMER, context, w.deps);

      expect(lines).toEqual([['information', 'device-silent-alarms: cooks=1 raised=0 failed=1']]);
    });

    it('logs nothing on a tick that raised nothing', async () => {
      const w = world([cook()]);
      const { lines, context } = logs();

      await deviceSilentAlarmsHandler(TIMER, context, w.deps);

      expect(lines).toEqual([]);
      expect(context.extraOutputs.get(signalROutput)).toEqual([]);
    });

    it('warns, without details, when the cooks cannot be listed', async () => {
      const w = world([cook()]);
      w.deps.getRepository = () => ({
        listActiveCooks: async () => {
          throw new Error('cosmos unavailable: secret detail');
        },
        updateActiveCook: async () => ({ outcome: 'notActive', requestCharge: 0 }),
      });
      const { lines, context } = logs();

      await deviceSilentAlarmsHandler(TIMER, context, w.deps);

      expect(lines).toEqual([
        ['warning', 'device-silent-alarms: the cooks could not be listed; retried in 30 seconds'],
      ]);
    });
  });
});
