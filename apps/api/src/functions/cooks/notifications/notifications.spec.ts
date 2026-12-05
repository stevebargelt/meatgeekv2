import { ValueType } from '@opentelemetry/api';

/**
 * #705 — the Notifications module at its interface: due Notifications of a
 * Cook in, pushes to every phone of its Owner and an outcome out. The real
 * APNs client over a fake transport, the real push-token store over an
 * in-memory container, a recording meter and a fake clock. Nothing reads the
 * wall clock.
 */
import { ApnsClient } from '../../../shared/apns/apns-client';
import { FakeDevicesContainer } from '../../../shared/cosmos/fake-devices-container.testing';
import { PushTokensRepository } from '../../../shared/cosmos/push-tokens-repository';
import { API_METRICS } from '../../../shared/telemetry/metrics';
import type { DueNotification } from '../active-cook/active-cook';
import type { TemperatureUnit } from '../temperature-unit';
import {
  FakeApnsTransport,
  RecordingMeter,
  phoneToken,
  type FakeAnswer,
} from './fake-apns.testing';
import { notifyOwner, type NotificationDeps, type NotifyOutcome } from './notifications';

const OWNER = 'owner-a';
const NOW_MS = Date.UTC(2026, 11, 5, 18, 0, 0);
const NOW = new Date(NOW_MS);
const ago = (ms: number) => new Date(NOW_MS - ms).toISOString();
const MINUTE = 60_000;

const SMOKER_READY: DueNotification = {
  kind: 'smokerReady',
  reachedAt: ago(10_000),
  temperature: 228,
};
const MILESTONE: DueNotification = {
  kind: 'milestone',
  milestoneId: 'wrap',
  cutName: 'Pork butt',
  action: 'Wrap',
  reachedAt: ago(10_000),
  temperature: 165,
};
const OUT_OF_RANGE: DueNotification = {
  kind: 'smokerOutOfRange',
  alarmId: 'smokerOutOfRange:x',
  temperature: 300,
  smokerTarget: 225,
};

function world(
  options: {
    phones?: number;
    unit?: TemperatureUnit | 'fails';
    tokens?: 'fail';
    apns?: 'missing';
    removeFails?: boolean;
  } = {}
) {
  const users = new FakeDevicesContainer();
  const store = new PushTokensRepository(users.asContainer(), () => NOW);
  const apple = new FakeApnsTransport();
  const meter = new RecordingMeter();
  const tokenReads: string[] = [];
  const deps: NotificationDeps = {
    getPushTokens: () => ({
      listTokens: async userId => {
        tokenReads.push(userId);
        if (options.tokens === 'fail') throw new Error('cosmos down');
        return store.listTokens(userId);
      },
      remove: async (userId, tokenId) => {
        if (options.removeFails) throw new Error('cosmos down');
        return store.remove(userId, tokenId);
      },
    }),
    getApns: () => {
      if (options.apns === 'missing') throw new Error('APNS_KEY_ID missing');
      return new ApnsClient({
        transport: apple,
        tokens: { get: async () => 'provider.jwt.token' },
        host: 'api.sandbox.push.apple.com',
        bundleId: 'com.meatgeek.ios',
      });
    },
    temperatureUnitOf: async () => {
      if (options.unit === 'fails') throw new Error('device not owned');
      return options.unit ?? 'fahrenheit';
    },
    now: () => NOW,
    meter: meter.asMeter(),
  };
  return {
    apple,
    meter,
    tokenReads,
    async register() {
      for (let n = 1; n <= (options.phones ?? 1); n += 1)
        await store.register(OWNER, phoneToken(n));
    },
    phones: async () => (await store.listTokens(OWNER)).tokens.map(t => t.token),
    notify: (due: readonly DueNotification[]) =>
      notifyOwner(
        { userId: OWNER, deviceId: 'smoker-a', cook: { id: 'cook-1', name: 'Brisket' }, due },
        deps
      ),
  };
}

const NONE: NotifyOutcome = {
  sent: [],
  accepted: 0,
  unanswered: 0,
  refused: 0,
  deadTokens: 0,
  unconfigured: 0,
};

const aps = (alert: Record<string, string>, category?: string) => ({
  alert,
  sound: 'default',
  'interruption-level': 'time-sensitive',
  'thread-id': 'cook-1',
  ...(category === undefined ? {} : { category }),
});

describe('notifyOwner (#705)', () => {
  // The payload bytes the iPhone app reads, exactly as before #705: key order
  // included, since the body is compared as sent.
  it.each<{ name: string; due: DueNotification; unit?: TemperatureUnit; payload: object }>([
    {
      name: 'Smoker Ready: title only, no category',
      due: SMOKER_READY,
      payload: { aps: aps({ title: 'Brisket: Smoker ready at 228 °F' }), cookId: 'cook-1' },
    },
    {
      name: 'Smoker Ready just under 0 °C: "0", never "-0"',
      due: { ...SMOKER_READY, temperature: 31.99 },
      unit: 'celsius',
      payload: { aps: aps({ title: 'Brisket: Smoker ready at 0 °C' }), cookId: 'cook-1' },
    },
    {
      name: "a Milestone, in the device's unit, with its Acknowledge category",
      due: MILESTONE,
      unit: 'celsius',
      payload: {
        aps: aps(
          { title: 'Pork butt reached 73.9 °C', body: 'Brisket: Wrap' },
          'MILESTONE_REACHED'
        ),
        cookId: 'cook-1',
        milestoneId: 'wrap',
      },
    },
    {
      name: 'a late reach says how long ago, as a duration',
      due: { ...MILESTONE, reachedAt: ago(40 * MINUTE) },
      payload: {
        aps: aps(
          { title: 'Pork butt reached 165 °F 40 minutes ago', body: 'Brisket: Wrap' },
          'MILESTONE_REACHED'
        ),
        cookId: 'cook-1',
        milestoneId: 'wrap',
      },
    },
    {
      name: 'Smoker out of Range, with its Smoker Target',
      due: OUT_OF_RANGE,
      unit: 'celsius',
      payload: {
        aps: aps(
          { title: 'Brisket: Smoker out of Range at 148.9 °C (target 107.2 °C)' },
          'ALARM_RAISED'
        ),
        cookId: 'cook-1',
        alarmId: 'smokerOutOfRange:x',
      },
    },
    {
      name: 'Smoker out of Range with no Smoker Target: no numbers',
      due: { ...OUT_OF_RANGE, smokerTarget: undefined },
      payload: {
        aps: aps({ title: 'Brisket: Smoker out of Range' }, 'ALARM_RAISED'),
        cookId: 'cook-1',
        alarmId: 'smokerOutOfRange:x',
      },
    },
    {
      name: 'Smoker out of Range with no temperature: no numbers',
      due: { ...OUT_OF_RANGE, temperature: undefined },
      payload: {
        aps: aps({ title: 'Brisket: Smoker out of Range' }, 'ALARM_RAISED'),
        cookId: 'cook-1',
        alarmId: 'smokerOutOfRange:x',
      },
    },
    {
      name: 'Food Probe Lost, with its Cut',
      due: { kind: 'foodProbeLost', alarmId: 'foodProbeLost:2', foodPort: 2, cutName: 'Pork butt' },
      payload: {
        aps: aps(
          { title: 'Brisket: Food Probe Lost for Pork butt on Food Port 2' },
          'ALARM_RAISED'
        ),
        cookId: 'cook-1',
        alarmId: 'foodProbeLost:2',
      },
    },
    {
      name: 'Food Probe Lost, its Cut gone from the Cook',
      due: { kind: 'foodProbeLost', alarmId: 'foodProbeLost:2', foodPort: 2 },
      payload: {
        aps: aps({ title: 'Brisket: Food Probe Lost on Food Port 2' }, 'ALARM_RAISED'),
        cookId: 'cook-1',
        alarmId: 'foodProbeLost:2',
      },
    },
    {
      name: 'Device Silent',
      due: { kind: 'deviceSilent', alarmId: 'deviceSilent:x' },
      payload: {
        aps: aps({ title: 'Brisket: Device Silent, not Live for 2 minutes' }, 'ALARM_RAISED'),
        cookId: 'cook-1',
        alarmId: 'deviceSilent:x',
      },
    },
  ])('words and sends $name', async ({ due, unit, payload }) => {
    const w = world({ unit });
    await w.register();

    await expect(w.notify([due])).resolves.toEqual({ ...NONE, sent: [due], accepted: 1 });

    expect(w.apple.sent).toHaveLength(1);
    expect(w.apple.sent[0].body).toBe(JSON.stringify(payload));
    expect(w.apple.sent[0].deviceToken).toBe(phoneToken(1));
    expect(w.apple.sent[0].headers).toMatchObject({
      'apns-push-type': 'alert',
      'apns-priority': '10',
    });
  });

  it.each([
    [2 * MINUTE, 'Brisket: Smoker ready at 228 °F'],
    [3 * MINUTE, 'Brisket: Smoker ready at 228 °F 3 minutes ago'],
    [60 * MINUTE, 'Brisket: Smoker ready at 228 °F 1 hour ago'],
    [61 * MINUTE + 59_999, 'Brisket: Smoker ready at 228 °F 1 hour 1 minute ago'],
    [125 * MINUTE, 'Brisket: Smoker ready at 228 °F 2 hours 5 minutes ago'],
  ])('a reach %i ms before it is sent is titled "%s"', async (age, title) => {
    const w = world();
    await w.register();
    await w.notify([{ ...SMOKER_READY, reachedAt: ago(age) }]);
    expect(w.apple.titles()).toEqual([title]);
  });

  // Two Notifications to two phones; phone 2 answers as the case says.
  it.each<{ name: string; answer: FakeAnswer; outcome: Partial<NotifyOutcome>; phones: number }>([
    {
      name: 'accepted: both sent',
      answer: { status: 200 },
      outcome: { sent: [SMOKER_READY, OUT_OF_RANGE], accepted: 4 },
      phones: 2,
    },
    {
      name: 'a dead token (410): deleted once, sent nothing more, final',
      answer: { status: 410, reason: 'Unregistered' },
      outcome: { sent: [SMOKER_READY, OUT_OF_RANGE], accepted: 2, deadTokens: 1 },
      phones: 1,
    },
    {
      name: 'a dead token (400 BadDeviceToken): deleted, final',
      answer: { status: 400, reason: 'BadDeviceToken' },
      outcome: { sent: [SMOKER_READY, OUT_OF_RANGE], accepted: 2, deadTokens: 1 },
      phones: 1,
    },
    {
      name: 'another refusal: final, counted, the token kept',
      answer: { status: 400, reason: 'BadTopic' },
      outcome: { sent: [SMOKER_READY, OUT_OF_RANGE], accepted: 2, refused: 2 },
      phones: 2,
    },
    {
      name: 'a 5xx: unanswered, not sent',
      answer: { status: 503 },
      outcome: { accepted: 2, unanswered: 2 },
      phones: 2,
    },
    {
      name: 'a 500: unanswered, not sent',
      answer: { status: 500 },
      outcome: { accepted: 2, unanswered: 2 },
      phones: 2,
    },
    {
      name: 'a 429: unanswered, not sent',
      answer: { status: 429, reason: 'TooManyRequests' },
      outcome: { accepted: 2, unanswered: 2 },
      phones: 2,
    },
    {
      name: 'BadDeviceToken on a status other than 400: refused, the token kept',
      answer: { status: 403, reason: 'BadDeviceToken' },
      outcome: { sent: [SMOKER_READY, OUT_OF_RANGE], accepted: 2, refused: 2 },
      phones: 2,
    },
    {
      name: 'a transport error: unanswered, not sent',
      answer: 'no-answer',
      outcome: { accepted: 2, unanswered: 2 },
      phones: 2,
    },
  ])('answers the same for every kind: $name', async ({ answer, outcome, phones }) => {
    const w = world({ phones: 2 });
    await w.register();
    w.apple.answers.set(phoneToken(2), answer);

    await expect(w.notify([SMOKER_READY, OUT_OF_RANGE])).resolves.toEqual({ ...NONE, ...outcome });

    expect(await w.phones()).toHaveLength(phones);
    // A dead token gets the first Notification only.
    expect(w.apple.sent).toHaveLength(phones === 1 ? 3 : 4);
  });

  it.each<{
    name: string;
    options: Parameters<typeof world>[0];
    outcome: Partial<NotifyOutcome>;
    pushes: number;
  }>([
    {
      name: 'no phones: every Notification sent, nothing pushed',
      options: { phones: 0 },
      outcome: { sent: [MILESTONE, OUT_OF_RANGE] },
      pushes: 0,
    },
    {
      name: 'no phones and APNs not configured: still sent, nothing to push',
      options: { phones: 0, apns: 'missing' },
      outcome: { sent: [MILESTONE, OUT_OF_RANGE] },
      pushes: 0,
    },
    {
      name: 'the phones cannot be read: every Notification unanswered',
      options: { tokens: 'fail' },
      outcome: { unanswered: 2 },
      pushes: 0,
    },
    {
      name: 'APNs not configured: every Notification unconfigured, left due',
      options: { apns: 'missing' },
      outcome: { unconfigured: 2 },
      pushes: 0,
    },
    {
      name: 'the unit cannot be read: worded in °F and sent',
      options: { unit: 'fails' },
      outcome: { sent: [MILESTONE, OUT_OF_RANGE], accepted: 2 },
      pushes: 2,
    },
    {
      name: 'a dead token that cannot be deleted: still final',
      options: { removeFails: true },
      outcome: { sent: [MILESTONE, OUT_OF_RANGE], deadTokens: 1 },
      pushes: 1,
    },
  ])('never throws: $name', async ({ options, outcome, pushes }) => {
    const w = world(options);
    await w.register();
    if (options?.removeFails) w.apple.answers.set(phoneToken(1), { status: 410 });

    await expect(w.notify([MILESTONE, OUT_OF_RANGE])).resolves.toEqual({ ...NONE, ...outcome });

    expect(w.apple.sent).toHaveLength(pushes);
    if (options?.unit === 'fails') {
      expect(w.apple.titles()).toEqual([
        'Pork butt reached 165 °F',
        'Brisket: Smoker out of Range at 300 °F (target 225 °F)',
      ]);
    }
  });

  it('reads nothing when nothing is due', async () => {
    const w = world();
    await expect(w.notify([])).resolves.toEqual(NONE);
    expect(w.tokenReads).toEqual([]);
  });

  it('records the accept lag of Smoker Ready and Milestones only, a late one marked late', async () => {
    const w = world();
    await w.register();

    await w.notify([
      SMOKER_READY,
      { ...MILESTONE, reachedAt: ago(2 * MINUTE + 1) },
      { ...MILESTONE, reachedAt: ago(2 * MINUTE) },
      { ...MILESTONE, reachedAt: ago(-5_000) },
      // Not a time: nothing to measure.
      { ...MILESTONE, reachedAt: 'not a time' },
      OUT_OF_RANGE,
      { kind: 'deviceSilent', alarmId: 'deviceSilent:x' },
    ]);

    const name = API_METRICS.alertAcceptLag.name;
    expect(name).toBe('meatgeek.alert.accept_lag_ms');
    expect(w.meter.records).toEqual([
      { name, value: 10_000, attributes: {} },
      { name, value: 2 * MINUTE + 1, attributes: { late: true } },
      { name, value: 2 * MINUTE, attributes: {} },
      // A device clock ahead of the server's: never a negative lag.
      { name, value: 0, attributes: {} },
    ]);
    expect(w.meter.histograms).toEqual([
      {
        name,
        options: {
          description: API_METRICS.alertAcceptLag.description,
          unit: 'ms',
          valueType: ValueType.INT,
        },
      },
    ]);
  });
});
