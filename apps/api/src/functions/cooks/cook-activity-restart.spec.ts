/**
 * #252 — a long cook's lock-screen activity is restarted before iOS's 8 hours,
 * with a fake clock and fake APNs; no test waits on real time.
 */
import type { ActivityChannels, BroadcastRequest, PushResult } from '../../shared/apns/apns-client';
import type { StoredCookDocument } from '../../shared/cosmos/cooks-repository';
import type { StoredPushToken } from '../../shared/cosmos/push-tokens-repository';
import {
  ACTIVITY_RESTART_AFTER_MS,
  ACTIVITY_RESTART_SCHEDULE,
  activityRestartAfterMs,
  restartCookActivity,
  restartCutoff,
  restartDue,
} from './cook-activity-restart';
import type { InvocationContext, Timer } from '@azure/functions';

import {
  restartCookActivitiesHandler,
  restartDueCookActivities,
  type RestartCookActivitiesDeps,
} from './restart-cook-activities';

const START = '2026-11-28T06:00:00.000Z';
const at = (hours: number) => new Date(Date.parse(START) + hours * 60 * 60 * 1000);

function cook(overrides: Partial<StoredCookDocument> = {}): StoredCookDocument {
  return {
    id: 'cook-1',
    userId: 'owner-a',
    deviceId: 'smoker-a',
    name: 'Brisket',
    status: 'active',
    startTime: START,
    meatType: 'brisket',
    targetTemps: { probe1: 203 },
    liveActivityChannelId: 'channel-old',
    activityUpdatedAt: at(7.4).toISOString(),
    activityState: { temperatureUnit: 'fahrenheit', smokerTemp: 250, food1Temp: 180, updatedAt: at(7.4).toISOString() },
    ...overrides,
  };
}

const phone = (n: number, start = true): StoredPushToken => ({
  id: `id-${n}`,
  token: `device-${n}`,
  registeredAt: START,
  ...(start ? { activityStartToken: `start-${n}` } : {}),
});

function fakeApple(options: { channel?: string | undefined; startAccepted?: boolean } = {}) {
  const broadcasts: BroadcastRequest[] = [];
  const deleted: string[] = [];
  const starts: Array<{ token: string; payload: { aps: Record<string, unknown> } }> = [];
  const channels: ActivityChannels = {
    createChannel: async () => {
      const channelId = 'channel' in options ? options.channel : 'channel-new';
      return channelId === undefined ? { status: 500 } : { status: 201, channelId };
    },
    broadcast: async (request: BroadcastRequest): Promise<PushResult> => {
      broadcasts.push(request);
      return { accepted: true, status: 200 } as PushResult;
    },
    deleteChannel: async (id: string) => {
      deleted.push(id);
      return { deleted: true, status: 204 };
    },
  } as ActivityChannels;
  const apns = {
    startActivity: async (token: string, payload: unknown): Promise<PushResult> => {
      starts.push({ token, payload: payload as { aps: Record<string, unknown> } });
      return { accepted: options.startAccepted ?? true, status: options.startAccepted === false ? 400 : 200 } as PushResult;
    },
  };
  return { channels, apns, broadcasts, deleted, starts };
}

describe('when a restart is due', () => {
  it('is due half an hour before iOS ends the activity at 8 hours', () => {
    expect(ACTIVITY_RESTART_AFTER_MS).toBe(7.5 * 60 * 60 * 1000);
    expect(restartDue(cook(), at(7.49), ACTIVITY_RESTART_AFTER_MS)).toBe(false);
    expect(restartDue(cook(), at(7.5), ACTIVITY_RESTART_AFTER_MS)).toBe(true);
  });

  it('counts from the last restart once there has been one', () => {
    const restarted = cook({ activityStartedAt: at(7.5).toISOString() });
    expect(restartDue(restarted, at(14.9), ACTIVITY_RESTART_AFTER_MS)).toBe(false);
    expect(restartDue(restarted, at(15), ACTIVITY_RESTART_AFTER_MS)).toBe(true);
  });

  it('is never due for a stopped cook', () => {
    expect(restartDue(cook({ status: 'completed' }), at(9), ACTIVITY_RESTART_AFTER_MS)).toBe(false);
  });

  it('is due at once when the cook holds a channel no activity subscribed to', () => {
    expect(restartDue(cook({ activityResubscribe: true }), at(0.1), ACTIVITY_RESTART_AFTER_MS)).toBe(true);
    expect(
      restartDue(cook({ activityResubscribe: true, status: 'completed' }), at(0.1), ACTIVITY_RESTART_AFTER_MS)
    ).toBe(false);
  });

  it('runs every minute', () => {
    expect(ACTIVITY_RESTART_SCHEDULE).toBe('0 * * * * *');
  });

  it('the cutoff is the interval before now', () => {
    expect(restartCutoff(at(8), ACTIVITY_RESTART_AFTER_MS)).toBe(at(0.5).toISOString());
  });
});

describe('the dev-only interval setting', () => {
  it('shortens the interval in dev', () => {
    expect(
      activityRestartAfterMs({ MEATGEEK_ENVIRONMENT: 'dev', LIVE_ACTIVITY_RESTART_AFTER_MINUTES: '5' })
    ).toBe(5 * 60 * 1000);
  });

  it('is ignored outside dev', () => {
    expect(
      activityRestartAfterMs({ MEATGEEK_ENVIRONMENT: 'prod', LIVE_ACTIVITY_RESTART_AFTER_MINUTES: '5' })
    ).toBe(ACTIVITY_RESTART_AFTER_MS);
    expect(activityRestartAfterMs({ LIVE_ACTIVITY_RESTART_AFTER_MINUTES: '5' })).toBe(
      ACTIVITY_RESTART_AFTER_MS
    );
  });

  it.each(['', 'abc', '0', '-3'])('ignores %p', value => {
    expect(
      activityRestartAfterMs({ MEATGEEK_ENVIRONMENT: 'dev', LIVE_ACTIVITY_RESTART_AFTER_MINUTES: value })
    ).toBe(ACTIVITY_RESTART_AFTER_MS);
  });

  it('never lengthens it past the default', () => {
    expect(
      activityRestartAfterMs({ MEATGEEK_ENVIRONMENT: 'dev', LIVE_ACTIVITY_RESTART_AFTER_MINUTES: '600' })
    ).toBe(ACTIVITY_RESTART_AFTER_MS);
  });
});

describe('restartCookActivity', () => {
  const deps = (apple: ReturnType<typeof fakeApple>) => ({
    getChannels: () => apple.channels,
    getApns: () => apple.apns,
    now: () => at(7.5),
  });

  it('starts a fresh activity on each phone on a new channel, with a silent "Still cooking" banner', async () => {
    const apple = fakeApple();
    const outcome = await restartCookActivity(cook(), [phone(1), phone(2), phone(3, false)], 'fahrenheit', deps(apple));

    expect(outcome).toMatchObject({ started: 2, accepted: 2, endedOld: true });
    expect(apple.starts.map(s => s.token)).toEqual(['start-1', 'start-2']);
    const aps = apple.starts[0].payload.aps;
    expect(aps['event']).toBe('start');
    expect(aps['alert']).toEqual({ title: 'Still cooking: Brisket', body: 'Still on the lock screen' });
    expect(aps).not.toHaveProperty('sound');
    expect(aps['input-push-channel']).toBe('channel-new');
  });

  it('shows the same cook, its elapsed time from the cook start, and the last temperatures', async () => {
    const apple = fakeApple();
    await restartCookActivity(cook(), [phone(1)], 'fahrenheit', deps(apple));

    const aps = apple.starts[0].payload.aps;
    expect(aps['attributes']).toEqual({ cookId: 'cook-1', cookName: 'Brisket', startTime: START });
    expect(aps['content-state']).toMatchObject({
      smokerTemp: 250,
      food1Temp: 180,
      updatedAt: at(7.5).toISOString(),
    });
    expect(aps['content-state']).not.toHaveProperty('replaced');
  });

  it('ends the old activities with "replaced" and no dismissal date, then deletes the old channel', async () => {
    const apple = fakeApple();
    await restartCookActivity(cook(), [phone(1)], 'fahrenheit', deps(apple));

    expect(apple.broadcasts).toHaveLength(1);
    const end = apple.broadcasts[0];
    expect(end.channelId).toBe('channel-old');
    expect(end.priority).toBe(10);
    const aps = (end.payload as { aps: Record<string, unknown> }).aps;
    expect(aps['event']).toBe('end');
    expect(aps['content-state']).toMatchObject({ replaced: true, smokerTemp: 250 });
    expect(aps).not.toHaveProperty('dismissal-date');
    expect(apple.deleted).toEqual(['channel-old']);
  });

  it('records the new channel and the restart time', async () => {
    const outcome = await restartCookActivity(cook(), [phone(1)], 'fahrenheit', deps(fakeApple()));
    expect(outcome.write).toMatchObject({
      liveActivityChannelId: 'channel-new',
      activityStartedAt: at(7.5).toISOString(),
    });
  });

  it('records the restart even when no phone took it: the old activity says "Open MeatGeek to resume"', async () => {
    const apple = fakeApple({ startAccepted: false });
    const outcome = await restartCookActivity(cook(), [phone(1)], 'fahrenheit', deps(apple));
    expect(outcome).toMatchObject({ started: 1, accepted: 0, endedOld: true });
    expect(outcome.write?.activityStartedAt).toBe(at(7.5).toISOString());
  });

  it('sends nothing when no new channel can be made, so it is due again', async () => {
    const apple = fakeApple({ channel: undefined });
    const outcome = await restartCookActivity(cook(), [phone(1)], 'fahrenheit', deps(apple));
    expect(outcome.write).toBeUndefined();
    expect(apple.starts).toHaveLength(0);
    expect(apple.broadcasts).toHaveLength(0);
  });

  it('ends the old channel only after the new one is recorded', async () => {
    const apple = fakeApple();
    const seen: string[] = [];
    await restartCookActivity(cook(), [phone(1)], 'fahrenheit', {
      ...deps(apple),
      record: async write => {
        seen.push(`record ${write.liveActivityChannelId} after ${apple.broadcasts.length} ends`);
        return true;
      },
    });
    expect(seen).toEqual(['record channel-new after 0 ends']);
    expect(apple.broadcasts.map(b => b.channelId)).toEqual(['channel-old']);
  });

  it.each([
    ['does not land', async () => false],
    ['fails', async () => Promise.reject(new Error('Cosmos down'))],
  ])('when the record %s, ends the fresh activities at once and leaves the old channel alone', async (_name, record) => {
    const apple = fakeApple();
    const outcome = await restartCookActivity(cook(), [phone(1)], 'fahrenheit', { ...deps(apple), record });
    expect(outcome).toMatchObject({ recorded: false, endedOld: false });
    expect(apple.broadcasts).toHaveLength(1);
    expect(apple.broadcasts[0].channelId).toBe('channel-new');
    const aps = (apple.broadcasts[0].payload as { aps: Record<string, unknown> }).aps;
    expect(aps['event']).toBe('end');
    expect(aps['dismissal-date']).toBe(Math.floor(at(7.5).getTime() / 1000));
    expect(aps['content-state']).toMatchObject({ ended: true });
    expect(apple.deleted).toEqual(['channel-new']);
  });

  it('never throws', async () => {
    const outcome = await restartCookActivity(cook(), [phone(1)], 'fahrenheit', {
      getChannels: () => {
        throw new Error('APNs settings missing');
      },
      getApns: () => fakeApple().apns,
      now: () => at(7.5),
    });
    expect(outcome.write).toBeUndefined();
  });
});

describe('restartDueCookActivities (the timer)', () => {
  function world(stored: StoredCookDocument, now: Date, env: Record<string, string> = {}) {
    const apple = fakeApple();
    let current = { ...stored };
    const cutoffs: string[] = [];
    const deps: RestartCookActivitiesDeps = {
      getRepository: () => ({
        listActivityRestartsDue: async (cutoff: string) => {
          cutoffs.push(cutoff);
          return restartDue(current, now, activityRestartAfterMs(env))
            ? [{ id: current.id, userId: current.userId, deviceId: current.deviceId }]
            : [];
        },
        getStoredCook: async () => current,
        updateActiveCook: async (_u: string, _i: string, change: (c: StoredCookDocument) => Partial<StoredCookDocument> | undefined) => {
          const fields = change(current);
          if (fields) current = { ...current, ...fields };
          return { outcome: fields ? 'updated' : 'unchanged', requestCharge: 0 } as never;
        },
      }),
      getPushTokens: () => ({ listTokens: async () => ({ tokens: [phone(1)], requestCharge: 0 }) }),
      getChannels: () => apple.channels,
      getApns: () => apple.apns,
      temperatureUnitOf: async () => 'fahrenheit',
      restartAfterMs: () => activityRestartAfterMs(env),
      now: () => now,
    };
    return { apple, deps, cutoffs, current: () => current };
  }

  it('restarts a due cook with no readings arriving, and stores the new channel', async () => {
    const { apple, deps, current } = world(cook(), at(7.5));
    const sweep = await restartDueCookActivities(deps);
    expect(sweep).toEqual({ due: 1, restarted: 1, started: 1, accepted: 1 });
    expect(apple.starts).toHaveLength(1);
    expect(current().liveActivityChannelId).toBe('channel-new');
    expect(current().activityStartedAt).toBe(at(7.5).toISOString());
  });

  it('restarts at once on a channel an update made, and clears the mark', async () => {
    const { apple, deps, current } = world(cook({ activityResubscribe: true }), at(1));
    expect((await restartDueCookActivities(deps)).restarted).toBe(1);
    expect(apple.starts[0].payload.aps['input-push-channel']).toBe('channel-new');
    expect(current().activityResubscribe).toBeUndefined();
    expect(current().activityStartedAt).toBe(at(1).toISOString());
  });

  it('does nothing before the cook is due', async () => {
    const { apple, deps } = world(cook(), at(7));
    expect((await restartDueCookActivities(deps)).due).toBe(0);
    expect(apple.starts).toHaveLength(0);
  });

  it('after a restart, the next is due 7½ hours later, not sooner', async () => {
    const first = world(cook(), at(7.5));
    await restartDueCookActivities(first.deps);
    const second = world(first.current(), at(14));
    expect((await restartDueCookActivities(second.deps)).restarted).toBe(0);
  });

  it('restarts within minutes with the dev setting', async () => {
    const env = { MEATGEEK_ENVIRONMENT: 'dev', LIVE_ACTIVITY_RESTART_AFTER_MINUTES: '5' };
    const { deps, cutoffs } = world(cook(), at(5 / 60), env);
    expect((await restartDueCookActivities(deps)).restarted).toBe(1);
    expect(cutoffs).toEqual([START]);
  });

  it('does not overwrite a channel another writer stored in between', async () => {
    const w = world(cook(), at(7.5));
    const repository = w.deps.getRepository();
    const update = repository.updateActiveCook.bind(repository);
    w.deps.getRepository = () => ({
      ...repository,
      updateActiveCook: (u: string, i: string, change: (c: StoredCookDocument) => Partial<StoredCookDocument> | undefined) =>
        update(u, i, c => change({ ...c, liveActivityChannelId: 'channel-other' })),
    });
    const sweep = await restartDueCookActivities(w.deps);
    expect(w.current().liveActivityChannelId).toBe('channel-old');
    expect(sweep.restarted).toBe(0);
    expect(w.apple.broadcasts.map(b => b.channelId)).toEqual(['channel-new']);
    expect(w.apple.deleted).toEqual(['channel-new']);
  });

  it('a cook stopped between the read and the write gets no fresh activity left behind', async () => {
    const w = world(cook(), at(7.5));
    const repository = w.deps.getRepository();
    w.deps.getRepository = () => ({
      ...repository,
      updateActiveCook: async () => ({ outcome: 'notActive', requestCharge: 0 }),
    });
    const sweep = await restartDueCookActivities(w.deps);
    expect(sweep.restarted).toBe(0);
    expect(w.apple.broadcasts.map(b => b.channelId)).toEqual(['channel-new']);
    expect(w.apple.deleted).toEqual(['channel-new']);
  });

  describe('#510: the timer logs its channel calls through the invocation', () => {
    function invocation() {
      const logs: string[] = [];
      const warnings: string[] = [];
      const context = {
        log: (message: string) => void logs.push(message),
        warn: (message: string) => void warnings.push(message),
      } as unknown as InvocationContext;
      return { context, logs, warnings };
    }

    it('each channel call of a restart is one info line', async () => {
      const w = world(cook(), at(7.5));
      const { context, logs, warnings } = invocation();

      await restartCookActivitiesHandler({} as Timer, context, w.deps);

      expect(logs.filter(line => line.startsWith('activity channel call op='))).toEqual([
        'activity channel call op=create cookId=cook-1 status=201 channel=created',
        'activity channel call op=broadcast cookId=cook-1 status=200 event=end priority=10 apnsId=none',
        'activity channel call op=delete cookId=cook-1 status=204',
      ]);
      expect(warnings).toEqual([]);
    });

    it('a refused channel call is one warning', async () => {
      const w = world(cook(), at(7.5));
      const refusing = fakeApple({ channel: undefined });
      w.deps.getChannels = () => refusing.channels;
      const { context, warnings } = invocation();

      await restartCookActivitiesHandler({} as Timer, context, w.deps);

      expect(warnings).toEqual(['activity channel call failed op=create cookId=cook-1 status=500 reason=none']);
    });
  });
});
