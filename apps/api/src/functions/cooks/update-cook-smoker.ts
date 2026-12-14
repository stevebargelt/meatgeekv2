import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';

import { isPlainObject } from '../../shared/cosmos/users-repository';
import {
  invalidSmokerRange,
  invalidSmokerTarget,
  type ActiveCookEvent,
} from './active-cook/active-cook';
import { readJsonBody } from './cooks-http';
import {
  defaultOwnerCookCommandDeps,
  runOwnerCookCommand,
  type CommandInput,
  type OwnerCookCommand,
  type OwnerCookCommandDeps,
} from './owner-cook-command';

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
 * Order of checks and the conditional write are those of every Owner command
 * on an Active Cook (./owner-cook-command.ts, #950): 400 on the body before
 * any Cosmos call, 404 for a cook absent from the caller's partition, 409
 * COOK_NOT_ACTIVE, 403 DEVICE_NOT_OWNED, then a read-then-replace with
 * If-Match. #760: a change sends its owner `cook_changed`. No device twin
 * change.
 */

export type UpdateCookSmokerDeps = OwnerCookCommandDeps;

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
function valueOf(body: unknown, edit: SmokerEdit): CommandInput<number> {
  if (!isPlainObject(body)) return { ok: false, message: 'Request body must be a JSON object' };
  const extra = Object.keys(body).find(key => key !== edit.field);
  if (extra !== undefined) return { ok: false, message: `${extra} is not a field of this request` };
  if (body[edit.field] === undefined) return { ok: false, message: `${edit.field} is required` };
  const invalid = edit.invalid(body[edit.field]);
  if (invalid !== undefined) return { ok: false, message: `${edit.field}: ${invalid}` };
  return { ok: true, value: body[edit.field] as number };
}

/** The Owner command for one of the two routes. */
function smokerCommand(edit: SmokerEdit): OwnerCookCommand<number> {
  return {
    operation: edit.operation,
    validate: async request => {
      const parsed = await readJsonBody(request);
      return parsed
        ? valueOf(parsed.body, edit)
        : { ok: false, message: 'Request body must be valid JSON' };
    },
    event: edit.event,
    notActiveMessage: edit.notActiveMessage,
    // Only Smoker events reach the write: no target to be unknown.
    unknownTarget: 'notActive',
    failedMessage: edit.failedMessage,
  };
}

const UPDATE_SMOKER_TARGET = smokerCommand(SMOKER_TARGET_EDIT);
const UPDATE_SMOKER_RANGE = smokerCommand(SMOKER_RANGE_EDIT);

/** PUT /cooks/{cookId}/smoker-target. */
export function updateSmokerTargetHandler(
  request: HttpRequest,
  context: InvocationContext,
  deps: UpdateCookSmokerDeps = defaultOwnerCookCommandDeps
): Promise<HttpResponseInit> {
  return runOwnerCookCommand(UPDATE_SMOKER_TARGET, request, context, deps);
}

/** PUT /cooks/{cookId}/smoker-range. */
export function updateSmokerRangeHandler(
  request: HttpRequest,
  context: InvocationContext,
  deps: UpdateCookSmokerDeps = defaultOwnerCookCommandDeps
): Promise<HttpResponseInit> {
  return runOwnerCookCommand(UPDATE_SMOKER_RANGE, request, context, deps);
}
