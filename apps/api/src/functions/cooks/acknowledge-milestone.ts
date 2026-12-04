import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';

import {
  principalFromRequest,
  unauthenticatedResponse,
  type HeaderReader,
  type PrincipalResult,
} from '../../shared/auth/principal';
import type { CooksRepository } from '../../shared/cosmos/cooks-repository';
import { getCooksRepository } from './get-cooks-repository';
import { getDeviceOwnership, type DeviceOwnership } from '../../shared/cosmos/devices-repository';
import { chargeAfterError } from '../../shared/cosmos/request-charge';
import { correlationIdOf, errorBody, jsonResponse, validationError } from '../devices/devices-http';
import { changeOn, hasMilestone } from './active-cook/active-cook';
import { deviceNotOwnedBody } from './device-ownership';
import { cookChangedMessage } from '../signalr/cook-changed';
import { signalROutput } from '../signalr/envelope';
import { COOK_NOT_ACTIVE } from './update-cook-targets';

/**
 * #294, #362 — POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge: the
 * Owner acknowledges a reached Milestone of their RUNNING cook.
 *
 * The Milestone becomes `acknowledged` at the server's clock (the Active Cook
 * module's Milestone acknowledged, ./active-cook/active-cook.ts). One that
 * carries a Smoker Target applies it at the same time: it joins the Smoker
 * Target history and becomes the cook's Smoker Target (#368), and Smoker Ready
 * is pending again when it changed. A Milestone that is pending or already
 * acknowledged changes nothing and answers 200, so a retried notification
 * action is safe; one the cook does not have is 404.
 *
 * Order of checks and the conditional write are those of
 * ./update-cook-targets.ts.
 *
 * #734: the acknowledge that changed the Milestone sends `cook_changed` to the
 * caller, the cook's owner, so their open Cook pages read the cook again. One
 * that changed nothing sends nothing.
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
    // Stryker disable next-line BooleanLiteral: updateActiveCook runs the change below on every outcome but notActive, which returns before `known` is read, so this first value is never read
    let known = true;
    const change = changeOn({ kind: 'milestoneAcknowledged', milestoneId, at });
    const result = await repository.updateActiveCook(userId, cookId, cook => {
      known = hasMilestone(cook, milestoneId);
      return change(cook);
    });
    spent += result.requestCharge;
    context.log(`acknowledgeMilestone outcome=${result.outcome} requestCharge=${spent}`);
    if (result.outcome === 'notActive') {
      return notActive(spent);
    }
    if (!known) {
      return notFound('Milestone not found', spent);
    }
    if (result.outcome === 'updated') {
      context.extraOutputs.set(signalROutput, [
        cookChangedMessage(userId, result.cook, correlationId),
      ]);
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
