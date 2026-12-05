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
import { isPlainObject } from '../../shared/cosmos/users-repository';
import { chargeAfterError } from '../../shared/cosmos/request-charge';
import {
  correlationIdOf,
  errorBody,
  jsonResponse,
  readJsonBody,
  validationError,
} from '../devices/devices-http';
import {
  invalidSmokerRange,
  invalidSmokerTarget,
  type ActiveCookEvent,
} from './active-cook/active-cook';
import { applyToActiveCook } from './active-cook/active-cook-write';
import { signalROutput } from '../signalr/envelope';
import { deviceNotOwnedBody } from './device-ownership';
import { COOK_NOT_ACTIVE } from './update-cook-targets';

/**
 * #369 — the Owner changes the Smoker Target or the Smoker Range of one of
 * their RUNNING cooks:
 *
 * - PUT /cooks/{cookId}/smoker-target, `{ "smokerTarget": <°F> }`: the value
 *   joins the Smoker Target history at the server's clock, becomes the current
 *   Smoker Target and makes Smoker Ready pending again (the Active Cook
 *   module's Smoker Target set, ./active-cook/active-cook.ts). The value
 *   already current changes nothing.
 * - PUT /cooks/{cookId}/smoker-range, `{ "smokerRange": <±°F> }`: the Smoker
 *   Range from now on. Smoker Ready is kept (the module's Smoker Range set).
 *   The range already set changes nothing.
 *
 * A request that changes nothing writes nothing and answers 200 with the cook.
 * Order of checks and the conditional write are those of
 * ./update-cook-targets.ts: 400 on the body before any Cosmos call, 404 for a
 * cook absent from the caller's partition, 409 COOK_NOT_ACTIVE, 403
 * DEVICE_NOT_OWNED, then a read-then-replace with If-Match. #760: a change
 * sends its owner `cook_changed`, as ./update-cook-targets.ts does. No device
 * twin change.
 */

type UpdateCookSmokerRepository = Pick<CooksRepository, 'getCook' | 'updateActiveCook'>;

export interface UpdateCookSmokerDeps {
  resolvePrincipal: (request: HeaderReader) => PrincipalResult;
  getRepository: () => UpdateCookSmokerRepository;
  getDeviceOwnership: (userId: string, deviceId: string) => Promise<DeviceOwnership>;
  /** When a Smoker Target is set. */
  now: () => Date;
}

const defaultDeps: UpdateCookSmokerDeps = {
  resolvePrincipal: principalFromRequest,
  getRepository: getCooksRepository,
  getDeviceOwnership,
  now: () => new Date(),
};

/** One of the two routes: its body field, its validation and its event. */
interface SmokerEdit {
  readonly operation: string;
  readonly field: 'smokerTarget' | 'smokerRange';
  readonly invalid: (value: unknown) => string | undefined;
  /** The Active Cook event the body's value stands for, at `at`. */
  readonly event: (value: number, at: string) => ActiveCookEvent;
  readonly notActiveMessage: string;
  readonly failedMessage: string;
}

const SMOKER_TARGET_EDIT: SmokerEdit = {
  operation: 'updateSmokerTarget',
  field: 'smokerTarget',
  invalid: invalidSmokerTarget,
  event: (smokerTarget, at) => ({ kind: 'smokerTargetSet', smokerTarget, at }),
  notActiveMessage: 'The Smoker Target can be changed only on a running cook',
  failedMessage: 'Failed to change the Smoker Target',
};

const SMOKER_RANGE_EDIT: SmokerEdit = {
  operation: 'updateSmokerRange',
  field: 'smokerRange',
  invalid: invalidSmokerRange,
  event: smokerRange => ({ kind: 'smokerRangeSet', smokerRange }),
  notActiveMessage: 'The Smoker Range can be changed only on a running cook',
  failedMessage: 'Failed to change the Smoker Range',
};

/** The body's value, or the 400 message. */
function valueOf(
  body: unknown,
  edit: SmokerEdit
): { ok: true; value: number } | { ok: false; message: string } {
  if (!isPlainObject(body)) return { ok: false, message: 'Request body must be a JSON object' };
  const extra = Object.keys(body).find(key => key !== edit.field);
  if (extra !== undefined) return { ok: false, message: `${extra} is not a field of this request` };
  if (body[edit.field] === undefined) return { ok: false, message: `${edit.field} is required` };
  const invalid = edit.invalid(body[edit.field]);
  if (invalid !== undefined) return { ok: false, message: `${edit.field}: ${invalid}` };
  return { ok: true, value: body[edit.field] as number };
}

async function updateCookSmoker(
  edit: SmokerEdit,
  request: HttpRequest,
  context: InvocationContext,
  deps: UpdateCookSmokerDeps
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
    ? valueOf(parsed.body, edit)
    : ({ ok: false, message: 'Request body must be valid JSON' } as const);
  if (!validated.ok) {
    return validationError(validated.message, correlationId, context);
  }
  const value = validated.value;

  const notActive = (spent: number) =>
    jsonResponse(
      409,
      errorBody(COOK_NOT_ACTIVE, edit.notActiveMessage, context),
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

    const at = deps.now().toISOString();
    const result = await applyToActiveCook(
      { userId, cookId, correlationId },
      edit.event(value, at),
      { repository }
    );
    spent += result.requestCharge;
    context.log(`${edit.operation} outcome=${result.outcome} requestCharge=${spent}`);
    // Only Smoker events reach the write: no target to be unknown.
    if (result.outcome === 'notActive' || result.outcome === 'unknownTarget') {
      return notActive(spent);
    }
    context.extraOutputs.set(signalROutput, result.messages);
    return jsonResponse(200, result.cook, correlationId, spent);
  } catch (error) {
    context.error(`${edit.operation} failed: cosmos_update_failed`);
    return jsonResponse(
      500,
      errorBody('INTERNAL_SERVER_ERROR', edit.failedMessage, context),
      correlationId,
      chargeAfterError(spent, error)
    );
  }
}

/** PUT /cooks/{cookId}/smoker-target. */
export function updateSmokerTargetHandler(
  request: HttpRequest,
  context: InvocationContext,
  deps: UpdateCookSmokerDeps = defaultDeps
): Promise<HttpResponseInit> {
  return updateCookSmoker(SMOKER_TARGET_EDIT, request, context, deps);
}

/** PUT /cooks/{cookId}/smoker-range. */
export function updateSmokerRangeHandler(
  request: HttpRequest,
  context: InvocationContext,
  deps: UpdateCookSmokerDeps = defaultDeps
): Promise<HttpResponseInit> {
  return updateCookSmoker(SMOKER_RANGE_EDIT, request, context, deps);
}
