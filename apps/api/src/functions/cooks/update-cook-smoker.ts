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
import { isPlainObject } from '../../shared/cosmos/users-repository';
import { chargeAfterError } from '../../shared/cosmos/request-charge';
import {
  correlationIdOf,
  errorBody,
  jsonResponse,
  readJsonBody,
  validationError,
} from '../devices/devices-http';
import { smokerFields, smokerReachDropped, smokerStateOf, smokerTargetChange } from './cook-smoker';
import { deviceNotOwnedBody } from './device-ownership';
import { changeSmokerRange, invalidSmokerRange, invalidSmokerTarget } from './smoker-rule';
import { COOK_NOT_ACTIVE } from './update-cook-targets';

/**
 * #369 — the Owner changes the Smoker Target or the Smoker Range of one of
 * their RUNNING cooks:
 *
 * - PUT /cooks/{cookId}/smoker-target, `{ "smokerTarget": <°F> }`: the value
 *   joins the Smoker Target history at the server's clock, becomes the current
 *   Smoker Target and makes Smoker Ready pending again (./cook-smoker.ts
 *   `smokerTargetChange`). The value already current changes nothing.
 * - PUT /cooks/{cookId}/smoker-range, `{ "smokerRange": <±°F> }`: the Smoker
 *   Range from now on. Smoker Ready is kept (./smoker-rule.ts
 *   `changeSmokerRange`). The range already set changes nothing.
 *
 * A request that changes nothing writes nothing and answers 200 with the cook.
 * Order of checks and the conditional write are those of
 * ./update-cook-targets.ts: 400 on the body before any Cosmos call, 404 for a
 * cook absent from the caller's partition, 409 COOK_NOT_ACTIVE, 403
 * DEVICE_NOT_OWNED, then a read-then-replace with If-Match. No SignalR message
 * and no device twin change.
 */

export type UpdateCookSmokerRepository = Pick<CooksRepository, 'getCook' | 'updateActiveCook'>;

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

/** One of the two routes: its body field, its rule and its write. */
interface SmokerEdit {
  readonly operation: string;
  readonly field: 'smokerTarget' | 'smokerRange';
  readonly invalid: (value: unknown) => string | undefined;
  /** What changes, as in ./update-cook-targets.ts: the fields to write, or
   *  `undefined` when nothing changes. */
  readonly change: (
    cook: StoredCookDocument,
    value: number,
    at: string
  ) => Partial<StoredCookDocument> | undefined;
  readonly notActiveMessage: string;
  readonly failedMessage: string;
}

const SMOKER_TARGET_EDIT: SmokerEdit = {
  operation: 'updateSmokerTarget',
  field: 'smokerTarget',
  invalid: invalidSmokerTarget,
  change: (cook, temperature, at) => {
    const fields = smokerTargetChange(cook, temperature, at);
    // #237's smoker reach is gone (#368): every write of the rules drops it.
    return fields === undefined ? undefined : { ...fields, ...smokerReachDropped(cook) };
  },
  notActiveMessage: 'The Smoker Target can be changed only on a running cook',
  failedMessage: 'Failed to change the Smoker Target',
};

const SMOKER_RANGE_EDIT: SmokerEdit = {
  operation: 'updateSmokerRange',
  field: 'smokerRange',
  invalid: invalidSmokerRange,
  change: (cook, range) => {
    const before = smokerStateOf(cook);
    const after = changeSmokerRange(before, range);
    if (after === before) return undefined;
    return { ...smokerFields(after), ...smokerReachDropped(cook) };
  },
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
    const result = await repository.updateActiveCook(userId, cookId, cook =>
      edit.change(cook, value, at)
    );
    spent += result.requestCharge;
    context.log(`${edit.operation} outcome=${result.outcome} requestCharge=${spent}`);
    if (result.outcome === 'notActive') {
      return notActive(spent);
    }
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
