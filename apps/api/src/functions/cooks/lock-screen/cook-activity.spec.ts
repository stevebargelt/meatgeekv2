import type { ApnsRequest } from '../../../shared/apns/apns-transport';
import type { StoredCookDocument } from '../../../shared/cosmos/cooks-repository';
import type { recordTargetsReachedHandler } from '../record-targets-reached';
import { activityContentState, endCookActivity, updatePriority } from './cook-activity';
import { phoneToken } from '../notifications/fake-apns.testing';
import { at, COOK, Harness, logsOf, OWNER } from '../targets-harness.testing';

/**
 * #250 — the lock-screen activity's updates, through the reading-batch
 * handler with the fake APNs transport and the harness's fake clock.
 */

// The update interval and dismissal delay are module-level constants, set when
// the module loads. The tests that time them load a fresh copy inside the test
// so that StrykerJS, which switches mutants per test, runs them against each
// mutant of it; the copy loaded with this file keeps the values it was loaded with.
function freshEndCookActivity(): typeof endCookActivity {
  let end!: typeof endCookActivity;
  jest.isolateModules(() => {
    const module: typeof import('./cook-activity') = require('./cook-activity');
    end = module.endCookActivity;
  });
  return end;
}

function freshRecordTargetsReachedHandler(): typeof recordTargetsReachedHandler {
  let handler!: typeof recordTargetsReachedHandler;
  jest.isolateModules(() => {
    const module: typeof import('../record-targets-reached') = require('../record-targets-reached');
    handler = module.recordTargetsReachedHandler;
  });
  return handler;
}

interface Broadcast {
  channel: string;
  priority: string;
  event: string;
  timestamp: number;
  staleDate?: number;
  dismissalDate?: number;
  state: Record<string, unknown>;
  hasAlert: boolean;
}

function broadcasts(sent: readonly ApnsRequest[]): Broadcast[] {
  return sent
    .filter(r => r.path?.startsWith('/4/broadcasts/'))
    .map(r => {
      const aps = (JSON.parse(r.body) as { aps: Record<string, unknown> }).aps;
      return {
        channel: r.headers['apns-channel-id'],
        priority: r.headers['apns-priority'],
        event: aps['event'] as string,
        timestamp: aps['timestamp'] as number,
        staleDate: aps['stale-date'] as number | undefined,
        dismissalDate: aps['dismissal-date'] as number | undefined,
        state: aps['content-state'] as Record<string, unknown>,
        hasAlert: 'alert' in aps,
      };
    });
}

const last = <T>(items: readonly T[]): T | undefined => items[items.length - 1];

const secondsAt = (n: number) => Math.floor(Date.parse(at(n)) / 1000);

describe('#250: the lock screen is kept current through the cook broadcast channel', () => {
  it('creates the cook channel on its first reading, stores it on the cook, and sends an update to it', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });

    await h.send({ n: 1, smokerTemp: 224, food1Temp: 150 });

    const created = h.lockScreen.sent.filter(r => r.path?.endsWith('/channels'));
    expect(created).toHaveLength(1);
    expect(JSON.parse(created[0].body)).toEqual({
      'message-storage-policy': 0,
      'push-type': 'LiveActivity',
    });
    expect(created[0].authority).toBe('https://api-manage-broadcast.sandbox.push.apple.com:2195');
    expect((await h.cook()).liveActivityChannelId).toBe('channel-1');
    const [update] = broadcasts(h.lockScreen.sent);
    expect(update).toMatchObject({ channel: 'channel-1', event: 'update', priority: '5' });
    expect(update.state).toEqual({
      smokerTemp: 224,
      food1Temp: 150,
      targetTemps: { probe1: 203 },
      cutNames: { probe1: 'Food 1' },
      temperatureUnit: 'fahrenheit',
      readingTime: at(1),
      updatedAt: at(1),
    });
  });

  it('sends about one update a minute at low priority, not one per reading', async () => {
    const h = new Harness();
    h.handler = freshRecordTargetsReachedHandler();
    h.startCook({ probe1: 203 });

    // Readings every 5 s for two and a half minutes: 30 batches.
    for (let n = 1; n <= 30; n++) {
      await h.send({ n, food1Temp: 150 });
    }

    const updates = broadcasts(h.lockScreen.sent);
    expect(updates.map(u => u.timestamp)).toEqual([secondsAt(1), secondsAt(13), secondsAt(25)]);
    expect(updates.every(u => u.priority === '5' && !u.hasAlert)).toBe(true);
    expect(h.lockScreen.sent.filter(r => r.path?.endsWith('/channels'))).toHaveLength(1);
  });

  it('sets the stale date three minutes ahead on every update', async () => {
    const h = new Harness();
    h.startCook({});

    await h.send({ n: 1, smokerTemp: 225 });
    await h.send({ n: 13, smokerTemp: 226 });

    const updates = broadcasts(h.lockScreen.sent);
    expect(updates.map(u => u.staleDate! - u.timestamp)).toEqual([180, 180]);
  });

  it('sends a reached target at once at high priority, with no alert of its own', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });
    await h.registerPhone(phoneToken(1));

    await h.send({ n: 1, food1Temp: 200 });
    await h.send({ n: 2, food1Temp: 204 });
    await h.send({ n: 3, food1Temp: 205 });
    await h.send({ n: 4, food1Temp: 205 });

    const updates = broadcasts(h.lockScreen.sent);
    expect(updates.map(u => [u.timestamp, u.priority])).toEqual([
      [secondsAt(1), '5'],
      [secondsAt(3), '10'],
    ]);
    expect(updates[1].hasAlert).toBe(false);
    expect(updates[1].state['targetsReached']).toEqual({ probe1: at(3) });
    // The normal notification is the alert.
    expect(h.apple.titles()).toEqual(['Food 1 reached 203 °F']);
  });

  it('sends a reach at once at high priority when its reading arrives after a later update', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });
    // Readings arrive 10 s late: the update for reading 1 goes out at at(3).
    h.now = new Date(at(3));
    await h.sendAsIs({ n: 1, food1Temp: 200 });
    // Reading 3 confirms the reach: its time is no later than that update's.
    h.now = new Date(at(4));
    await h.sendAsIs({ n: 2, food1Temp: 204 });
    h.now = new Date(at(5));
    await h.sendAsIs({ n: 3, food1Temp: 205 });

    const updates = broadcasts(h.lockScreen.sent);
    expect(updates.map(u => u.priority)).toEqual(['5', '10']);
    expect(updates[1].state['targetsReached']).toEqual({ probe1: at(3) });
  });

  it('a failure in sending updates never fails the batch nor costs an alert', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });
    await h.registerPhone(phoneToken(1));
    h.lockScreen.broadcastAnswer = 'no-answer';

    await h.send({ n: 1, food1Temp: 204 });
    const context = await h.send({ n: 2, food1Temp: 205 });

    expect(h.apple.titles()).toEqual(['Food 1 reached 203 °F']);
    expect(logsOf(context).join('\n')).toContain('activityUpdates=0');
    // The channel is kept; the update is due again with the next batch.
    expect((await h.cook()).liveActivityChannelId).toBe('channel-1');
    h.lockScreen.broadcastAnswer = { status: 200 };
    await h.send({ n: 3, food1Temp: 205 });
    expect(last(broadcasts(h.lockScreen.sent))).toMatchObject({ priority: '10' });
  });

  it('missing APNs settings send no update and do not fail the batch', async () => {
    const h = new Harness();
    h.startCook({});
    const { events, context } = await import('../targets-harness.testing').then(m =>
      m.batchOf([{ n: 1, smokerTemp: 225 }])
    );
    const { recordTargetsReachedHandler } = await import('../record-targets-reached');

    await expect(
      recordTargetsReachedHandler(events, context, {
        ...h.deps,
        getActivityChannels: () => {
          throw new Error('APNS_KEY_ID_missing');
        },
      })
    ).resolves.toBeUndefined();
    expect((await h.cook()).liveActivityChannelId).toBeUndefined();
  });

  it('forgets a channel Apple no longer has, and makes a new one', async () => {
    const h = new Harness();
    h.startCook({});
    await h.send({ n: 1, smokerTemp: 225 });
    h.lockScreen.broadcastAnswer = { status: 410 };

    await h.send({ n: 13, smokerTemp: 225 });
    expect((await h.cook()).liveActivityChannelId).toBeUndefined();

    h.lockScreen.broadcastAnswer = { status: 200 };
    await h.send({ n: 14, smokerTemp: 225 });
    expect((await h.cook()).liveActivityChannelId).toBe('channel-2');
    // #252: no running activity is on channel-2, so the restart timer restarts them on it.
    expect((await h.repository.getStoredCook('owner-a', 'cook-1'))?.activityResubscribe).toBe(true);
  });

  it('a cook that is not running gets no update', async () => {
    const h = new Harness();
    h.startCook({}, 'completed');

    await h.send({ n: 1, smokerTemp: 225 });

    expect(h.lockScreen.sent).toHaveLength(0);
  });

  it('the end goes at once at high priority with the last temperatures, dismissed 15 minutes later, then the channel is deleted', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });
    await h.send({ n: 1, smokerTemp: 224, food1Temp: 187 });
    h.now = new Date(at(20));

    const stored = await h.repository.getStoredCook(OWNER, COOK);
    const result = await freshEndCookActivity()(
      { ...stored!, status: 'completed', endTime: at(20) },
      { getChannels: () => h.deps.getActivityChannels(), now: () => h.now }
    );

    expect(result).toEqual({ sent: true, deleted: true });
    const end = last(broadcasts(h.lockScreen.sent))!;
    expect(end).toMatchObject({ event: 'end', priority: '10', channel: 'channel-1' });
    expect(end.dismissalDate! - end.timestamp).toBe(15 * 60);
    expect(end.state).toMatchObject({
      smokerTemp: 224,
      food1Temp: 187,
      ended: true,
      endedAt: at(20),
      updatedAt: at(20),
    });
    const deleted = last(h.lockScreen.sent)!;
    expect(deleted.method).toBe('DELETE');
    expect(deleted.headers['apns-channel-id']).toBe('channel-1');
  });
});

describe('#371: the Smoker Range on the lock screen', () => {
  const now = new Date(at(10));
  const cook = (fields: Partial<StoredCookDocument>): StoredCookDocument => ({
    id: COOK,
    userId: OWNER,
    deviceId: 'smoker-a',
    name: 'Brisket',
    status: 'active',
    startTime: at(0),
    ...fields,
  });

  it('carries the Smoker Range, ± °F, with the Smoker Target', () => {
    const state = activityContentState(
      cook({ targetTemps: { grill: 250 }, smokerRange: 15 }),
      undefined,
      'celsius',
      now
    );
    expect(state.targetTemps).toEqual({ grill: 250 });
    expect(state.smokerRange).toBe(15);
  });

  it('carries the default ± 25 °F for a cook stored before #368', () => {
    const state = activityContentState(
      cook({ targetTemps: { grill: 225 } }),
      undefined,
      'fahrenheit',
      now
    );
    expect(state.smokerRange).toBe(25);
  });

  it("carries a returned cook's range with its smokerTarget", () => {
    const state = activityContentState(
      cook({ smokerTarget: 275, smokerRange: 30 }),
      undefined,
      'fahrenheit',
      now
    );
    expect(state.targetTemps).toEqual({ grill: 275 });
    expect(state.smokerRange).toBe(30);
  });

  it('sends no Smoker Range while the cook has no Smoker Target', () => {
    const state = activityContentState(cook({ smokerRange: 15 }), undefined, 'fahrenheit', now);
    expect(state).not.toHaveProperty('smokerRange');
  });

  it('sends no targets, reach or Cut names for a cook with no Cuts (#355, #380)', () => {
    const state = activityContentState(cook({ cuts: [] }), undefined, 'fahrenheit', now);
    expect(state).not.toHaveProperty('targetTemps');
    expect(state).not.toHaveProperty('targetsReached');
    expect(state).not.toHaveProperty('cutNames');
  });

  it("the broadcast update carries a started cook's range", async () => {
    const h = new Harness();
    h.startCook({ grill: 225 });
    await h.send({ n: 1, smokerTemp: 224 });
    expect(last(broadcasts(h.lockScreen.sent))?.state['smokerRange']).toBe(25);
  });
});

describe('#296: the open Alarm on the lock screen', () => {
  const now = new Date(at(40));
  const cook = (fields: Partial<StoredCookDocument>): StoredCookDocument => ({
    id: COOK,
    userId: OWNER,
    deviceId: 'smoker-a',
    name: 'Brisket',
    status: 'active',
    startTime: at(0),
    targetTemps: { grill: 225 },
    ...fields,
  });
  const raised = {
    id: `smokerOutOfRange:${at(27)}`,
    kind: 'smokerOutOfRange' as const,
    raisedAt: at(27),
    temperature: 300,
  };

  it('carries the open Alarm, without its id', () => {
    const state = activityContentState(cook({ alarms: [raised] }), undefined, 'fahrenheit', now);
    expect(state.alarm).toEqual({ kind: 'smokerOutOfRange', raisedAt: at(27), temperature: 300 });
    // No `acknowledgedAt` key at all while unacknowledged, not one set to undefined.
    expect(Object.keys(state.alarm!)).not.toContain('acknowledgedAt');
  });

  it('the end of a stopped cook carries no Alarm, even when the last update did', async () => {
    const h = new Harness();
    h.startCook({ grill: 225 });
    await h.send({ n: 1, smokerTemp: 225 });
    await h.send({ n: 2, smokerTemp: 225 });
    for (let n = 3; n <= 27; n++) {
      await h.send({ n, smokerTemp: 300 });
    }
    const stored = (await h.repository.getStoredCook(OWNER, COOK))!;
    expect((stored.activityState as { alarm?: unknown }).alarm).toBeDefined();

    await endCookActivity(
      { ...stored, status: 'completed', endTime: at(30) },
      { getChannels: () => h.deps.getActivityChannels(), now: () => h.now }
    );

    const end = last(broadcasts(h.lockScreen.sent))!;
    expect(end).toMatchObject({ event: 'end', state: { ended: true, smokerTemp: 300 } });
    expect(end.state).not.toHaveProperty('alarm');
  });

  it('carries when an open Alarm was acknowledged', () => {
    const state = activityContentState(
      cook({ alarms: [{ ...raised, acknowledgedAt: at(30) }] }),
      undefined,
      'fahrenheit',
      now
    );
    expect(state.alarm).toEqual({
      kind: 'smokerOutOfRange',
      raisedAt: at(27),
      temperature: 300,
      acknowledgedAt: at(30),
    });
  });

  it('carries no Alarm once it has cleared, nor with none', () => {
    const cleared = activityContentState(
      cook({ alarms: [{ ...raised, clearedAt: at(29) }] }),
      undefined,
      'fahrenheit',
      now
    );
    expect(cleared).not.toHaveProperty('alarm');
    expect(activityContentState(cook({}), undefined, 'fahrenheit', now)).not.toHaveProperty(
      'alarm'
    );
  });

  it('carries the open one of a history', () => {
    const second = {
      ...raised,
      id: `smokerOutOfRange:${at(35)}`,
      raisedAt: at(35),
      temperature: 160,
    };
    const state = activityContentState(
      cook({ alarms: [{ ...raised, clearedAt: at(29) }, second] }),
      undefined,
      'fahrenheit',
      now
    );
    expect(state.alarm).toEqual({ kind: 'smokerOutOfRange', raisedAt: at(35), temperature: 160 });
  });

  it('a cook running at deploy, whose last update carried no alarm, sends its open Alarm at once', () => {
    const sentBefore = { temperatureUnit: 'fahrenheit', updatedAt: at(39) };
    const running = cook({ activityState: sentBefore, activityUpdatedAt: at(39) });
    expect(updatePriority(running, now)).toBeUndefined();
    expect(updatePriority({ ...running, alarms: [raised] }, now)).toBe(10);
    // Sent once, it waits for the next minute update.
    const sent = activityContentState(
      { ...running, alarms: [raised] },
      undefined,
      'fahrenheit',
      now
    );
    const stored = sent as unknown as Record<string, unknown>;
    expect(
      updatePriority({ ...running, alarms: [raised], activityState: stored }, now)
    ).toBeUndefined();
  });

  it('sends a raised Alarm at once at high priority, and its clearing at once too', async () => {
    const h = new Harness();
    h.startCook({ grill: 225 });

    // Smoker Ready at reading 2, then out of Range from reading 3: the Alarm
    // is raised at reading 27, 2 minutes later.
    await h.send({ n: 1, smokerTemp: 225 });
    await h.send({ n: 2, smokerTemp: 225 });
    for (let n = 3; n <= 28; n++) {
      await h.send({ n, smokerTemp: 300 });
    }
    // Back inside on two readings: cleared at reading 30.
    await h.send({ n: 29, smokerTemp: 225 });
    await h.send({ n: 30, smokerTemp: 225 });
    await h.send({ n: 31, smokerTemp: 225 });

    const updates = broadcasts(h.lockScreen.sent);
    expect(
      updates.map(u => [
        u.timestamp,
        u.priority,
        (u.state['alarm'] as { raisedAt?: string } | undefined)?.raisedAt,
      ])
    ).toEqual([
      [secondsAt(1), '5', undefined],
      [secondsAt(13), '5', undefined],
      [secondsAt(25), '5', undefined],
      [secondsAt(27), '10', at(27)],
      [secondsAt(30), '10', undefined],
    ]);
    expect(updates[3].state['alarm']).toEqual({
      kind: 'smokerOutOfRange',
      raisedAt: at(27),
      temperature: 300,
    });
    expect(updates.every(u => !u.hasAlert)).toBe(true);
  });

  it('an acknowledgement alone waits for the next minute update', async () => {
    const h = new Harness();
    h.startCook({ grill: 225 });
    await h.send({ n: 1, smokerTemp: 225 });
    await h.send({ n: 2, smokerTemp: 225 });
    for (let n = 3; n <= 27; n++) {
      await h.send({ n, smokerTemp: 300 });
    }
    const stored = await h.cook();
    await h.repository.updateActiveCook(OWNER, COOK, current => ({
      alarms: (current.alarms ?? []).map(a => ({ ...a, acknowledgedAt: at(28) })),
    }));
    expect(stored.alarms).toHaveLength(1);

    await h.send({ n: 28, smokerTemp: 300 });
    await h.send({ n: 39, smokerTemp: 300 });

    const updates = broadcasts(h.lockScreen.sent);
    expect(updates.slice(3).map(u => [u.timestamp, u.priority])).toEqual([
      [secondsAt(27), '10'],
      [secondsAt(39), '5'],
    ]);
    expect(updates[4].state['alarm']).toMatchObject({ acknowledgedAt: at(28) });
  });
});

describe('#829: the one "end, then delete" step', () => {
  const ENDED_COOK: StoredCookDocument = {
    id: 'cook-1',
    userId: 'owner-a',
    deviceId: 'smoker-a',
    name: 'Brisket',
    status: 'completed',
    startTime: '2026-12-07T12:00:00.000Z',
    liveActivityChannelId: 'channel-1',
  };

  function channels(options: { deleteThrows?: boolean } = {}) {
    const calls: string[] = [];
    return {
      calls,
      client: {
        createChannel: async () => ({ status: 201, channelId: 'unused' }),
        broadcast: async (push: { channelId: string }) => {
          calls.push(`broadcast ${push.channelId}`);
          return { accepted: true, status: 200 };
        },
        deleteChannel: async (channelId: string) => {
          calls.push(`delete ${channelId}`);
          if (options.deleteThrows) throw new Error('socket hang up');
          return { deleted: true, status: 204 };
        },
      },
    };
  }

  it('an end that cannot be built is not sent, and the channel is still deleted', async () => {
    const apple = channels();

    const result = await endCookActivity(ENDED_COOK, {
      getChannels: () => apple.client,
      now: () => {
        throw new Error('no clock');
      },
    });

    expect(result).toStrictEqual({ sent: false, deleted: true });
    expect(apple.calls).toEqual(['delete channel-1']);
  });

  it('a delete that throws answers not deleted', async () => {
    const apple = channels({ deleteThrows: true });

    const result = await endCookActivity(ENDED_COOK, {
      getChannels: () => apple.client,
      now: () => new Date('2026-12-07T13:00:00.000Z'),
    });

    expect(result).toStrictEqual({ sent: true, deleted: false });
  });

  it('no channels (APNs not configured), or no channel on the cook, sends nothing', async () => {
    const apple = channels();
    const unconfigured = await endCookActivity(ENDED_COOK, {
      getChannels: () => {
        throw new Error('APNS_KEY_ID_missing');
      },
      now: () => new Date('2026-12-07T13:00:00.000Z'),
    });
    const noChannel = await endCookActivity(
      { ...ENDED_COOK, liveActivityChannelId: undefined },
      { getChannels: () => apple.client, now: () => new Date('2026-12-07T13:00:00.000Z') }
    );

    expect(unconfigured).toStrictEqual({ sent: false, deleted: false });
    expect(noChannel).toStrictEqual({ sent: false, deleted: false });
    expect(apple.calls).toEqual([]);
  });
});
