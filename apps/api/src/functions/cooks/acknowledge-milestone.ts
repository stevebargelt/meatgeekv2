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
import { correlationIdOf, errorBody, jsonResponse, validationError } from '../devices/devices-http';
import { milestoneFields, milestonesAlertedOf, milestoneStateOf } from './cook-milestones';
import { deviceNotOwnedBody } from './device-ownership';
import { acknowledgeMilestone } from './milestone-rule';
import {
  nonEmpty,
  retargetSmoker,
  smokerTargetStateOf,
  withSmokerTarget,
} from './smoker-reach-rule';
import { COOK_NOT_ACTIVE } from './update-cook-targets';

/**
 * #294, #362 — POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge: the
 * Owner acknowledges a reached Milestone of their RUNNING cook.
 *
 * The Milestone becomes `acknowledged` at the server's clock
 * (./milestone-rule.ts `acknowledgeMilestone`). One that carries a Smoker
 * Target applies it: it becomes the cook's Smoker Target (stored as
 * `targetTemps.grill`), and a change re-arms the smoker's reach as PUT
 * /cooks/{cookId}/targets does. A Milestone that is pending or already
 * acknowledged changes nothing and answers 200, so a retried notification
 * action is safe; one the cook does not have is 404.
 *
 * Order of checks and the conditional write are those of
 * ./update-cook-targets.ts.
 */

export type AcknowledgeMilestoneRepository = Pick<CooksRepository, 'getCook' | 'updateActiveCook'>;

export interface AcknowledgeMilestoneDeps {
  resolvePrincipal: (request: HeaderReader) => PrincipalResult;
  getRepository: () => AcknowledgeMilestoneRepository;
  getDeviceOwnership: (userId: string, deviceId: string) => Promise<DeviceOwnership>;
  now: () => Date;
}

const defaultDeps: AcknowledgeMilestoneDeps = {
  resolvePrincipal: principalFromRequest,
  getRepository: getCooksRepository,
  getDeviceOwnership,
  now: () => new Date(),
};

function hasMilestone(cook: StoredCookDocument, milestoneId: string): boolean {
  return milestoneStateOf(cook).cuts.some(cut => cut.milestones.some(m => m.id === milestoneId));
}

/** The fields to write, or `undefined` when the Milestone is not reached. */
function acknowledgement(
  cook: StoredCookDocument,
  milestoneId: string,
  at: string
): Partial<StoredCookDocument> | undefined {
  const acknowledged = acknowledgeMilestone(milestoneStateOf(cook), milestoneId, at);
  if (acknowledged === undefined) return undefined;
  const before = cook.targetTemps?.grill;
  const after = acknowledged.smokerTarget ?? before;
  const smoker = withSmokerTarget({}, retargetSmoker(smokerTargetStateOf(cook), before, after));
  return {
    ...(after !== undefined ? { targetTemps: { ...cook.targetTemps, grill: after } } : {}),
    ...milestoneFields(acknowledged.state, smoker.targetsReached),
    ...(cook.cuts === undefined ? { milestonesAlerted: nonEmpty(milestonesAlertedOf(cook)) } : {}),
    targetsPending: nonEmpty(smoker.targetsPending),
    targetsSeen: nonEmpty(smoker.targetsSeen),
  };
}

export async function acknowledgeMilestoneHandler(
  request: HttpRequest,
  context: InvocationContext,
  deps: AcknowledgeMilestoneDeps = defaultDeps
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
  const milestoneId = request.params['milestoneId'];
  if (!milestoneId || milestoneId.trim().length === 0) {
    return validationError('Missing required path parameter: milestoneId', correlationId, context);
  }

  const notActive = (spent: number) =>
    jsonResponse(
      409,
      errorBody(COOK_NOT_ACTIVE, 'A Milestone can be acknowledged only on a running cook', context),
      correlationId,
      spent
    );
  const notFound = (message: string, spent: number) =>
    jsonResponse(404, errorBody('NOT_FOUND', message, context), correlationId, spent);

  let spent = 0;
  try {
    const repository = deps.getRepository();
    const existing = await repository.getCook(userId, cookId);
    spent += existing.requestCharge;
    if (!existing.cook) {
      return notFound('Cook not found', spent);
    }
    if (existing.cook.status !== 'active') {
      return notActive(spent);
    }

    const ownership = await deps.getDeviceOwnership(userId, existing.cook.deviceId);
    spent += ownership.requestCharge;
    if (ownership.status !== 'owned') {
      return jsonResponse(403, deviceNotOwnedBody(context.invocationId), correlationId, spent);
    }

    const at = deps.now().toISOString();
    let known = true;
    const result = await repository.updateActiveCook(userId, cookId, cook => {
      known = hasMilestone(cook, milestoneId);
      return known ? acknowledgement(cook, milestoneId, at) : undefined;
    });
    spent += result.requestCharge;
    context.log(`acknowledgeMilestone outcome=${result.outcome} requestCharge=${spent}`);
    if (result.outcome === 'notActive') {
      return notActive(spent);
    }
    if (!known) {
      return notFound('Milestone not found', spent);
    }
    return jsonResponse(200, result.cook, correlationId, spent);
  } catch (error) {
    context.error('acknowledgeMilestone failed: cosmos_update_failed');
    return jsonResponse(
      500,
      errorBody('INTERNAL_SERVER_ERROR', 'Failed to acknowledge the Milestone', context),
      correlationId,
      chargeAfterError(spent, error)
    );
  }
}
