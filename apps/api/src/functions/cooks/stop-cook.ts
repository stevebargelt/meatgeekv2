import { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';
import type { Cook } from '@meatgeekv2/api-interfaces';

import { buildCookEnvelope, COOK_STOPPED, SignalROutputMessage } from '../signalr/envelope';
import { principalFromRequest } from '../../shared/auth/principal';
import type { CooksRepository } from '../../shared/cosmos/cooks-repository';
import { getCooksRepository } from './get-cooks-repository';
import { getDeviceOwnership } from '../../shared/cosmos/devices-repository';
import { syncDeviceTwin, type SyncDeviceTwin } from '../../shared/iothub/device-twin-sync';
import {
  defaultLockScreenActivity,
  type LockScreenActivity,
  type LockScreenLogger,
} from './lock-screen/lock-screen-activity';
import {
  notFoundRefusal,
  runOwnerCookAction,
  type CommandApplied,
  type OwnerCookAction,
  type OwnerCookChecks,
} from './owner-cook-command';
import { deviceTwinUpdateFailedBody, runDeviceTwinStep } from './device-twin-step';

/**
 * MG-59 — stop a cook by durably completing the REAL persisted document.
 *
 * This handler no longer mints a synthetic placeholder cook (the old mock stamped
 * `name: `Cook ${id}``, `startTime: endTime`, `meatType: 'unknown'` and a
 * hardcoded `user-1` tenant). It now read-then-updates the actual cook the caller
 * started: it derives the partition `userId` from the authenticated Easy Auth
 * principal, point-reads `(userId, cookId)` in that single partition, transitions
 * it to `completed` with a real `endTime`, and returns the persisted final state.
 * The SignalR COOK_STOPPED envelope is emitted ONLY after that write succeeds, and
 * is delivered to the cook's owner: the authenticated principal's userId (HAR-57,
 * MG-30), never the deviceId.
 *
 * HAR-26 (MG-83, MG-88): the cook's device must belong to the caller. The
 * deviceId is only known from the stored cook, so the handler first point-reads
 * `(userId, cookId)` in the caller's partition (404 when absent), then point-reads
 * the device's ownership. A device registered to someone else, or not registered
 * at all, gets 403 DEVICE_NOT_OWNED with no write and no SignalR output. Only
 * then does the stop run. The RU header sums every read and write.
 *
 * HAR-66 (goal HAR-55): after the stop write, whether or not this call made the
 * transition, the device twin is synced to Cosmos, so a retried stop heals a
 * failed sync. A sync failure leaves the cook completed and answers 503
 * DEVICE_TWIN_UPDATE_FAILED; `cook_stopped` is emitted exactly as before.
 *
 * #250: when this call made the transition, the cook's lock-screen activity
 * is sent its end ("Cook ended", dismissed 15 minutes later) through the cook's
 * broadcast channel, which is then deleted (./lock-screen/, #829). A failure
 * there never fails the stop. #831: the end runs alongside the twin sync, not
 * before it, and the response waits for both.
 *
 * #950: the checks (401, 400, 404, 403), the request charge and the 500 are
 * those of every Owner command on a Cook (./owner-cook-command.ts). Stop
 * declares no 409 (`notActiveMessage: null`): it runs on a Cook in any state, so a retried stop is 200.
 *
 * Sanitization (MG-51 discipline): a dependency error can carry the account host,
 * the database/container name, or token fragments. None of it reaches a response
 * body or a log line — failures collapse to a fixed error class and the RU charge
 * surfaced for measurement is a bare number.
 */

/**
 * The repository surface stop-cook depends on. Injected behind {@link StopCookDeps}
 * so unit tests exercise the read-then-update path against a fake with no Azure and
 * no credentials.
 */
type StopCookRepository = Pick<CooksRepository, 'getCook' | 'stopCook'>;

/**
 * The seams stop-cook resolves the request through: those of every Owner
 * command (the principal, the cooks repository, the devices ownership read),
 * the twin sync and the lock screen. Defaulted to the real implementations; a
 * test injects fakes so neither Easy Auth, Cosmos nor IoT Hub is touched.
 */
export interface StopCookDeps extends OwnerCookChecks<StopCookRepository> {
  /** HAR-66: bring the device twin in line with Cosmos after the write. */
  syncDeviceTwin: SyncDeviceTwin;
  /** #829: the Lock-screen Activity (./lock-screen/), given the invocation's
   *  logger. Its `end` reads the stored Cook, sends "Cook ended" to every phone
   *  (#250) and deletes the channel. Absent: nothing is ended. Its failure
   *  never fails the stop. */
  lockScreen?: (logger: LockScreenLogger) => LockScreenActivity;
}

export const defaultStopCookDeps: StopCookDeps = {
  resolvePrincipal: principalFromRequest,
  getRepository: getCooksRepository,
  getDeviceOwnership,
  syncDeviceTwin,
  lockScreen: defaultLockScreenActivity,
};

// Built per request, not once at load: a module-level literal is a static
// mutant Stryker's Jest runner cannot kill (#950).
const stopCook = (deps: StopCookDeps): OwnerCookAction<undefined, StopCookRepository> => ({
  operation: 'stopCook',
  // Stop reads no body and no other path parameter.
  validate: () => ({ ok: true, value: undefined }),
  // A retried stop on a completed Cook answers 200: no 409.
  notActiveMessage: null,
  failedMessage: 'Failed to stop cook',
  failureClass: 'cosmos_stop_failed',
  apply: async ({
    userId,
    cookId,
    correlationId,
    repository,
    context,
  }): Promise<CommandApplied> => {
    // Read-then-update within the caller's partition. The repository
    // point-reads (userId, cookId) and only replaces the correctly-addressed
    // document when it exists — a miss returns `cook: undefined` WITHOUT
    // writing.
    const endTime = new Date().toISOString();
    const result = await repository.stopCook(userId, cookId, endTime);
    const stopped = result.cook;
    if (!stopped) {
      // The cook vanished between the read and the stop (cooks are never
      // deleted, so this is defensive) → 404, NO SignalR emit.
      return {
        outcome: 'gone',
        requestCharge: result.requestCharge,
        refusal: notFoundRefusal('Cook not found', context),
      };
    }

    // Emit COOK_STOPPED ONLY when THIS call's durable update performed the
    // transition (emit-after-write). An already-completed cook — a retried
    // stop whose first response was lost, or a concurrent stop that lost the
    // race — is still returned 200 idempotently, but is not re-announced: no
    // new write, no new event. Delivery is scoped to the owner: the
    // authenticated principal's userId, whose ownership of the device was
    // checked (HAR-57, MG-30). The envelope's deviceId and payload (MG-31:
    // name, startTime, ...) come from the persisted cook, not the caller.
    const messages: SignalROutputMessage<Cook>[] | undefined = result.transitioned
      ? [
          {
            target: COOK_STOPPED,
            userId,
            arguments: [buildCookEnvelope(COOK_STOPPED, stopped, correlationId)],
          },
        ]
      : undefined;

    return {
      outcome: result.transitioned ? 'stopped' : 'alreadyCompleted',
      requestCharge: result.requestCharge,
      cook: stopped,
      messages,
      afterApply: async () => {
        // #250: the lock screen shows "Cook ended" at once, only when this
        // call stopped the cook. #831: it runs alongside the twin step, so a
        // slow APNs never holds up telling the Device the cook stopped; it is
        // awaited before the response, so the invocation outlives it.
        const activityEnd = result.transitioned
          ? endLockScreenActivity(deps, context, userId, stopped.id)
          : Promise.resolve();
        // HAR-66: the twin follows Cosmos. Runs on every successful stop,
        // transitioned or not, so retrying a stop whose sync failed heals the
        // twin.
        const [twin] = await Promise.all([
          runDeviceTwinStep(
            deps.syncDeviceTwin,
            context,
            'stopCook',
            userId,
            stopped.deviceId,
            correlationId
          ),
          activityEnd,
        ]);
        return twin.ok
          ? { requestCharge: twin.requestCharge }
          : {
              requestCharge: twin.requestCharge,
              refusal: {
                status: 503,
                body: deviceTwinUpdateFailedBody(stopped.id, twin.reason, context.invocationId),
              },
            };
      },
    };
  },
});

/**
 * #250: ends the cook's lock-screen activity. Best effort: a failure leaves
 * the activity to go stale on its own and never fails the stop.
 */
async function endLockScreenActivity(
  deps: StopCookDeps,
  context: InvocationContext,
  userId: string,
  cookId: string
): Promise<void> {
  const lockScreen = deps.lockScreen;
  if (!lockScreen) {
    return;
  }
  let ended: { failed?: true };
  try {
    ended = await lockScreen({
      warn: message => context.warn(message),
      log: message => context.log(message),
    }).end(userId, cookId);
  } catch {
    ended = { failed: true };
  }
  if (ended.failed) {
    context.warn('stopCook: lock-screen activity not ended');
  }
}

export function stopCookHandler(
  request: HttpRequest,
  context: InvocationContext,
  deps: StopCookDeps = defaultStopCookDeps
): Promise<HttpResponseInit> {
  context.log('Processing stopCook request');
  return runOwnerCookAction(stopCook(deps), request, context, deps);
}
