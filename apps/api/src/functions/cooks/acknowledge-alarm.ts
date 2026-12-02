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
import { changeOn, hasAlarm } from './active-cook/active-cook';
import { deviceNotOwnedBody } from './device-ownership';
import { COOK_NOT_ACTIVE } from './update-cook-targets';

/**
 * #296 — POST /cooks/{cookId}/alarms/{alarmId}/acknowledge: the Owner
 * acknowledges an Alarm of their RUNNING cook, from the notification's
 * Acknowledge action or the app.
 *
 * The Alarm gets `acknowledgedAt` at the server's clock (the Active Cook
 * module's Alarm acknowledged, ./active-cook/active-cook.ts), which stops its
 * Notification repeating; it stays open until it clears. Like every write of
 * the module, it also drops #237's smoker reach. An Alarm already acknowledged
 * or cleared changes nothing and answers 200, so a retried notification action
 * is safe; one the cook does not have is 404.
 *
 * Order of checks and the conditional write are those of
 * ./acknowledge-milestone.ts.
 */

export type AcknowledgeAlarmRepository = Pick<CooksRepository, 'getCook' | 'updateActiveCook'>;

export interface AcknowledgeAlarmDeps {
  resolvePrincipal: (request: HeaderReader) => PrincipalResult;
  getRepository: () => AcknowledgeAlarmRepository;
  getDeviceOwnership: (userId: string, deviceId: string) => Promise<DeviceOwnership>;
  now: () => Date;
}

const defaultDeps: AcknowledgeAlarmDeps = {
  resolvePrincipal: principalFromRequest,
  getRepository: getCooksRepository,
  getDeviceOwnership,
  now: () => new Date(),
};

export async function acknowledgeAlarmHandler(
  request: HttpRequest,
  context: InvocationContext,
  deps: AcknowledgeAlarmDeps = defaultDeps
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
  const alarmId = request.params['alarmId'];
  if (!alarmId || alarmId.trim().length === 0) {
    return validationError('Missing required path parameter: alarmId', correlationId, context);
  }

  const notActive = (spent: number) =>
    jsonResponse(
      409,
      errorBody(COOK_NOT_ACTIVE, 'An Alarm can be acknowledged only on a running cook', context),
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
    const change = changeOn({ kind: 'alarmAcknowledged', alarmId, at });
    const result = await repository.updateActiveCook(userId, cookId, cook => {
      known = hasAlarm(cook, alarmId);
      return change(cook);
    });
    spent += result.requestCharge;
    context.log(`acknowledgeAlarm outcome=${result.outcome} requestCharge=${spent}`);
    if (result.outcome === 'notActive') {
      return notActive(spent);
    }
    if (!known) {
      return notFound('Alarm not found', spent);
    }
    return jsonResponse(200, result.cook, correlationId, spent);
  } catch (error) {
    context.error('acknowledgeAlarm failed: cosmos_update_failed');
    return jsonResponse(
      500,
      errorBody('INTERNAL_SERVER_ERROR', 'Failed to acknowledge the Alarm', context),
      correlationId,
      chargeAfterError(spent, error)
    );
  }
}
