import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';

import {
  principalFromRequest,
  unauthenticatedResponse,
  type HeaderReader,
  type PrincipalResult,
} from '../../shared/auth/principal';
import {
  getCooksRepository,
  type CooksRepository,
  type StoredCookDocument,
} from '../../shared/cosmos/cooks-repository';
import { getDeviceOwnership, type DeviceOwnership } from '../../shared/cosmos/devices-repository';
import { chargeAfterError } from '../../shared/cosmos/request-charge';
import {
  correlationIdOf,
  errorBody,
  jsonResponse,
  readJsonBody,
  validationError,
} from '../devices/devices-http';
import { validateCookTargets, type ValidCookTargets } from './cook-requests';
import { deviceNotOwnedBody } from './device-ownership';
import { milestoneFields, milestoneStateOf } from './cook-milestones';
import { alarmsOnSmokerTargetChange } from './cook-alarms';
import { smokerFields, smokerReachDropped, smokerStateOf, smokerTargetChange } from './cook-smoker';
import { editCuts } from './milestone-rule';

/**
 * #240, #294 — PUT /cooks/{cookId}/targets: set, change and remove the Cuts,
 * Milestones and Smoker Target of one of the caller's RUNNING cooks.
 *
 * The body's `cuts` is the cook's whole set of Cuts after the save, and
 * `smokerTarget` its Smoker Target (left out: cleared), with the rules POST
 * /cooks applies. Saves are not merged, so the last save wins.
 *
 * ./milestone-rule.ts `editCuts` makes an edited Milestone (temperature, or
 * its Cut's Food Port) pending again. A new Smoker Target joins the Smoker
 * Target history at the server's clock and makes Smoker Ready pending again
 * (#368, ./cook-smoker.ts); a save without one clears the current Smoker
 * Target and keeps the history. A Milestone already met is
 * reached under the ordinary rule, on the next two readings. A save that
 * changes nothing writes nothing.
 *
 * Order of checks, as stop-cook: 400 on the body before any Cosmos call; the
 * cook is point-read in the caller's partition (404 when absent, including
 * another user's cook); a cook that is not running is 409 COOK_NOT_ACTIVE; its
 * device must be the caller's (403 DEVICE_NOT_OWNED). The write is a
 * read-then-replace with If-Match (CooksRepository.updateActiveCook), so it
 * cannot undo a concurrent stop or a write of the target rule: on a 412 it
 * reads the cook again and re-arms against the new version. A cook stopped in
 * between is 409.
 *
 * No SignalR message and no device twin change: the device does not know the
 * targets. An open cook screen picks the change up with its next read of the
 * cook (the iOS live screen reads it again after each pushed reading).
 */

export const COOK_NOT_ACTIVE = 'COOK_NOT_ACTIVE';

export type UpdateCookTargetsRepository = Pick<CooksRepository, 'getCook' | 'updateActiveCook'>;

export interface UpdateCookTargetsDeps {
  resolvePrincipal: (request: HeaderReader) => PrincipalResult;
  getRepository: () => UpdateCookTargetsRepository;
  getDeviceOwnership: (userId: string, deviceId: string) => Promise<DeviceOwnership>;
  /** When a Smoker Target is set (#368). Defaults to the server clock. */
  now?: () => Date;
}

const defaultDeps: UpdateCookTargetsDeps = {
  resolvePrincipal: principalFromRequest,
  getRepository: getCooksRepository,
  getDeviceOwnership,
};

/** The fields to write for `targets`, or `undefined` when nothing changes. */
function targetChange(
  cook: StoredCookDocument,
  targets: ValidCookTargets,
  at: string
): Partial<StoredCookDocument> | undefined {
  const milestonesBefore = milestoneStateOf(cook);
  const milestonesAfter = editCuts(milestonesBefore, targets.cuts);
  const sameSmoker = cook.targetTemps?.grill === targets.smokerTarget;
  if (sameSmoker && milestonesAfter === milestonesBefore) {
    return undefined;
  }
  // Cleared: the history, Smoker Range and Smoker Ready are kept as they are.
  // Clearing the Smoker Target also clears its open Alarm (#296).
  const smoker =
    targets.smokerTarget === undefined
      ? { ...smokerFields(smokerStateOf(cook)), ...alarmsOnSmokerTargetChange(cook, undefined, at) }
      : smokerTargetChange(cook, targets.smokerTarget, at);
  return {
    ...smoker,
    targetTemps: targets.smokerTarget === undefined ? undefined : { grill: targets.smokerTarget },
    ...milestoneFields(milestonesAfter),
    // #237's smoker reach is gone (#368); the probes' moved to the Milestones.
    ...smokerReachDropped(cook),
  };
}

export async function updateCookTargetsHandler(
  request: HttpRequest,
  context: InvocationContext,
  deps: UpdateCookTargetsDeps = defaultDeps
): Promise<HttpResponseInit> {
  const correlationId = correlationIdOf(request, context);

  const principal = deps.resolvePrincipal(request);
  if (!principal.authenticated) {
    return unauthenticatedResponse(principal.reason, correlationId);
  }
  const { userId } = principal.principal;

  const cookId = request.params['cookId'];
  if (!cookId || cookId.trim().length === 0) {
    return validationError('Missing required path parameter: cookId', correlationId, context);
  }

  const parsed = await readJsonBody(request);
  const validated = parsed
    ? validateCookTargets(parsed.body)
    : ({ ok: false, message: 'Request body must be valid JSON' } as const);
  if (!validated.ok) {
    return validationError(validated.message, correlationId, context);
  }
  const targets = validated.value;

  const notActive = (spent: number) =>
    jsonResponse(
      409,
      errorBody(COOK_NOT_ACTIVE, 'Targets can be changed only on a running cook', context),
      correlationId,
      spent
    );

  let spent = 0;
  try {
    const repository = deps.getRepository();
    const existing = await repository.getCook(userId, cookId);
    spent += existing.requestCharge;
    if (!existing.cook) {
      return jsonResponse(
        404,
        errorBody('NOT_FOUND', 'Cook not found', context),
        correlationId,
        spent
      );
    }
    if (existing.cook.status !== 'active') {
      return notActive(spent);
    }

    const ownership = await deps.getDeviceOwnership(userId, existing.cook.deviceId);
    spent += ownership.requestCharge;
    if (ownership.status !== 'owned') {
      return jsonResponse(403, deviceNotOwnedBody(context.invocationId), correlationId, spent);
    }

    const at = (deps.now ?? (() => new Date()))().toISOString();
    const result = await repository.updateActiveCook(userId, cookId, cook =>
      targetChange(cook, targets, at)
    );
    spent += result.requestCharge;
    context.log(`updateCookTargets outcome=${result.outcome} requestCharge=${spent}`);
    if (result.outcome === 'notActive') {
      return notActive(spent);
    }
    return jsonResponse(200, result.cook, correlationId, spent);
  } catch (error) {
    context.error('updateCookTargets failed: cosmos_update_failed');
    return jsonResponse(
      500,
      errorBody('INTERNAL_SERVER_ERROR', 'Failed to change the targets', context),
      correlationId,
      chargeAfterError(spent, error)
    );
  }
}
