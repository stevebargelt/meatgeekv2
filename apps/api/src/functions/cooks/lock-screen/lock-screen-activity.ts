import type { Cook, TemperatureReading } from '@meatgeekv2/api-interfaces';

import type { ActivityChannels, ApnsClient } from '../../../shared/apns/apns-client';
import { getSharedApnsClient } from '../../../shared/apns/shared-client';
import type { StartCookResult, StoredCookDocument } from '../../../shared/cosmos/cooks-repository';
import type { DeviceOwnership } from '../../../shared/cosmos/devices-repository';
import {
  getPushTokensRepository,
  type StoredPushToken,
} from '../../../shared/cosmos/push-tokens-repository';
import { activityRestartDue } from '../active-cook/active-cook';
import type { ActiveCookEvent } from '../active-cook/active-cook';
import { getCooksRepository } from '../get-cooks-repository';
import { deviceTemperatureUnit, type TemperatureUnit } from '../temperature-unit';
import {
  ACTIVITY_CHANNEL_FAILED,
  endCookActivity,
  errorCode,
  updateCookActivity,
  updateFailedMessage,
  watchChannels,
  type ChannelOperation,
} from './cook-activity';
import {
  activityRestartAfterMs,
  restartCookActivity,
  type ActivityRestartOutcome,
} from './cook-activity-restart';
import { startCookActivities, type ActivityStartOutcome } from './cook-activity-start';

/*
 * #830 — this is the module's interface file: code outside lock-screen/
 * imports this file and no other in the folder (lock-screen-boundary.spec.ts).
 * What callers need from the mechanics is re-exported here.
 */
export {
  ACTIVITY_RESTART_AFTER_MS,
  ACTIVITY_RESTART_SCHEDULE,
  activityRestartAfterMs,
  restartCutoff,
} from './cook-activity-restart';
export { updateFailedMessage } from './cook-activity';

/**
 * #829 — the Lock-screen Activity: one module whose interface follows the
 * Activity's life (#823). A Cook's start `prepare`s the broadcast channel
 * and then `settleStart`s it; each Readings batch may `update` it; the timer
 * `restart`s it before iOS's 8 hours; the stop `end`s it.
 *
 * The mechanics stay where they were written: the payloads and the update
 * rule in ./cook-activity.ts, push-to-start in ./cook-activity-start.ts and
 * the restart in ./cook-activity-restart.ts. This module adds what each
 * caller did around them: the phones, the unit, the clock, the logger, and
 * the #334 delete of a channel a start made for no Cook.
 *
 * NEVER THROWS, NEVER WRITES. No call throws, and none writes the Cook:
 * `update` and `restart` answer the Active Cook event the caller records
 * through `applyToActiveCook`.
 *
 * APNS NOT CONFIGURED. A call that would reach Apple and cannot build the
 * client is one warning: `activity update failed … reason=<setting>` for an
 * update (#510), the #329 line with `status=none` for any other channel call.
 */

/** Where the module logs: the Functions invocation's context in production. */
export interface LockScreenLogger {
  warn(message: string): void;
  log(message: string): void;
}

/** Everything the module reaches outside itself. */
export interface LockScreenActivityDeps {
  /** The APNs client: broadcast channels and push-to-start. Throws when not configured. */
  getApns(): ActivityChannels & Pick<ApnsClient, 'startActivity'>;
  /** The Owner's registered phones. */
  listPushTokens(userId: string): Promise<readonly StoredPushToken[]>;
  /** The Device's unit (`deviceTemperatureUnit`); `lookup` reuses an ownership read. */
  temperatureUnitOf(
    userId: string,
    deviceId: string,
    lookup?: (userId: string, deviceId: string) => Promise<DeviceOwnership>
  ): Promise<TemperatureUnit>;
  /** The stored Cook, read again by the end. */
  getStoredCook(userId: string, cookId: string): Promise<StoredCookDocument | undefined>;
  /** How long after its start the Activity is restarted (`activityRestartAfterMs`). */
  restartAfterMs(): number;
  now(): Date;
  logger: LockScreenLogger;
}

export interface SettleStartOptions {
  /** The request's raw `x-push-token-id` header: the phone that started the Cook. */
  readonly pushTokenId?: string | null;
  /** The start's own ownership read of the Device, so the unit costs no second one. */
  readonly ownership?: DeviceOwnership;
}

interface LockScreenUpdate {
  readonly sent?: 5 | 10;
  /** The `activityUpdated` event to record, on the channel the update read. */
  readonly event?: ActiveCookEvent;
}

interface LockScreenRestart {
  readonly outcome: ActivityRestartOutcome;
  /** The `activityRestarted` event to record, on the channel the restart replaced. */
  readonly event?: ActiveCookEvent;
}

interface LockScreenEnd {
  readonly sent: boolean;
  readonly deleted: boolean;
  /** The stored Cook or its Device could not be read: nothing was ended. */
  readonly failed?: true;
}

export interface LockScreenActivity {
  prepare(cookId: string): Promise<string | undefined>;
  settleStart(
    cook: Cook,
    outcome: StartCookResult['outcome'],
    options?: SettleStartOptions
  ): Promise<ActivityStartOutcome>;
  update(
    cook: StoredCookDocument,
    reading: Partial<TemperatureReading> | undefined
  ): Promise<LockScreenUpdate>;
  /**
   * `record`, when given, stores the returned event and answers whether it
   * landed. The module calls it after the fresh activities start and before
   * the old channel is ended; when it does not land (false, or it throws),
   * the fresh activities are ended instead and the old channel is left.
   */
  restart(
    cook: StoredCookDocument,
    record?: (event: ActiveCookEvent) => Promise<boolean>
  ): Promise<LockScreenRestart>;
  end(userId: string, cookId: string): Promise<LockScreenEnd>;
}

// Functions, not module constants, so mutation testing can change them per test.
const noStarts = (): ActivityStartOutcome => ({ attempted: 0, accepted: 0 });

const notRestarted = (): ActivityRestartOutcome => ({
  started: 0,
  accepted: 0,
  endedOld: false,
  recorded: false,
});

export function lockScreenActivity(deps: LockScreenActivityDeps): LockScreenActivity {
  const quietly = (write: () => void): void => {
    try {
      write();
    } catch {
      // Logging never changes the outcome.
    }
  };
  const warn = (message: string) => quietly(() => deps.logger.warn(message));
  const log = (message: string) => quietly(() => deps.logger.log(message));

  /** #329's line for a channel call that never reached Apple. */
  const channelFailed = (cookId: string, operation: ChannelOperation, error: unknown): void =>
    warn(
      `${ACTIVITY_CHANNEL_FAILED} op=${operation} cookId=${cookId} status=none reason=${errorCode(error)}`
    );

  /** The watched channels, or undefined after one warning when APNs is not configured. */
  const channelsFor = (
    cookId: string,
    operation: ChannelOperation
  ): ActivityChannels | undefined => {
    try {
      return watchChannels(deps.getApns(), cookId, warn, log);
    } catch (error) {
      channelFailed(cookId, operation, error);
      return undefined;
    }
  };

  /** #334: a channel made for a start that stored no Cook. Never throws. */
  const deleteChannel = async (cookId: string, channelId: string): Promise<void> => {
    const channels = channelsFor(cookId, 'delete');
    try {
      await channels?.deleteChannel(channelId);
    } catch {
      // The channel is left; nothing else depends on it.
    }
  };

  const pushToStart = async (
    cook: Cook,
    options: SettleStartOptions
  ): Promise<ActivityStartOutcome> => {
    try {
      const origin = options.pushTokenId ?? undefined;
      // A push token id is 64 lowercase hex (#251); anything else names no phone.
      const exceptTokenId =
        origin !== undefined && /^[0-9a-f]{64}$/.test(origin) ? origin : undefined;
      const ownership = options.ownership;
      const unit = await deps.temperatureUnitOf(
        cook.userId,
        cook.deviceId,
        ownership === undefined ? undefined : async () => ownership
      );
      const tokens = await deps.listPushTokens(cook.userId);
      return await startCookActivities(
        cook,
        tokens,
        unit,
        { getApns: () => deps.getApns(), now: () => deps.now() },
        exceptTokenId
      );
    } catch {
      return noStarts();
    }
  };

  return {
    async prepare(cookId) {
      const channels = channelsFor(cookId, 'create');
      try {
        return (await channels?.createChannel())?.channelId;
      } catch {
        return undefined;
      }
    },

    async settleStart(cook, outcome, options = {}) {
      if (outcome === 'created') {
        return pushToStart(cook, options);
      }
      // #334: a replay keeps its stored channel, so the one made for this
      // call is deleted, as for a 409 or a 422.
      const made = cook.liveActivityChannelId;
      if (made !== undefined) {
        await deleteChannel(cook.id, made);
      }
      return noStarts();
    },

    async update(cook, reading) {
      let unit: TemperatureUnit;
      try {
        unit = await deps.temperatureUnitOf(cook.userId, cook.deviceId);
      } catch (error) {
        warn(updateFailedMessage(cook.id, error, 'unit'));
        return {};
      }
      // Never throws.
      const outcome = await updateCookActivity(cook, reading, unit, {
        getChannels: () => deps.getApns(),
        now: () => deps.now(),
        warn,
        log,
      });
      return {
        ...(outcome.sent === undefined ? {} : { sent: outcome.sent }),
        ...(outcome.write === undefined
          ? {}
          : {
              event: {
                kind: 'activityUpdated',
                // Only onto the channel the update read.
                channelId: cook.liveActivityChannelId,
                fields: outcome.write,
              },
            }),
      };
    },

    async restart(cook, record) {
      try {
        const now = deps.now();
        if (!activityRestartDue(cook, now, deps.restartAfterMs())) {
          return { outcome: notRestarted() };
        }
        const [tokens, unit] = await Promise.all([
          deps.listPushTokens(cook.userId),
          deps.temperatureUnitOf(cook.userId, cook.deviceId),
        ]);
        const eventOf = (write: NonNullable<ActivityRestartOutcome['write']>): ActiveCookEvent => ({
          kind: 'activityRestarted',
          // Only onto the channel the restart replaced.
          channelId: cook.liveActivityChannelId,
          fields: write,
        });
        const outcome = await restartCookActivity(cook, tokens, unit, {
          getChannels: () => deps.getApns(),
          getApns: () => deps.getApns(),
          now: () => now,
          warn,
          log,
          ...(record === undefined ? {} : { record: write => record(eventOf(write)) }),
        });
        if (outcome.write === undefined) {
          return { outcome };
        }
        return { outcome, event: eventOf(outcome.write) };
      } catch {
        return { outcome: notRestarted() };
      }
    },

    async end(userId, cookId) {
      let cook: StoredCookDocument | undefined;
      let unit: TemperatureUnit;
      try {
        cook = await deps.getStoredCook(userId, cookId);
        if (cook === undefined) {
          return { sent: false, deleted: false };
        }
        unit = await deps.temperatureUnitOf(userId, cook.deviceId);
      } catch {
        return { sent: false, deleted: false, failed: true };
      }
      if (cook.liveActivityChannelId === undefined) {
        return { sent: false, deleted: false };
      }
      let apns: ActivityChannels;
      try {
        apns = deps.getApns();
      } catch (error) {
        channelFailed(cook.id, 'broadcast', error);
        return { sent: false, deleted: false };
      }
      const result = await endCookActivity(
        cook,
        { getChannels: () => apns, now: () => deps.now(), warn, log },
        unit
      );
      return result;
    },
  };
}

/**
 * #829 — the one production wiring of the Lock-screen Activity: the shared
 * APNs client, the push-tokens and cooks repositories, the Device's unit
 * (`deviceTemperatureUnit`), the real clock, and the invocation's logger.
 * Nothing here is reached until a call needs it, so importing a handler
 * reads no settings.
 */
export function defaultLockScreenActivity(logger: LockScreenLogger): LockScreenActivity {
  return lockScreenActivity({
    getApns: getSharedApnsClient,
    listPushTokens: async userId => (await getPushTokensRepository().listTokens(userId)).tokens,
    temperatureUnitOf: deviceTemperatureUnit,
    getStoredCook: (userId, cookId) => getCooksRepository().getStoredCook(userId, cookId),
    restartAfterMs: () => activityRestartAfterMs(process.env),
    now: () => new Date(),
    logger,
  });
}
