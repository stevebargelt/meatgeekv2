/**
 * #296 — the timer that sends an open Alarm's Notification and repeats it
 * every 2 minutes until it is acknowledged or cleared, with no Reading
 * arriving. A fake clock, a fake store and a fake APNs; no test waits on real
 * time.
 */
import type { PushRequest, PushResult } from '../../shared/apns/apns-client';
import type { StoredCookDocument } from '../../shared/cosmos/cooks-repository';
import type { StoredPushToken } from '../../shared/cosmos/push-tokens-repository';
import { ALARM_CATEGORY, type Alarm } from './alarm-rule';
import {
  ALARM_NOTIFICATIONS_SCHEDULE,
  sendDueAlarmNotifications,
  type AlarmNotificationsDeps,
} from './alarm-notifications';

const RAISED = '2026-12-01T18:00:00.000Z';
const at = (seconds: number) => new Date(Date.parse(RAISED) + seconds * 1000);

const alarm = (overrides: Partial<Alarm> = {}): Alarm => ({
  id: `smokerOutOfRange:${RAISED}`,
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

const phone = (n: number): StoredPushToken => ({
  id: `id-${n}`,
  token: `device-${n}`,
  registeredAt: RAISED,
});

const ok: PushResult = { accepted: true, status: 200 };

function world(
  start: StoredCookDocument,
  options: { phones?: StoredPushToken[]; answer?: (push: PushRequest) => PushResult } = {}
) {
  let current = start;
  let now = at(0);
  const sent: PushRequest[] = [];
  const removed: string[] = [];
  const answer = options.answer ?? (() => ok);
  const deps: AlarmNotificationsDeps = {
    getRepository: () => ({
      listCooksWithUnacknowledgedAlarms: async () =>
        current.status === 'active'
          ? [{ id: current.id, userId: current.userId, deviceId: current.deviceId }]
          : [],
      getStoredCook: async () => current,
      updateActiveCook: async (_u, _i, change) => {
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
    getPushTokens: () => ({
      listTokens: async () => ({ tokens: options.phones ?? [phone(1), phone(2)], requestCharge: 0 }),
      remove: async (_u, tokenId) => {
        removed.push(tokenId);
        return { removed: true, requestCharge: 0 };
      },
    }),
    getApns: () => ({
      send: async push => {
        sent.push(push);
        return answer(push);
      },
    }),
    temperatureUnitOf: async () => 'fahrenheit',
    now: () => now,
  };
  return {
    deps,
    sent,
    removed,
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

  it('sends a raised Alarm to every phone as a time-sensitive push with its Acknowledge action', async () => {
    const w = world(cook());
    const sweep = await w.tick(10);

    expect(w.sent.map(p => p.deviceToken)).toEqual(['device-1', 'device-2']);
    expect(w.sent[0]).toMatchObject({ pushType: 'alert', priority: 10 });
    expect(w.sent[0].payload).toEqual({
      aps: {
        alert: { title: 'Sunday brisket: Smoker out of Range at 300 °F (target 225 °F)' },
        sound: 'default',
        'interruption-level': 'time-sensitive',
        'thread-id': 'cook-1',
        category: ALARM_CATEGORY,
      },
      cookId: 'cook-1',
      alarmId: `smokerOutOfRange:${RAISED}`,
    });
    expect(w.current().alarmsStored?.notifiedAt).toEqual({
      [`smokerOutOfRange:${RAISED}`]: at(10).toISOString(),
    });
    expect(sweep).toMatchObject({ cooks: 1, notified: 1, accepted: 2 });
  });

  it('repeats every 2 minutes with no Reading arriving: nothing at 1:59, again at 2:00', async () => {
    const w = world(cook());
    await w.tick(0);
    await w.tick(119);
    expect(w.sent).toHaveLength(2);
    await w.tick(120);
    expect(w.sent).toHaveLength(4);
    await w.tick(239);
    expect(w.sent).toHaveLength(4);
    await w.tick(240);
    expect(w.sent).toHaveLength(6);
  });

  it('stops repeating once the Alarm is acknowledged', async () => {
    const w = world(cook());
    await w.tick(0);
    w.set({ ...w.current(), alarms: [alarm({ acknowledgedAt: at(30).toISOString() })] });
    await w.tick(120);
    await w.tick(240);
    expect(w.sent).toHaveLength(2);
  });

  it('stops once the Alarm clears, and forgets its Notification time', async () => {
    const w = world(cook());
    await w.tick(0);
    w.set({ ...w.current(), alarms: [alarm({ clearedAt: at(60).toISOString() })] });
    await w.tick(120);
    expect(w.sent).toHaveLength(2);
  });

  it('sends nothing for a stopped Cook', async () => {
    const w = world(cook());
    await w.tick(0);
    w.set({ ...w.current(), status: 'completed' });
    await w.tick(120);
    expect(w.sent).toHaveLength(2);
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
    await w.tick(0);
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
    expect(w.sent).toHaveLength(4);
    expect(w.current().alarmsStored?.notifiedAt).toEqual({
      [`smokerOutOfRange:${RAISED}`]: at(30).toISOString(),
    });
  });

  it('sends again on the next tick when a phone got no answer from Apple', async () => {
    let unavailable = true;
    const w = world(cook(), {
      answer: push =>
        push.deviceToken === 'device-2' && unavailable ? { accepted: false, status: 503 } : ok,
    });
    await w.tick(0);
    expect(w.current().alarmsStored?.notifiedAt).toBeUndefined();
    unavailable = false;
    await w.tick(30);
    expect(w.sent).toHaveLength(4);
    expect(w.current().alarmsStored?.notifiedAt).toEqual({
      [`smokerOutOfRange:${RAISED}`]: at(30).toISOString(),
    });
  });

  it('deletes a dead phone token and counts the Notification as sent', async () => {
    const w = world(cook(), {
      answer: push =>
        push.deviceToken === 'device-1' ? { accepted: false, status: 410, reason: 'Unregistered' } : ok,
    });
    await w.tick(0);
    expect(w.removed).toEqual(['id-1']);
    expect(w.current().alarmsStored?.notifiedAt).toBeDefined();
  });

  it('records a Notification for an owner with no phones, so nothing piles up', async () => {
    const w = world(cook(), { phones: [] });
    await w.tick(0);
    expect(w.sent).toHaveLength(0);
    expect(w.current().alarmsStored?.notifiedAt).toBeDefined();
  });

  it('shows the temperatures in the device unit', async () => {
    const w = world(cook());
    w.deps.temperatureUnitOf = async () => 'celsius';
    await w.tick(0);
    expect((w.sent[0].payload as { aps: { alert: { title: string } } }).aps.alert.title).toBe(
      'Sunday brisket: Smoker out of Range at 148.9 °C (target 107.2 °C)'
    );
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
    expect(w.sent).toHaveLength(2);
  });
});
