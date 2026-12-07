/**
 * #829 — the one production wiring of the Lock-screen Activity. The life spec
 * (./lock-screen-activity.spec.ts) drives the module through fakes it builds
 * itself, so it cannot see this file. Here the shared APNs client, the
 * push-tokens and cooks repositories and the Device lookup are replaced at
 * the module boundary, and each call is checked to reach the right one with
 * the invocation's logger and the frozen clock.
 */
import type { StoredCookDocument } from '../../../shared/cosmos/cooks-repository';
import type { DeviceOwnership } from '../../../shared/cosmos/devices-repository';
import { pushTokenId } from '../../../shared/cosmos/push-tokens-repository';
import { ApnsConfigError } from '../../../shared/apns/apns-config';
import { startedFields } from '../active-cook/active-cook';
import { phoneToken } from '../notifications/fake-apns.testing';
import { defaultLockScreenActivity } from './default-lock-screen-activity';

const apns = {
  createChannel: jest.fn(),
  broadcast: jest.fn(),
  deleteChannel: jest.fn(),
  startActivity: jest.fn(),
};
const getSharedApnsClient = jest.fn((): unknown => apns);
const listTokens = jest.fn();
const getStoredCook = jest.fn();
const getDeviceOwnership = jest.fn();

jest.mock('../../../shared/apns/shared-client', () => ({
  getSharedApnsClient: () => getSharedApnsClient(),
}));
jest.mock('../../../shared/cosmos/push-tokens-repository', () => ({
  ...jest.requireActual('../../../shared/cosmos/push-tokens-repository'),
  getPushTokensRepository: () => ({ listTokens }),
}));
jest.mock('../get-cooks-repository', () => ({
  getCooksRepository: () => ({ getStoredCook }),
}));
jest.mock('../../../shared/cosmos/devices-repository', () => ({
  ...jest.requireActual('../../../shared/cosmos/devices-repository'),
  getDeviceOwnership: (userId: string, deviceId: string) => getDeviceOwnership(userId, deviceId),
}));

const NOW = new Date('2026-12-07T12:00:00.000Z');
const OWNER = 'owner-a';
const DEVICE = 'smoker-a';

const owned = (temperatureUnit: 'celsius' | 'fahrenheit'): DeviceOwnership => ({
  status: 'owned',
  device: {
    id: DEVICE,
    userId: OWNER,
    name: DEVICE,
    model: 'MeatGeek',
    isActive: true,
    configuration: { temperatureUnit, pollingInterval: 5 },
  },
  requestCharge: 1,
});

function storedCook(fields: Partial<StoredCookDocument> = {}): StoredCookDocument {
  return {
    id: 'cook-1',
    userId: OWNER,
    deviceId: DEVICE,
    name: 'Brisket',
    status: 'active',
    startTime: NOW.toISOString(),
    ...startedFields({ smokerTarget: 225, at: NOW.toISOString() }),
    ...fields,
  };
}

function logger() {
  const warnings: string[] = [];
  const logs: string[] = [];
  return {
    warnings,
    logs,
    logger: { warn: (m: string) => void warnings.push(m), log: (m: string) => void logs.push(m) },
  };
}

describe('defaultLockScreenActivity', () => {
  const env = { ...process.env };

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    jest.clearAllMocks();
    getSharedApnsClient.mockImplementation(() => apns);
    apns.createChannel.mockResolvedValue({ channelId: 'channel-1', status: 201 });
    apns.broadcast.mockResolvedValue({ accepted: true, status: 200 });
    apns.deleteChannel.mockResolvedValue({ deleted: true, status: 204 });
    apns.startActivity.mockResolvedValue({ accepted: true, status: 200 });
    getDeviceOwnership.mockResolvedValue(owned('celsius'));
  });

  afterEach(() => {
    jest.useRealTimers();
    process.env = { ...env };
  });

  it('prepares the channel on the shared APNs client and logs through the given logger', async () => {
    const out = logger();

    await expect(defaultLockScreenActivity(out.logger).prepare('cook-1')).resolves.toBe(
      'channel-1'
    );

    expect(apns.createChannel).toHaveBeenCalledTimes(1);
    expect(out.logs).toEqual([
      'activity channel call op=create cookId=cook-1 status=201 channel=created',
    ]);
  });

  it("warns through the given logger when the shared client can't be built", async () => {
    getSharedApnsClient.mockImplementation(() => {
      throw new ApnsConfigError('APNS_KEY_ID_missing');
    });
    const out = logger();

    await expect(defaultLockScreenActivity(out.logger).prepare('cook-1')).resolves.toBe(undefined);

    expect(out.warnings).toEqual([
      'activity channel call failed op=create cookId=cook-1 status=none reason=APNS_KEY_ID_missing',
    ]);
  });

  it("sends push-to-start to the Owner's stored phones, from the push-tokens repository", async () => {
    const token = phoneToken(1);
    listTokens.mockResolvedValue({
      tokens: [
        {
          id: pushTokenId(token),
          token,
          registeredAt: NOW.toISOString(),
          activityStartToken: phoneToken(101),
        },
      ],
      requestCharge: 1,
    });

    const started = await defaultLockScreenActivity(logger().logger).settleStart(
      storedCook({ liveActivityChannelId: 'channel-1' }),
      'created'
    );

    expect(listTokens).toHaveBeenCalledWith(OWNER);
    expect(apns.startActivity).toHaveBeenCalledTimes(1);
    expect(apns.startActivity.mock.calls[0][0]).toBe(phoneToken(101));
    expect(started).toEqual({ attempted: 1, accepted: 1 });
  });

  it("ends the Cook read from the cooks repository, in its Device's unit, at the clock's time", async () => {
    getStoredCook.mockResolvedValue(
      storedCook({ liveActivityChannelId: 'channel-1', endTime: NOW.toISOString() })
    );

    const ended = await defaultLockScreenActivity(logger().logger).end(OWNER, 'cook-1');

    expect(getStoredCook).toHaveBeenCalledWith(OWNER, 'cook-1');
    expect(getDeviceOwnership).toHaveBeenCalledWith(OWNER, DEVICE);
    expect(ended).toEqual({ sent: true, deleted: true });
    const aps = apns.broadcast.mock.calls[0][0].payload.aps;
    expect(aps.event).toBe('end');
    expect(aps.timestamp).toBe(NOW.getTime() / 1000);
    expect(aps['content-state'].temperatureUnit).toBe('celsius');
    expect(apns.deleteChannel).toHaveBeenCalledWith('channel-1');
  });

  it("restarts after the dev setting's minutes, read from the environment", async () => {
    process.env['MEATGEEK_ENVIRONMENT'] = 'dev';
    process.env['LIVE_ACTIVITY_RESTART_AFTER_MINUTES'] = '10';
    listTokens.mockResolvedValue({ tokens: [], requestCharge: 1 });
    const cook = storedCook({
      startTime: new Date(NOW.getTime() - 11 * 60 * 1000).toISOString(),
      liveActivityChannelId: 'channel-0',
    });

    const restarted = await defaultLockScreenActivity(logger().logger).restart(cook);

    expect(restarted.event?.kind).toBe('activityRestarted');
    expect(apns.createChannel).toHaveBeenCalledTimes(1);
  });

  it('does not restart before the setting says, with no dev setting', async () => {
    delete process.env['MEATGEEK_ENVIRONMENT'];
    const cook = storedCook({
      startTime: new Date(NOW.getTime() - 11 * 60 * 1000).toISOString(),
      liveActivityChannelId: 'channel-0',
    });

    const restarted = await defaultLockScreenActivity(logger().logger).restart(cook);

    expect(restarted.event).toBeUndefined();
    expect(apns.createChannel).not.toHaveBeenCalled();
  });
});
