/**
 * #251 — the push-to-start that puts a cook started elsewhere on the lock
 * screen, sent through the real ApnsClient over the fake APNs transport.
 */

import { ApnsClient } from '../../shared/apns/apns-client';
import type { StoredCookDocument } from '../../shared/cosmos/cooks-repository';
import type { StoredPushToken } from '../../shared/cosmos/push-tokens-repository';
import { pushTokenId } from '../../shared/cosmos/push-tokens-repository';
import { startCookActivities } from './cook-activity-start';
import { FakeApnsTransport, phoneToken } from './notifications/fake-apns.testing';

const NOW = new Date('2026-11-28T18:00:00.000Z');

const cook: StoredCookDocument = {
  id: 'cook-1',
  userId: 'owner-a',
  deviceId: 'smoker-a',
  name: 'Brisket',
  status: 'active',
  startTime: '2026-11-28T17:59:59.000Z',
  targetTemps: { probe1: 203 },
  liveActivityChannelId: 'channel-abc',
};

function phone(n: number, withStartToken = true): StoredPushToken {
  const token = phoneToken(n);
  return {
    id: pushTokenId(token),
    token,
    registeredAt: NOW.toISOString(),
    ...(withStartToken ? { activityStartToken: phoneToken(n + 100) } : {}),
  };
}

function world() {
  const apple = new FakeApnsTransport();
  const deps = {
    getApns: () =>
      new ApnsClient({
        transport: apple,
        tokens: { get: async () => 'provider.jwt.token' },
        host: 'api.sandbox.push.apple.com',
        bundleId: 'com.meatgeek.ios',
      }),
    now: () => NOW,
  };
  const pushes = () =>
    apple.sent.map(request => ({
      token: request.deviceToken,
      headers: request.headers,
      aps: (JSON.parse(request.body) as { aps: Record<string, unknown> }).aps,
    }));
  return { apple, deps, pushes };
}

// The attributes type and the banner body are module-level constants. The two
// tests that name them load a fresh copy of the module inside the test so that
// StrykerJS, which switches mutants per test, runs them against each mutant of
// those constants; the copy imported at file load keeps the values it loaded with.
function freshStartCookActivities(): typeof startCookActivities {
  let start!: typeof startCookActivities;
  jest.isolateModules(() => {
    const module: typeof import('./cook-activity-start') = require('./cook-activity-start');
    start = module.startCookActivities;
  });
  return start;
}

describe('startCookActivities', () => {
  it('starts the activity on each phone with a push-to-start token', async () => {
    const { deps, pushes } = world();

    const outcome = await startCookActivities(
      cook,
      [phone(1), phone(2), phone(3, false)],
      'fahrenheit',
      deps
    );

    expect(outcome).toEqual({ attempted: 2, accepted: 2 });
    expect(pushes().map(p => p.token)).toEqual([phoneToken(101), phoneToken(102)]);
    for (const push of pushes()) {
      expect(push.headers['apns-push-type']).toBe('liveactivity');
      expect(push.headers['apns-topic']).toBe('com.meatgeek.ios.push-type.liveactivity');
      expect(push.headers['apns-priority']).toBe('10');
    }
  });

  it('every start push carries alert.title AND alert.body, and no sound (iOS drops one without a body)', async () => {
    const { deps, pushes } = world();

    await freshStartCookActivities()(cook, [phone(1), phone(2)], 'celsius', deps);

    expect(pushes()).toHaveLength(2);
    for (const { aps } of pushes()) {
      const alert = aps['alert'] as Record<string, unknown>;
      expect(alert).toEqual({ title: 'Cook started: Brisket', body: 'On the lock screen' });
      expect(alert).not.toHaveProperty('sound');
      expect(aps).not.toHaveProperty('sound');
    }
  });

  it('the activity is the cook, subscribed to its broadcast channel', async () => {
    const { deps, pushes } = world();

    await freshStartCookActivities()(cook, [phone(1)], 'celsius', deps);

    const [{ aps }] = pushes();
    expect(aps).toMatchObject({
      event: 'start',
      timestamp: Math.floor(NOW.getTime() / 1000),
      'attributes-type': 'CookActivityAttributes',
      attributes: { cookId: 'cook-1', cookName: 'Brisket', startTime: cook.startTime },
      'input-push-channel': 'channel-abc',
      'stale-date': Math.floor(NOW.getTime() / 1000) + 180,
      'content-state': {
        temperatureUnit: 'celsius',
        targetTemps: { probe1: 203 },
        updatedAt: NOW.toISOString(),
      },
    });
  });

  it('a cook with no channel yet still starts, without input-push-channel', async () => {
    const { deps, pushes } = world();
    const { liveActivityChannelId: _dropped, ...noChannel } = cook;

    await startCookActivities(noChannel, [phone(1)], 'fahrenheit', deps);

    expect(pushes()[0].aps).not.toHaveProperty('input-push-channel');
  });

  it('skips the phone that started the cook in the app', async () => {
    const { deps, pushes } = world();

    const outcome = await startCookActivities(
      cook,
      [phone(1), phone(2)],
      'fahrenheit',
      deps,
      phone(1).id
    );

    expect(outcome.attempted).toBe(1);
    expect(pushes().map(p => p.token)).toEqual([phoneToken(102)]);
  });

  it('two entries holding one start token (a rotated device token) get one push, and none when that phone started the cook', async () => {
    const shared = phoneToken(150);
    const old: StoredPushToken = { ...phone(1), activityStartToken: shared };
    const current: StoredPushToken = { ...phone(2), activityStartToken: shared };

    const fromWeb = world();
    const outcome = await startCookActivities(
      cook,
      [old, current, phone(3)],
      'fahrenheit',
      fromWeb.deps
    );
    expect(outcome.attempted).toBe(2);
    expect(fromWeb.pushes().map(p => p.token)).toEqual([shared, phoneToken(103)]);

    const fromPhone = world();
    await startCookActivities(
      cook,
      [old, current, phone(3)],
      'fahrenheit',
      fromPhone.deps,
      current.id
    );
    expect(fromPhone.pushes().map(p => p.token)).toEqual([phoneToken(103)]);
  });

  it('a refused or unanswered phone does not stop the others, and nothing throws', async () => {
    const { apple, deps, pushes } = world();
    apple.answers.set(phoneToken(101), { status: 410, reason: 'Unregistered' });
    apple.answers.set(phoneToken(102), 'no-answer');

    const outcome = await startCookActivities(
      cook,
      [phone(1), phone(2), phone(3)],
      'fahrenheit',
      deps
    );

    expect(outcome).toEqual({ attempted: 3, accepted: 1 });
    expect(pushes()).toHaveLength(3);
  });

  it('missing APNs settings cost the pushes, never the caller', async () => {
    const outcome = await startCookActivities(cook, [phone(1)], 'fahrenheit', {
      getApns: () => {
        throw new Error('ApnsConfigError');
      },
      now: () => NOW,
    });
    expect(outcome).toEqual({ attempted: 0, accepted: 0 });
  });
});
