/**
 * #829 — the Lock-screen Activity, driven through whole lives: a Cook is
 * started (`prepare`, then the real start batch, then `settleStart`), updated
 * by its Readings (`update`, its event recorded through `applyToActiveCook`),
 * restarted (`restart`) and ended (`end`). APNs and the push tokens are
 * fakes; the Cooks repository is the real one over FakeCooksContainer; the
 * clock is injected.
 */
import type { TemperatureReading } from '@meatgeekv2/api-interfaces';

import { ApnsConfigError } from '../../../shared/apns/apns-config';
import type {
  BroadcastRequest,
  ChannelCreateResult,
  ChannelDeleteResult,
  PushResult,
} from '../../../shared/apns/apns-client';
import {
  CooksRepository,
  type StartCookResult,
  type StoredCookDocument,
} from '../../../shared/cosmos/cooks-repository';
import type { DeviceOwnership } from '../../../shared/cosmos/devices-repository';
import { FakeCooksContainer } from '../../../shared/cosmos/fake-cooks-container.testing';
import { pushTokenId, type StoredPushToken } from '../../../shared/cosmos/push-tokens-repository';
import { startedFields, storedCookRules } from '../active-cook/active-cook';
import { applyToActiveCook } from '../active-cook/active-cook-write';
import { phoneToken } from '../notifications/fake-apns.testing';
import { deviceTemperatureUnit, type TemperatureUnit } from '../temperature-unit';
import { ACTIVITY_RESTART_AFTER_MS } from './cook-activity-restart';
import { lockScreenActivity, type LockScreenActivity } from './lock-screen-activity';

const OWNER = 'owner-a';
const DEVICE = 'smoker-a';
const COOK_ID = 'cook-1';
const START = new Date('2026-12-07T12:00:00.000Z');

interface Aps {
  event?: string;
  'content-state'?: Record<string, unknown>;
  'dismissal-date'?: number;
  'input-push-channel'?: string;
  alert?: { title: string; body: string };
}

/** A payload's `aps`, read the way Apple reads it: as JSON. */
function apsOf(payload: unknown): Aps {
  const parsed: { aps: Aps } = JSON.parse(JSON.stringify(payload ?? { aps: {} }));
  return parsed.aps;
}

/** Apple's channels and push-to-start, in memory. `calls` holds each call in order. */
class FakeApns {
  readonly calls: string[] = [];
  readonly broadcasts: BroadcastRequest[] = [];
  readonly starts: Array<{ token: string; aps: Aps }> = [];
  private made = 0;
  /** What the next broadcasts answer; accepted by default. */
  broadcastAnswer: () => Promise<PushResult> = async () => ({ accepted: true, status: 200 });
  createAnswer: (() => Promise<ChannelCreateResult>) | undefined;

  async createChannel(): Promise<ChannelCreateResult> {
    if (this.createAnswer) return this.createAnswer();
    this.made += 1;
    this.calls.push(`create channel-${this.made}`);
    return { channelId: `channel-${this.made}`, status: 201 };
  }

  async broadcast(push: BroadcastRequest): Promise<PushResult> {
    this.broadcasts.push(push);
    this.calls.push(`broadcast ${push.channelId} ${apsOf(push.payload).event} ${push.priority}`);
    return this.broadcastAnswer();
  }

  async deleteChannel(channelId: string): Promise<ChannelDeleteResult> {
    this.calls.push(`delete ${channelId}`);
    return { deleted: true, status: 204 };
  }

  async startActivity(token: string, payload: unknown): Promise<PushResult> {
    this.starts.push({ token, aps: apsOf(payload) });
    this.calls.push(`start ${token.slice(0, 4)}`);
    return { accepted: true, status: 200 };
  }
}

function phone(n: number): StoredPushToken {
  const token = phoneToken(n);
  return {
    id: pushTokenId(token),
    token,
    registeredAt: START.toISOString(),
    activityStartToken: phoneToken(n + 100),
  };
}

const ownedIn = (unit: TemperatureUnit | undefined) => async (): Promise<DeviceOwnership> => ({
  status: 'owned',
  device: {
    id: DEVICE,
    userId: OWNER,
    name: DEVICE,
    model: 'MeatGeek',
    isActive: true,
    ...(unit === undefined ? {} : { configuration: { temperatureUnit: unit, pollingInterval: 5 } }),
  },
  requestCharge: 1,
});

function world(
  options: {
    unit?: TemperatureUnit;
    phones?: StoredPushToken[];
    apnsConfigured?: boolean;
  } = {}
) {
  const apple = new FakeApns();
  const container = new FakeCooksContainer();
  const repository = new CooksRepository(container.asContainer(), storedCookRules);
  const warnings: string[] = [];
  const logs: string[] = [];
  const unitLookups: Array<[string, string]> = [];
  let now = START;
  const lookup = ownedIn(options.unit);
  const activity: LockScreenActivity = lockScreenActivity({
    getApns: () => {
      if (options.apnsConfigured === false) throw new ApnsConfigError('APNS_KEY_ID_missing');
      return apple;
    },
    listPushTokens: async userId => (userId === OWNER ? (options.phones ?? [phone(1)]) : []),
    temperatureUnitOf: (userId, deviceId, given) => {
      unitLookups.push([userId, deviceId]);
      return deviceTemperatureUnit(userId, deviceId, given ?? lookup);
    },
    getStoredCook: (userId, cookId) => repository.getStoredCook(userId, cookId),
    restartAfterMs: () => ACTIVITY_RESTART_AFTER_MS,
    now: () => now,
    logger: { warn: m => void warnings.push(m), log: m => void logs.push(m) },
  });

  const newCook = (cuts?: Parameters<typeof startedFields>[0]['cuts']): StoredCookDocument => ({
    id: COOK_ID,
    userId: OWNER,
    deviceId: DEVICE,
    name: 'Brisket',
    status: 'active',
    startTime: START.toISOString(),
    ...startedFields({ smokerTarget: 225, cuts, at: START.toISOString() }),
  });

  /** A start as start-cook makes it: prepare, the batch, then settle. */
  async function start(
    cook: StoredCookDocument = newCook(),
    pushTokenId?: string
  ): Promise<{ result: StartCookResult; started: { attempted: number; accepted: number } }> {
    const channelId = await activity.prepare(cook.id);
    const prepared = channelId === undefined ? cook : { ...cook, liveActivityChannelId: channelId };
    const result = await repository.startCook(prepared);
    const settled = result.outcome === 'created' ? result.cook : prepared;
    const started = await activity.settleStart(settled, result.outcome, { pushTokenId });
    return { result, started };
  }

  const stored = async (): Promise<StoredCookDocument> => {
    const cook = await repository.getStoredCook(OWNER, COOK_ID);
    if (!cook) throw new Error('no stored cook');
    return cook;
  };

  /** One Readings batch, through the Active Cook rules, then the update. */
  async function readings(at: Date, reading: Partial<TemperatureReading>) {
    now = at;
    const full = { deviceId: DEVICE, timestamp: at.toISOString(), ...reading };
    await applyToActiveCook(
      { userId: OWNER, cookId: COOK_ID, correlationId: COOK_ID },
      { kind: 'readingsArrived', deviceId: DEVICE, readings: [full], arrivedAt: at },
      { repository }
    );
    const update = await activity.update(await stored(), full);
    if (update.event) {
      await applyToActiveCook(
        { userId: OWNER, cookId: COOK_ID, correlationId: COOK_ID },
        update.event,
        { repository }
      );
    }
    return update;
  }

  return {
    apple,
    container,
    repository,
    activity,
    warnings,
    logs,
    unitLookups,
    newCook,
    start,
    stored,
    readings,
    setNow: (at: Date) => void (now = at),
  };
}

/** The last entry: the newest call. */
function last<T>(list: readonly T[]): T | undefined {
  return list[list.length - 1];
}

const minutes = (n: number) => new Date(START.getTime() + n * 60 * 1000);

describe('start', () => {
  it('a created start keeps its channel and sends push-to-start to the other phones, skipping the calling one', async () => {
    const w = world({ phones: [phone(1), phone(2), phone(3)] });

    const { result, started } = await w.start(undefined, phone(1).id);

    expect(result.outcome).toBe('created');
    expect((await w.stored()).liveActivityChannelId).toBe('channel-1');
    expect(started).toEqual({ attempted: 2, accepted: 2 });
    expect(w.apple.starts.map(s => s.token)).toEqual([
      phone(2).activityStartToken,
      phone(3).activityStartToken,
    ]);
    expect(w.apple.starts[0].aps['input-push-channel']).toBe('channel-1');
    expect(w.apple.starts[0].aps.alert?.title).toBe('Cook started: Brisket');
    expect(w.logs).toEqual([
      `activity channel call op=create cookId=${COOK_ID} status=201 channel=created`,
    ]);
  });

  it.each([
    ['upper-case hex', phone(1).id.toUpperCase()],
    ['a letter before it', `x${phone(1).id}`],
    ['a letter after it', `${phone(1).id}x`],
    ['64 letters that are not hex', 'z'.repeat(64)],
    ['one hex digit', 'a'],
  ])('a token id that is %s excludes no phone, even one stored under it', async (_what, id) => {
    const w = world({ phones: [{ ...phone(1), id }, phone(2)] });

    const { started } = await w.start(undefined, id);

    expect(started).toEqual({ attempted: 2, accepted: 2 });
  });

  it('a replayed start deletes the channel it prepared, keeps the stored one, and pushes nothing', async () => {
    const w = world();
    await w.start();

    const { result, started } = await w.start();

    expect(result.outcome).toBe('replayed');
    expect(started).toEqual({ attempted: 0, accepted: 0 });
    expect((await w.stored()).liveActivityChannelId).toBe('channel-1');
    expect(w.apple.calls).toEqual([
      'create channel-1',
      `start ${phone(1).activityStartToken?.slice(0, 4)}`,
      'create channel-2',
      'delete channel-2',
    ]);
    expect(last(w.logs)).toBe(`activity channel call op=delete cookId=${COOK_ID} status=204`);
  });

  it('409 (another Cook holds the Device) deletes the prepared channel', async () => {
    const w = world();
    w.container.seedCookWithLock(OWNER, DEVICE, 'cook-other');

    const { result } = await w.start();

    expect(result.outcome).toBe('deviceBusy');
    expect(w.apple.calls).toEqual(['create channel-1', 'delete channel-1']);
  });

  it('422 (the same id, another body) is a replayed outcome, so its channel is deleted', async () => {
    const w = world();
    await w.start();

    const { result } = await w.start({ ...w.newCook(), name: 'Something else' });

    expect(result.outcome).toBe('replayed');
    expect(w.apple.calls.slice(-2)).toEqual(['create channel-2', 'delete channel-2']);
  });

  it("the push-to-start reuses the start's own ownership read for the unit", async () => {
    const w = world({ unit: 'fahrenheit' });
    const prepared = { ...w.newCook(), liveActivityChannelId: 'channel-x' };

    await w.activity.settleStart(prepared, 'created', {
      ownership: await ownedIn('celsius')(),
    });

    expect(w.apple.starts[0].aps['content-state']?.['temperatureUnit']).toBe('celsius');
  });
});

describe('update', () => {
  it('is sent at priority 5 when due, and not at all before the minute', async () => {
    const w = world();
    await w.start();

    const first = await w.readings(minutes(1), { smokerTemp: 220 });
    const early = await w.readings(minutes(1.5), { smokerTemp: 221 });
    const due = await w.readings(minutes(2), { smokerTemp: 222 });

    expect(first.sent).toBe(5);
    expect(early).toStrictEqual({});
    expect(due.sent).toBe(5);
    expect(w.apple.calls.filter(c => c.startsWith('broadcast'))).toEqual([
      'broadcast channel-1 update 5',
      'broadcast channel-1 update 5',
    ]);
    expect((await w.stored()).activityUpdatedAt).toBe(minutes(2).toISOString());
  });

  it('is sent at once at priority 10 on a reach', async () => {
    const w = world();
    await w.start(
      w.newCook([
        {
          id: 'cut-1',
          name: 'Brisket',
          meatType: 'brisket',
          weight: 12,
          foodPort: 1,
          milestones: [{ id: 'wrap', temperature: 165, action: 'Wrap' }],
        },
      ])
    );
    await w.readings(minutes(1), { smokerTemp: 225, food1Temp: 150 });
    // A reach is two Readings in a row at the Milestone's temperature.
    const one = await w.readings(minutes(1.1), { smokerTemp: 225, food1Temp: 166 });

    const reach = await w.readings(minutes(1.2), { smokerTemp: 225, food1Temp: 167 });

    expect(one).toEqual({});

    expect(reach.sent).toBe(10);
    expect(last(w.apple.calls)).toBe('broadcast channel-1 update 10');
  });

  it('the event names the channel the update read, so a newer one is not overwritten', async () => {
    const w = world();
    await w.start();
    const cook = await w.stored();
    w.setNow(minutes(1));

    const update = await w.activity.update(cook, { smokerTemp: 220 });

    expect(update.event).toMatchObject({ kind: 'activityUpdated', channelId: 'channel-1' });
  });

  it.each([
    ['410', { accepted: false, status: 410 }],
    ['BadChannelId', { accepted: false, status: 400, reason: 'BadChannelId' }],
  ])('a dead channel (%s) gives an event that clears it', async (_what, answer) => {
    const w = world();
    await w.start();
    w.apple.broadcastAnswer = async () => answer;

    const update = await w.readings(minutes(1), { smokerTemp: 220 });

    expect(update.sent).toBeUndefined();
    expect(update.event).toMatchObject({
      kind: 'activityUpdated',
      channelId: 'channel-1',
      fields: { liveActivityChannelId: undefined },
    });
    expect((await w.stored()).liveActivityChannelId).toBeUndefined();
  });

  it('with no channel, one is made and the event sets activityResubscribe', async () => {
    const w = world();
    w.apple.createAnswer = async () => ({ status: 500 });
    await w.start();
    w.apple.createAnswer = undefined;
    expect((await w.stored()).liveActivityChannelId).toBeUndefined();

    const update = await w.readings(minutes(1), { smokerTemp: 220 });

    expect(update.sent).toBe(5);
    expect(update.event).toMatchObject({
      kind: 'activityUpdated',
      channelId: undefined,
      fields: { liveActivityChannelId: 'channel-1', activityResubscribe: true },
    });
    const cook = await w.stored();
    expect(cook.liveActivityChannelId).toBe('channel-1');
    expect(cook.activityResubscribe).toBe(true);
  });

  it('a unit lookup that throws costs the update, as one warning naming the step', async () => {
    const warnings: string[] = [];
    const activity = lockScreenActivity({
      getApns: () => new FakeApns(),
      listPushTokens: async () => [],
      temperatureUnitOf: async () => {
        throw new Error('cosmos down');
      },
      getStoredCook: async () => undefined,
      restartAfterMs: () => ACTIVITY_RESTART_AFTER_MS,
      now: () => START,
      logger: { warn: m => void warnings.push(m), log: () => undefined },
    });

    const update = await activity.update(world().newCook(), { smokerTemp: 220 });

    expect(update).toStrictEqual({});
    expect(warnings).toEqual([`activity update failed cookId=${COOK_ID} step=unit reason=error`]);
  });

  it("is in the Device's unit, through deviceTemperatureUnit", async () => {
    const w = world({ unit: 'celsius' });
    await w.start();

    await w.readings(minutes(1), { smokerTemp: 220 });

    expect(last(w.unitLookups)).toEqual([OWNER, DEVICE]);
    const aps = apsOf(last(w.apple.broadcasts)?.payload);
    expect(aps['content-state']?.['temperatureUnit']).toBe('celsius');
  });

  it('in °F when the Device has no unit set', async () => {
    const w = world({ unit: undefined });
    await w.start();

    await w.readings(minutes(1), { smokerTemp: 220 });

    const aps = apsOf(last(w.apple.broadcasts)?.payload);
    expect(aps['content-state']?.['temperatureUnit']).toBe('fahrenheit');
  });
});

describe('restart', () => {
  it('is nothing when not due', async () => {
    const w = world();
    await w.start();
    w.setNow(minutes(60));

    const restart = await w.activity.restart(await w.stored());

    expect(restart).toStrictEqual({
      outcome: { started: 0, accepted: 0, endedOld: false, recorded: false },
    });
    expect(w.apple.calls).toEqual(['create channel-1', expect.stringMatching(/^start /)]);
  });

  it('at 7½ hours: a new channel, a fresh activity on each phone, the old one ended and deleted', async () => {
    const w = world({ phones: [phone(1), phone(2)] });
    await w.start();
    const before = w.apple.calls.length;
    w.setNow(minutes(450));

    const restart = await w.activity.restart(await w.stored());

    expect(restart.outcome).toMatchObject({ started: 2, accepted: 2, endedOld: true });
    expect(restart.event).toMatchObject({
      kind: 'activityRestarted',
      channelId: 'channel-1',
      fields: {
        liveActivityChannelId: 'channel-2',
        activityStartedAt: minutes(450).toISOString(),
      },
    });
    expect(w.apple.calls.slice(before)).toEqual([
      'create channel-2',
      expect.stringMatching(/^start /),
      expect.stringMatching(/^start /),
      'broadcast channel-1 end 10',
      'delete channel-1',
    ]);
    expect(last(w.apple.starts)?.aps.alert?.title).toBe('Still cooking: Brisket');
  });

  it('at once on activityResubscribe', async () => {
    const w = world();
    w.apple.createAnswer = async () => ({ status: 500 });
    await w.start();
    w.apple.createAnswer = undefined;
    await w.readings(minutes(1), { smokerTemp: 220 });

    const restart = await w.activity.restart(await w.stored());

    expect(restart.event).toMatchObject({
      kind: 'activityRestarted',
      channelId: 'channel-1',
      fields: { liveActivityChannelId: 'channel-2', activityResubscribe: undefined },
    });
  });

  it('a 7½-hour restart recorded through applyToActiveCook moves the next one 7½ hours on', async () => {
    const w = world();
    await w.start();
    w.setNow(minutes(450));
    const { event } = await w.activity.restart(await w.stored());
    if (event === undefined) throw new Error('the restart was due');
    await applyToActiveCook({ userId: OWNER, cookId: COOK_ID, correlationId: COOK_ID }, event, {
      repository: w.repository,
    });
    w.setNow(minutes(451));

    const next = await w.activity.restart(await w.stored());

    expect((await w.stored()).liveActivityChannelId).toBe('channel-2');
    expect(next.event).toBeUndefined();
  });

  it('#830: `record` gets the event before the old channel is ended', async () => {
    const w = world();
    await w.start();
    w.setNow(minutes(450));
    const before = w.apple.calls.length;
    const seen: Array<{ kind: string; callsSoFar: string[] }> = [];

    const restart = await w.activity.restart(await w.stored(), async event => {
      seen.push({ kind: event.kind, callsSoFar: w.apple.calls.slice(before) });
      return true;
    });

    expect(seen).toEqual([
      {
        kind: 'activityRestarted',
        callsSoFar: ['create channel-2', expect.stringMatching(/^start /)],
      },
    ]);
    expect(restart.outcome).toMatchObject({ recorded: true, endedOld: true });
    expect(restart.event).toMatchObject({ kind: 'activityRestarted', channelId: 'channel-1' });
  });

  it.each([
    ['answers false', async () => false],
    [
      'throws',
      async () => {
        throw new Error('write failed');
      },
    ],
  ])(
    '#830: when `record` %s, the fresh activities are ended and the old channel is left',
    async (_name, record) => {
      const w = world();
      await w.start();
      w.setNow(minutes(450));
      const before = w.apple.calls.length;

      const restart = await w.activity.restart(await w.stored(), record);

      expect(restart.outcome).toMatchObject({ recorded: false, endedOld: false });
      expect(w.apple.calls.slice(before)).toEqual([
        'create channel-2',
        expect.stringMatching(/^start /),
        'broadcast channel-2 end 10',
        'delete channel-2',
      ]);
    }
  );
});

describe('end', () => {
  it('reads the stored Cook, sends "Cook ended" at priority 10 with no Alarm, then deletes the channel', async () => {
    const w = world();
    await w.start();
    await w.readings(minutes(1), { smokerTemp: 220 });
    await w.repository.stopCook(OWNER, COOK_ID, minutes(2).toISOString());
    w.setNow(minutes(2));

    const ended = await w.activity.end(OWNER, COOK_ID);

    expect(ended).toEqual({ sent: true, deleted: true });
    expect(w.apple.calls.slice(-2)).toEqual(['broadcast channel-1 end 10', 'delete channel-1']);
    const aps = apsOf(last(w.apple.broadcasts)?.payload);
    expect(aps['content-state']).toMatchObject({
      ended: true,
      endedAt: minutes(2).toISOString(),
      smokerTemp: 220,
    });
    expect(aps['content-state']).not.toHaveProperty('alarm');
    expect(aps['dismissal-date']).toBe(Math.floor(minutes(17).getTime() / 1000));
  });

  it('deletes the channel even when the end is refused', async () => {
    const w = world();
    await w.start();
    w.apple.broadcastAnswer = async () => ({ accepted: false, status: 400, reason: 'BadPayload' });

    const ended = await w.activity.end(OWNER, COOK_ID);

    expect(ended).toEqual({ sent: false, deleted: true });
    expect(last(w.apple.calls)).toBe('delete channel-1');
    expect(w.warnings).toEqual([
      `activity channel call failed op=broadcast cookId=${COOK_ID} status=400 reason=BadPayload`,
    ]);
  });

  it('deletes the channel even when the end gets no answer', async () => {
    const w = world();
    await w.start();
    w.apple.broadcastAnswer = async () => {
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    };

    const ended = await w.activity.end(OWNER, COOK_ID);

    expect(ended).toEqual({ sent: false, deleted: true });
  });

  it("is in the Device's unit when no update came before it", async () => {
    const w = world({ unit: 'celsius' });
    await w.start();

    await w.activity.end(OWNER, COOK_ID);

    const aps = apsOf(last(w.apple.broadcasts)?.payload);
    expect(aps['content-state']?.['temperatureUnit']).toBe('celsius');
  });

  it('a Cook not found, or with no channel, has no end to send', async () => {
    const w = world();
    w.apple.createAnswer = async () => ({ status: 500 });
    await w.start();

    expect(await w.activity.end(OWNER, 'cook-other')).toEqual({ sent: false, deleted: false });
    expect(await w.activity.end(OWNER, COOK_ID)).toEqual({ sent: false, deleted: false });
    expect(w.apple.broadcasts).toEqual([]);
  });

  it('a stored Cook that cannot be read answers failed, and throws nothing', async () => {
    const activity = lockScreenActivity({
      getApns: () => new FakeApns(),
      listPushTokens: async () => [],
      temperatureUnitOf: async () => 'fahrenheit',
      getStoredCook: async () => {
        throw new Error('cosmos down');
      },
      restartAfterMs: () => ACTIVITY_RESTART_AFTER_MS,
      now: () => START,
      logger: { warn: () => undefined, log: () => undefined },
    });

    await expect(activity.end(OWNER, COOK_ID)).resolves.toEqual({
      sent: false,
      deleted: false,
      failed: true,
    });
  });
});

describe('APNs not configured', () => {
  it('each due call is one warning naming the setting, and nothing throws', async () => {
    const w = world({ apnsConfigured: false });

    const { started } = await w.start();
    expect(started).toEqual({ attempted: 0, accepted: 0 });
    // A Cook stored with no channel: the update and the end are due anyway.
    const update = await w.readings(minutes(1), { smokerTemp: 220 });
    const dueAgain = await w.readings(minutes(1.2), { smokerTemp: 220 });
    await w.repository.stopCook(OWNER, COOK_ID, minutes(2).toISOString());
    // No channel: no end is due, so no warning.
    expect(await w.activity.end(OWNER, COOK_ID)).toEqual({ sent: false, deleted: false });
    await w.activity.settleStart(
      { ...w.newCook(), liveActivityChannelId: 'channel-x' },
      'deviceBusy'
    );
    w.container.seed({
      ...w.container.peek(OWNER, COOK_ID),
      liveActivityChannelId: 'channel-y',
    });
    const ended = await w.activity.end(OWNER, COOK_ID);

    expect(update).toEqual({});
    expect(dueAgain).toEqual({});
    expect(ended).toEqual({ sent: false, deleted: false });
    expect(w.warnings).toEqual([
      `activity channel call failed op=create cookId=${COOK_ID} status=none reason=APNS_KEY_ID_missing`,
      `activity update failed cookId=${COOK_ID} reason=APNS_KEY_ID_missing`,
      `activity update failed cookId=${COOK_ID} reason=APNS_KEY_ID_missing`,
      `activity channel call failed op=delete cookId=${COOK_ID} status=none reason=APNS_KEY_ID_missing`,
      `activity channel call failed op=broadcast cookId=${COOK_ID} status=none reason=APNS_KEY_ID_missing`,
    ]);
    expect(w.logs).toEqual([]);
  });
});
