/**
 * #329 — a broadcast-channel call Apple refuses, or that gets no answer, is
 * one warning with the cook id, the operation, Apple's status and reason,
 * through the real ApnsClient over a scripted fake transport. Outcomes are
 * the same as without the warning.
 */
import { ApnsClient } from '../../shared/apns/apns-client';
import {
  ApnsTransportError,
  type ApnsRequest,
  type ApnsResponse,
  type ApnsTransport,
} from '../../shared/apns/apns-transport';
import type { StoredCookDocument } from '../../shared/cosmos/cooks-repository';
import {
  ACTIVITY_CHANNEL_FAILED,
  endCookActivity,
  updateCookActivity,
  watchChannels,
} from './cook-activity';
import { restartCookActivity } from './cook-activity-restart';

const PROVIDER_TOKEN = 'provider-token-secret';
const NOW = new Date('2026-11-28T18:00:00.000Z');

type Answer = { status: number; reason?: string; channelId?: string } | 'no-answer';

/** Answers each kind of channel call from its own rule; 200/201/204 unless set. */
class ScriptedApple implements ApnsTransport {
  readonly sent: ApnsRequest[] = [];
  create: Answer = { status: 201, channelId: 'channel-new' };
  broadcast: Answer = { status: 200 };
  remove: Answer = { status: 204 };

  async send(request: ApnsRequest): Promise<ApnsResponse> {
    this.sent.push(request);
    const answer = request.path?.endsWith('/channels')
      ? request.method === 'DELETE'
        ? this.remove
        : this.create
      : this.broadcast;
    if (answer === 'no-answer') {
      throw Object.assign(new Error(`connect ECONNRESET ${request.headers['authorization']}`), {
        code: 'ECONNRESET',
      });
    }
    return {
      status: answer.status,
      ...(answer.channelId ? { channelId: answer.channelId } : {}),
      body: answer.reason ? JSON.stringify({ reason: answer.reason }) : '',
    };
  }
}

function client(apple: ScriptedApple): ApnsClient {
  return new ApnsClient({
    transport: apple,
    tokens: { get: async () => PROVIDER_TOKEN },
    host: 'api.sandbox.push.apple.com',
    bundleId: 'com.meatgeek.ios',
  });
}

function cook(overrides: Partial<StoredCookDocument> = {}): StoredCookDocument {
  return {
    id: 'cook-329',
    userId: 'owner-a',
    deviceId: 'smoker-a',
    name: 'Brisket',
    status: 'active',
    startTime: '2026-11-28T06:00:00.000Z',
    meatType: 'brisket',
    targetTemps: { probe1: 203 },
    ...overrides,
  };
}

function warnings() {
  const messages: string[] = [];
  return { messages, warn: (message: string) => void messages.push(message) };
}

describe('ApnsClient channel calls answer Apple\'s status and reason', () => {
  it('a refused create carries the status and reason, and no channel', async () => {
    const apple = new ScriptedApple();
    apple.create = { status: 400, reason: 'BroadcastFeatureNotEnabled' };
    expect(await client(apple).createChannel()).toEqual({
      status: 400,
      reason: 'BroadcastFeatureNotEnabled',
    });
  });

  it('a created channel carries its id', async () => {
    expect(await client(new ScriptedApple()).createChannel()).toEqual({
      status: 201,
      channelId: 'channel-new',
    });
  });

  it('a delete answers deleted for 204 and 404, and the reason when refused', async () => {
    const apple = new ScriptedApple();
    expect(await client(apple).deleteChannel('c')).toEqual({ deleted: true, status: 204 });
    apple.remove = { status: 404 };
    expect(await client(apple).deleteChannel('c')).toEqual({ deleted: true, status: 404 });
    apple.remove = { status: 403, reason: 'InvalidProviderToken' };
    expect(await client(apple).deleteChannel('c')).toEqual({
      deleted: false,
      status: 403,
      reason: 'InvalidProviderToken',
    });
  });
});

describe('a failed channel call is one warning', () => {
  it('a 400 with a reason on the first reading\'s create', async () => {
    const apple = new ScriptedApple();
    apple.create = { status: 400, reason: 'BroadcastFeatureNotEnabled' };
    const { messages, warn } = warnings();

    const outcome = await updateCookActivity(cook(), undefined, 'fahrenheit', {
      getChannels: () => client(apple),
      now: () => NOW,
      warn,
    });

    expect(outcome).toEqual({});
    expect(messages).toEqual([
      `${ACTIVITY_CHANNEL_FAILED} op=create cookId=cook-329 status=400 reason=BroadcastFeatureNotEnabled`,
    ]);
  });

  it('a thrown error names the error code, never its text', async () => {
    const apple = new ScriptedApple();
    apple.create = 'no-answer';
    const { messages, warn } = warnings();

    const outcome = await updateCookActivity(cook(), undefined, 'fahrenheit', {
      getChannels: () => client(apple),
      now: () => NOW,
      warn,
    });

    expect(outcome).toEqual({});
    expect(messages).toEqual([
      `${ACTIVITY_CHANNEL_FAILED} op=create cookId=cook-329 status=none reason=ECONNRESET`,
    ]);
    expect(messages.join('\n')).not.toContain(PROVIDER_TOKEN);
  });

  it('the real transport\'s own failure is reason=apns_unreachable', async () => {
    const { messages, warn } = warnings();
    const channels = watchChannels(
      new ApnsClient({
        transport: {
          send: async () => {
            throw new ApnsTransportError();
          },
        },
        tokens: { get: async () => PROVIDER_TOKEN },
        host: 'api.sandbox.push.apple.com',
        bundleId: 'com.meatgeek.ios',
      }),
      'cook-329',
      warn
    );

    await expect(channels.createChannel()).rejects.toBeInstanceOf(ApnsTransportError);
    expect(messages).toEqual([
      `${ACTIVITY_CHANNEL_FAILED} op=create cookId=cook-329 status=none reason=apns_unreachable`,
    ]);
  });

  it('a provider token that cannot be signed is reason=error, never its text', async () => {
    const apple = new ScriptedApple();
    const { messages, warn } = warnings();
    const channels = watchChannels(
      new ApnsClient({
        transport: apple,
        tokens: {
          get: async () => {
            throw Object.assign(new Error(`Key Vault refused ${PROVIDER_TOKEN}`), { code: 'Forbidden' });
          },
        },
        host: 'api.sandbox.push.apple.com',
        bundleId: 'com.meatgeek.ios',
      }),
      'cook-329',
      warn
    );

    await expect(channels.createChannel()).rejects.toThrow();
    expect(apple.sent).toHaveLength(0);
    expect(messages).toEqual([
      `${ACTIVITY_CHANNEL_FAILED} op=create cookId=cook-329 status=none reason=error`,
    ]);
  });

  it('a 201 without a channel id is reason=no-channel-id', async () => {
    const apple = new ScriptedApple();
    apple.create = { status: 201 };
    const { messages, warn } = warnings();

    const result = await watchChannels(client(apple), 'cook-329', warn).createChannel();

    expect(result).toEqual({ status: 201 });
    expect(messages).toEqual([
      `${ACTIVITY_CHANNEL_FAILED} op=create cookId=cook-329 status=201 reason=no-channel-id`,
    ]);
  });

  it('a 410 dead channel on a broadcast, and the channel is still forgotten', async () => {
    const apple = new ScriptedApple();
    apple.broadcast = { status: 410, reason: 'ExpiredChannel' };
    const { messages, warn } = warnings();

    const outcome = await updateCookActivity(
      cook({ liveActivityChannelId: 'channel-old' }),
      undefined,
      'fahrenheit',
      { getChannels: () => client(apple), now: () => NOW, warn }
    );

    expect(outcome).toEqual({ write: { liveActivityChannelId: undefined } });
    expect(messages).toEqual([
      `${ACTIVITY_CHANNEL_FAILED} op=broadcast cookId=cook-329 status=410 reason=ExpiredChannel`,
    ]);
    expect(messages.join('\n')).not.toContain('channel-old');
  });

  it('an accepted update logs nothing', async () => {
    const { messages, warn } = warnings();
    const outcome = await updateCookActivity(cook(), undefined, 'fahrenheit', {
      getChannels: () => client(new ScriptedApple()),
      now: () => NOW,
      warn,
    });
    expect(outcome.sent).toBe(5);
    expect(messages).toEqual([]);
  });

  it('a refused end and a refused delete at the stop are one warning each', async () => {
    const apple = new ScriptedApple();
    apple.broadcast = { status: 400, reason: 'BadChannelId' };
    apple.remove = { status: 500, reason: 'InternalServerError' };
    const { messages, warn } = warnings();

    const result = await endCookActivity(cook({ liveActivityChannelId: 'channel-old' }), {
      getChannels: () => client(apple),
      now: () => NOW,
      warn,
    });

    expect(result).toEqual({ sent: false, deleted: false });
    expect(messages).toEqual([
      `${ACTIVITY_CHANNEL_FAILED} op=broadcast cookId=cook-329 status=400 reason=BadChannelId`,
      `${ACTIVITY_CHANNEL_FAILED} op=delete cookId=cook-329 status=500 reason=InternalServerError`,
    ]);
  });

  it('a refused create at the 8-hour restart', async () => {
    const apple = new ScriptedApple();
    apple.create = { status: 429, reason: 'TooManyRequests' };
    const { messages, warn } = warnings();

    const outcome = await restartCookActivity(cook({ liveActivityChannelId: 'channel-old' }), [], 'fahrenheit', {
      getChannels: () => client(apple),
      getApns: () => client(apple),
      now: () => NOW,
      warn,
    });

    expect(outcome.recorded).toBe(false);
    expect(messages).toEqual([
      `${ACTIVITY_CHANNEL_FAILED} op=create cookId=cook-329 status=429 reason=TooManyRequests`,
    ]);
  });

  it('a refusal with no reason says reason=none, and a throwing logger changes nothing', async () => {
    const apple = new ScriptedApple();
    apple.create = { status: 500 };
    const { messages, warn } = warnings();
    await watchChannels(client(apple), 'cook-329', warn).createChannel();
    expect(messages).toEqual([`${ACTIVITY_CHANNEL_FAILED} op=create cookId=cook-329 status=500 reason=none`]);

    const result = await watchChannels(client(apple), 'cook-329', () => {
      throw new Error('logger down');
    }).createChannel();
    expect(result).toEqual({ status: 500 });
  });
});
