/**
 * #296 — the timer that hands an open Alarm's Notification to the
 * Notifications module and repeats it every 2 minutes until it is acknowledged
 * or cleared, with no Reading arriving. Only the sweep is tested here: which
 * Cooks, what is recorded, and one Cook's failure not stopping the next. How a
 * Notification is worded and pushed is ./notifications/notifications.spec.ts.
 * A fake clock, a fake store and a fake Notifications module; no test waits on
 * real time.
 */
import type { InvocationContext, Timer } from '@azure/functions';

import type { StoredCookDocument } from '../../shared/cosmos/cooks-repository';
import type { Alarm } from './active-cook/active-cook';
import {
  ALARM_NOTIFICATIONS_SCHEDULE,
  alarmNotificationsHandler,
  sendDueAlarmNotifications,
  type AlarmNotificationsDeps,
} from './alarm-notifications';
import type { NotifyOutcome, NotifyRequest } from './notifications/notifications';

const RAISED = '2026-12-01T18:00:00.000Z';
const at = (seconds: number) => new Date(Date.parse(RAISED) + seconds * 1000);
const ALARM_ID = `smokerOutOfRange:${RAISED}`;

const alarm = (overrides: Partial<Alarm> = {}): Alarm => ({
  id: ALARM_ID,
  kind: 'smokerOutOfRange',
  raisedAt: RAISED,
  temperature: 300,
  ...overrides,
});

function cook(overrides: Partial<StoredCookDocument> = {}): StoredCookDocument {
  return {
    id: 'cook-1',
    userId: 'owner-a',
    deviceId: 'smoker-a',
    name: 'Sunday brisket',
    status: 'active',
    startTime: '2026-12-01T12:00:00.000Z',
    targetTemps: { grill: 225 },
    alarms: [alarm()],
    ...overrides,
  };
}

/** Every phone accepted every Notification. */
const delivered = (request: NotifyRequest): NotifyOutcome => ({
  sent: [...request.due],
  accepted: request.due.length,
  unanswered: 0,
  refused: 0,
  deadTokens: 0,
  unconfigured: 0,
});

function world(
  start: StoredCookDocument,
  outcome: (request: NotifyRequest) => NotifyOutcome = delivered
) {
  let current = start;
  let now = at(0);
  const requests: NotifyRequest[] = [];
  const calls = { writes: 0 };
  const deps: AlarmNotificationsDeps = {
    getRepository: () => ({
      listCooksWithUnacknowledgedAlarms: async () =>
        current.status === 'active'
          ? [{ id: current.id, userId: current.userId, deviceId: current.deviceId }]
          : [],
      getStoredCook: async () => current,
      updateActiveCook: async (_u, _i, change) => {
        calls.writes += 1;
        if (current.status !== 'active') return { outcome: 'notActive', requestCharge: 0 };
        const fields = change(current);
        if (fields) current = { ...current, ...fields };
        return {
          outcome: fields ? 'updated' : 'unchanged',
          cook: current,
          stored: current,
          requestCharge: 0,
        };
      },
    }),
    notifyOwner: async request => {
      requests.push(request);
      return outcome(request);
    },
    now: () => now,
  };
  return {
    deps,
    requests,
    calls,
    tick: async (seconds: number) => {
      now = at(seconds);
      return sendDueAlarmNotifications(deps);
    },
    current: () => current,
    set: (next: StoredCookDocument) => {
      current = next;
    },
  };
}

describe('#296 Alarm Notifications on a timer', () => {
  it('runs every 30 seconds', () => {
    expect(ALARM_NOTIFICATIONS_SCHEDULE).toBe('*/30 * * * * *');
  });

  it("hands a raised Alarm to the Notifications module for the cook's Owner, and records it as sent", async () => {
    const w = world(cook());
    const sweep = await w.tick(10);

    expect(w.requests).toEqual([
      {
        userId: 'owner-a',
        deviceId: 'smoker-a',
        cook: { id: 'cook-1', name: 'Sunday brisket' },
        due: [{ kind: 'smokerOutOfRange', alarmId: ALARM_ID, temperature: 300, smokerTarget: 225 }],
      },
    ]);
    expect(w.current().alarmsStored?.notifiedAt).toEqual({ [ALARM_ID]: at(10).toISOString() });
    expect(sweep).toEqual({
      cooks: 1,
      notified: 1,
      accepted: 1,
      unanswered: 0,
      refused: 0,
      deadTokens: 0,
      unconfigured: 0,
    });
    // Not again before the repeat.
    await w.tick(60);
    expect(w.requests).toHaveLength(1);
    expect(w.calls.writes).toBe(1);
  });

  it('records nothing when the cook stops between the read and the write', async () => {
    const w = world(cook());
    const deps = w.deps;
    const repository = deps.getRepository();
    deps.getRepository = () => ({
      ...repository,
      getStoredCook: async (userId, id) => {
        const read = await repository.getStoredCook(userId, id);
        w.set({ ...w.current(), status: 'completed' });
        return read;
      },
    });
    // The read saw it active, so it is sent once; the write finds it stopped.
    await expect(w.tick(0)).resolves.toMatchObject({ notified: 0 });
    expect(w.current().alarmsStored).toBeUndefined();
  });

  it('sends again on the next tick when recording the Notification fails after the pushes', async () => {
    const w = world(cook());
    const repository = w.deps.getRepository();
    let fail = true;
    w.deps.getRepository = () => ({
      ...repository,
      updateActiveCook: async (userId, id, change) => {
        if (fail) throw new Error('cosmos unavailable');
        return repository.updateActiveCook(userId, id, change);
      },
    });
    await expect(w.tick(0)).resolves.toMatchObject({ notified: 0 });
    expect(w.current().alarmsStored).toBeUndefined();
    fail = false;
    await w.tick(30);
    expect(w.requests).toHaveLength(2);
    expect(w.current().alarmsStored?.notifiedAt).toEqual({ [ALARM_ID]: at(30).toISOString() });
  });

  it('leaves a Notification not sent due for the next tick, and counts every answer', async () => {
    let answered = false;
    const w = world(cook(), request =>
      answered
        ? delivered(request)
        : {
            sent: [],
            accepted: 1,
            unanswered: 2,
            refused: 3,
            deadTokens: 4,
            unconfigured: 5,
          }
    );
    await expect(w.tick(0)).resolves.toEqual({
      cooks: 1,
      notified: 0,
      accepted: 1,
      unanswered: 2,
      refused: 3,
      deadTokens: 4,
      unconfigured: 5,
    });
    expect(w.calls.writes).toBe(0);
    answered = true;
    await w.tick(30);
    expect(w.current().alarmsStored?.notifiedAt).toEqual({ [ALARM_ID]: at(30).toISOString() });
  });

  it('one cook failing does not stop the next tick', async () => {
    const w = world(cook());
    const repository = w.deps.getRepository();
    let fail = true;
    w.deps.getRepository = () => ({
      ...repository,
      getStoredCook: async (userId, id) => {
        if (fail) throw new Error('cosmos unavailable');
        return repository.getStoredCook(userId, id);
      },
    });
    await expect(w.tick(0)).resolves.toMatchObject({ cooks: 1, notified: 0 });
    fail = false;
    await w.tick(30);
    expect(w.requests).toHaveLength(1);
  });

  it('sends nothing for a cook that stopped after it was listed', async () => {
    const w = world(cook());
    const repository = w.deps.getRepository();
    w.deps.getRepository = () => ({
      ...repository,
      listCooksWithUnacknowledgedAlarms: async () => [
        { id: 'cook-1', userId: 'owner-a', deviceId: 'smoker-a' },
      ],
    });
    w.set({ ...w.current(), status: 'completed' });

    await w.tick(0);

    expect(w.requests).toHaveLength(0);
  });

  it('sends nothing and writes nothing for an acknowledged Alarm', async () => {
    const w = world(cook({ alarms: [alarm({ acknowledgedAt: RAISED })] }));

    await expect(w.tick(0)).resolves.toMatchObject({ cooks: 1, notified: 0 });

    expect(w.requests).toHaveLength(0);
    expect(w.calls.writes).toBe(0);
  });

  it('counts nothing when the module writes nothing: the Alarm cleared between the read and the write', async () => {
    const w = world(cook());
    const repository = w.deps.getRepository();
    w.deps.getRepository = () => ({
      ...repository,
      updateActiveCook: async (userId, id, change) => {
        w.set({ ...w.current(), alarms: [alarm({ clearedAt: at(1).toISOString() })] });
        return repository.updateActiveCook(userId, id, change);
      },
    });

    await expect(w.tick(0)).resolves.toMatchObject({ notified: 0 });
  });

  describe('the timer handler', () => {
    function logs() {
      const lines: Array<['log' | 'warn', string]> = [];
      const context = {
        log: (line: string) => lines.push(['log', line]),
        warn: (line: string) => lines.push(['warn', line]),
      } as unknown as InvocationContext;
      return { lines, context };
    }

    it('logs the counts of a tick that found cooks', async () => {
      const w = world(cook(), () => ({
        sent: [],
        accepted: 1,
        unanswered: 2,
        refused: 3,
        deadTokens: 4,
        unconfigured: 5,
      }));
      const { lines, context } = logs();

      await alarmNotificationsHandler({} as Timer, context, w.deps);

      expect(lines).toEqual([
        [
          'log',
          'alarm-notifications: cooks=1 notified=0 accepted=1 unanswered=2 refused=3' +
            ' deadTokens=4 unconfigured=5',
        ],
      ]);
    });

    it('logs nothing on a tick with no cooks', async () => {
      const w = world(cook({ status: 'completed' }));
      const { lines, context } = logs();

      await alarmNotificationsHandler({} as Timer, context, w.deps);

      expect(lines).toEqual([]);
    });

    it('warns, without details, when the cooks cannot be listed', async () => {
      const w = world(cook());
      w.deps.getRepository = () => ({
        listCooksWithUnacknowledgedAlarms: async () => {
          throw new Error('cosmos unavailable: secret detail');
        },
        getStoredCook: async () => undefined,
        updateActiveCook: async () => ({ outcome: 'notActive', requestCharge: 0 }),
      });
      const { lines, context } = logs();

      await alarmNotificationsHandler({} as Timer, context, w.deps);

      expect(lines).toEqual([
        ['warn', 'alarm-notifications: the cooks could not be listed; retried in 30 seconds'],
      ]);
    });
  });
});
