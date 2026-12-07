import type { InvocationContext, Timer } from '@azure/functions';

import type { CooksRepository } from '../../shared/cosmos/cooks-repository';
import { getCooksRepository } from './get-cooks-repository';
import { activityRestartDue } from './active-cook/active-cook';
import { applyToActiveCook } from './active-cook/active-cook-write';
import {
  activityRestartAfterMs,
  defaultLockScreenActivity,
  restartCutoff,
  type LockScreenActivity,
  type LockScreenLogger,
} from './lock-screen/lock-screen-activity';

/**
 * #252 — the timer that keeps a long cook on the lock screen: every minute it
 * restarts each running cook's lock-screen activity that is due, through the
 * Lock-screen Activity module (./lock-screen/, #830). A timer, not the
 * readings, so the restart happens on time when no readings are arriving.
 *
 * Each cook is read again and checked before anything is sent, and the
 * restart's event is recorded through the Active Cook module, landing only
 * while the cook still holds the channel the restart replaced, so a stop or a
 * reading's update in between is never undone; the module ends the old
 * channel only after that write lands, and when it does not, the fresh
 * activities are ended instead. One cook's failure never stops the others.
 * Logs counts only.
 */

export interface RestartCookActivitiesDeps {
  getRepository(): Pick<
    CooksRepository,
    'listActivityRestartsDue' | 'getStoredCook' | 'updateActiveCook'
  >;
  /** #830: the Lock-screen Activity (./lock-screen/), given the invocation's logger. */
  lockScreen(logger: LockScreenLogger): LockScreenActivity;
  restartAfterMs(): number;
  now(): Date;
}

export const defaultRestartCookActivitiesDeps: RestartCookActivitiesDeps = {
  getRepository: getCooksRepository,
  lockScreen: defaultLockScreenActivity,
  restartAfterMs: () => activityRestartAfterMs(process.env),
  now: () => new Date(),
};

export interface RestartSweep {
  due: number;
  restarted: number;
  started: number;
  accepted: number;
}

/** Where nothing is logged: a sweep called without the invocation's logger. */
const silent: LockScreenLogger = { warn: () => undefined, log: () => undefined };

export async function restartDueCookActivities(
  deps: RestartCookActivitiesDeps = defaultRestartCookActivitiesDeps,
  /** #329, #510: where the module warns a failed channel call and logs each one. */
  logger: LockScreenLogger = silent
): Promise<RestartSweep> {
  const sweep: RestartSweep = { due: 0, restarted: 0, started: 0, accepted: 0 };
  const afterMs = deps.restartAfterMs();
  const repository = deps.getRepository();
  const due = await repository.listActivityRestartsDue(restartCutoff(deps.now(), afterMs));
  sweep.due = due.length;
  for (const { id, userId } of due) {
    try {
      const cook = await repository.getStoredCook(userId, id);
      if (!cook || !activityRestartDue(cook, deps.now(), afterMs)) {
        continue;
      }
      // Built inside the Cook's try: a module that cannot be built costs this
      // Cook its tick, never the listing's warning.
      const { outcome } = await deps.lockScreen(logger).restart(cook, async event => {
        // Bookkeeping: the Owner sees no change, so it never announces (#760).
        const result = await applyToActiveCook({ userId, cookId: id, correlationId: id }, event, {
          repository,
        });
        return result.outcome === 'updated';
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
    const sweep = await restartDueCookActivities(deps, {
      warn: message => context.warn(message),
      log: message => context.log(message),
    });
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
