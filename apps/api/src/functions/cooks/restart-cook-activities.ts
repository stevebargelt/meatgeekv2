import type { InvocationContext, Timer } from '@azure/functions';

import type { ActivityChannels, ApnsClient } from '../../shared/apns/apns-client';
import { getSharedApnsClient } from '../../shared/apns/shared-client';
import type { CooksRepository } from '../../shared/cosmos/cooks-repository';
import { getCooksRepository } from './get-cooks-repository';
import { getDevicesRepository } from '../../shared/cosmos/devices-repository';
import {
  getPushTokensRepository,
  type PushTokensRepository,
} from '../../shared/cosmos/push-tokens-repository';
import { activityRestartDue } from './active-cook/active-cook';
import { applyToActiveCook } from './active-cook/active-cook-write';
import {
  activityRestartAfterMs,
  restartCookActivity,
  restartCutoff,
} from './cook-activity-restart';
import type { TemperatureUnit } from './temperature-unit';

/**
 * #252 — the timer that keeps a long cook on the lock screen: every minute it
 * restarts each running cook's lock-screen activity that is due
 * (./cook-activity-restart.ts). A timer, not the readings, so the restart
 * happens on time when no readings are arriving.
 *
 * Each cook is read again and checked before anything is sent, and the
 * restart's write lands only while the cook still holds the channel the
 * restart replaced, so a stop or a reading's update in between is never
 * undone; the old channel is ended only after that write lands, and when it
 * does not, the fresh activities are ended instead. One cook's failure never stops the others. Logs counts only.
 */

export interface RestartCookActivitiesDeps {
  getRepository(): Pick<
    CooksRepository,
    'listActivityRestartsDue' | 'getStoredCook' | 'updateActiveCook'
  >;
  getPushTokens(): Pick<PushTokensRepository, 'listTokens'>;
  getChannels(): ActivityChannels;
  getApns(): Pick<ApnsClient, 'startActivity'>;
  temperatureUnitOf(userId: string, deviceId: string): Promise<TemperatureUnit>;
  restartAfterMs(): number;
  now(): Date;
}

const defaultRestartCookActivitiesDeps: RestartCookActivitiesDeps = {
  getRepository: getCooksRepository,
  getPushTokens: getPushTokensRepository,
  getChannels: getSharedApnsClient,
  getApns: getSharedApnsClient,
  temperatureUnitOf: async (userId, deviceId) => {
    const ownership = await getDevicesRepository().getDeviceOwnership(userId, deviceId);
    return ownership.status === 'owned'
      ? (ownership.device.configuration?.temperatureUnit ?? 'fahrenheit')
      : 'fahrenheit';
  },
  restartAfterMs: () => activityRestartAfterMs(process.env),
  now: () => new Date(),
};

export interface RestartSweep {
  due: number;
  restarted: number;
  started: number;
  accepted: number;
}

export async function restartDueCookActivities(
  deps: RestartCookActivitiesDeps = defaultRestartCookActivitiesDeps,
  /** #329: where a failed channel call is warned. */
  warn?: (message: string) => void,
  /** #510: where every channel call is logged at info. */
  log?: (message: string) => void
): Promise<RestartSweep> {
  const sweep: RestartSweep = { due: 0, restarted: 0, started: 0, accepted: 0 };
  const afterMs = deps.restartAfterMs();
  const repository = deps.getRepository();
  const due = await repository.listActivityRestartsDue(restartCutoff(deps.now(), afterMs));
  sweep.due = due.length;
  for (const { id, userId, deviceId } of due) {
    try {
      const cook = await repository.getStoredCook(userId, id);
      if (!cook || !activityRestartDue(cook, deps.now(), afterMs)) {
        continue;
      }
      const [{ tokens }, unit] = await Promise.all([
        deps.getPushTokens().listTokens(userId),
        deps.temperatureUnitOf(userId, deviceId).catch((): TemperatureUnit => 'fahrenheit'),
      ]);
      const replaced = cook.liveActivityChannelId;
      const outcome = await restartCookActivity(cook, tokens, unit, {
        getChannels: deps.getChannels,
        getApns: deps.getApns,
        now: deps.now,
        warn,
        log,
        record: async write => {
          // Bookkeeping: the Owner sees no change, so it never announces (#760).
          const result = await applyToActiveCook(
            { userId, cookId: id, correlationId: id },
            { kind: 'activityRestarted', channelId: replaced, fields: write },
            { repository }
          );
          return result.outcome === 'updated';
        },
      });
      if (!outcome.recorded) {
        continue;
      }
      sweep.restarted += 1;
      sweep.started += outcome.started;
      sweep.accepted += outcome.accepted;
    } catch {
      // This cook is due again on the next tick.
    }
  }
  return sweep;
}

export async function restartCookActivitiesHandler(
  _timer: Timer,
  context: InvocationContext,
  deps: RestartCookActivitiesDeps = defaultRestartCookActivitiesDeps
): Promise<void> {
  try {
    const sweep = await restartDueCookActivities(
      deps,
      message => context.warn(message),
      message => context.log(message)
    );
    if (sweep.due > 0) {
      context.log(
        `activity-restart: due=${sweep.due} restarted=${sweep.restarted}` +
          ` activityStarts=${sweep.started} accepted=${sweep.accepted}`
      );
    }
  } catch {
    context.warn('activity-restart: the due cooks could not be listed; retried next minute');
  }
}
