import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';

import {
  principalFromRequest,
  unauthenticatedResponse,
  type HeaderReader,
  type PrincipalResult,
} from '../../shared/auth/principal';
import type { CooksRepository } from '../../shared/cosmos/cooks-repository';
import { getDeviceOwnership, type DeviceOwnership } from '../../shared/cosmos/devices-repository';
import { chargeAfterError } from '../../shared/cosmos/request-charge';
import { signalROutput } from '../signalr/envelope';
import type { ActiveCookEvent } from './active-cook/active-cook';
import { applyToActiveCook } from './active-cook/active-cook-write';
import {
  COOK_NOT_ACTIVE,
  correlationIdOf,
  errorBody,
  jsonResponse,
  validationError,
} from './cooks-http';
import { deviceNotOwnedBody } from './device-ownership';
import { getCooksRepository } from './get-cooks-repository';

/**
 * #950 — an Owner's command on an Active Cook: the one sequence every such
 * route runs, so a rule about it is changed in one place.
 *
 * A command ({@link OwnerCookCommand}) declares only what makes it different:
 * how it validates its path and body, the Active Cook event it applies, and
 * what it answers for each outcome. {@link runOwnerCookCommand} runs, in this
 * fixed order:
 *
 * 1. the principal: 401, before any Cosmos call;
 * 2. the `cookId` path parameter, then the command's own validation: 400,
 *    before any Cosmos call;
 * 3. the Cook, point-read in the caller's partition: 404 `Cook not found`, the
 *    same for a Cook that does not exist and another user's;
 * 4. the Cook running: 409 {@link COOK_NOT_ACTIVE} with the command's message;
 * 5. the Cook's Device the caller's: 403 DEVICE_NOT_OWNED;
 * 6. the event, through the Active Cook write (./active-cook/active-cook-write.ts):
 *    a read-then-replace with If-Match that re-runs on a 412, so it cannot undo
 *    a concurrent stop (409) or a write of the target rule;
 * 7. its outcome: 200 with the Cook, `cook_changed` to the Owner when the
 *    Owner sees a change (#760), or the command's declared answer for a
 *    Milestone or Alarm the Cook does not have.
 *
 * Every answer after step 2 carries the request charge of every Cosmos call it
 * made, a 500 included. A Cosmos failure is a 500 with the command's fixed
 * message, and the log line names only the operation.
 *
 * Stop is not yet run through here (it stops a Cook whatever its state, and
 * syncs the Device twin, ADR-0009); start-cook never is (ADR-0012).
 */

/** The repository surface a command uses. */
type OwnerCookCommandRepository = Pick<CooksRepository, 'getCook' | 'updateActiveCook'>;

/** The seams the sequence resolves a request through; tests pass fakes. */
export interface OwnerCookCommandDeps {
  resolvePrincipal: (request: HeaderReader) => PrincipalResult;
  getRepository: () => OwnerCookCommandRepository;
  getDeviceOwnership: (userId: string, deviceId: string) => Promise<DeviceOwnership>;
  /** The event's time (a Milestone or Alarm acknowledged, a Smoker Target
   *  set). */
  now: () => Date;
}

export const defaultOwnerCookCommandDeps: OwnerCookCommandDeps = {
  resolvePrincipal: principalFromRequest,
  getRepository: getCooksRepository,
  getDeviceOwnership,
  now: () => new Date(),
};

/** A command's validated input, or the 400 message. */
export type CommandInput<Input> =
  | { readonly ok: true; readonly value: Input }
  | { readonly ok: false; readonly message: string };

/** One Owner command: what it reads from the request and the event it applies. */
export interface OwnerCookCommand<Input> {
  /** Names the command in its log lines. */
  readonly operation: string;
  /** Its path parameters other than `cookId`, and its body. Reads no Cosmos. */
  readonly validate: (request: HttpRequest) => Promise<CommandInput<Input>> | CommandInput<Input>;
  /** The Active Cook event `input` stands for, at `at`. */
  readonly event: (input: Input, at: string) => ActiveCookEvent;
  /** The 409's message. */
  readonly notActiveMessage: string;
  /**
   * What an event naming a Milestone or Alarm the Cook lacks answers: a 404
   * with this message, or the 409 not-active answer for a command whose event
   * names none (it never happens).
   */
  readonly unknownTarget: { readonly status: 404; readonly message: string } | 'notActive';
  /** The 500's message. */
  readonly failedMessage: string;
}

/** Runs `command` on the Cook `request` names, for the signed-in Owner. */
export async function runOwnerCookCommand<Input>(
  command: OwnerCookCommand<Input>,
  request: HttpRequest,
  context: InvocationContext,
  deps: OwnerCookCommandDeps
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
  const input = await command.validate(request);
  if (!input.ok) {
    return validationError(input.message, correlationId, context);
  }

  const notActive = (spent: number) =>
    jsonResponse(
      409,
      errorBody(COOK_NOT_ACTIVE, command.notActiveMessage, context),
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
    const result = await applyToActiveCook(
      { userId, cookId, correlationId },
      command.event(input.value, at),
      { repository }
    );
    spent += result.requestCharge;
    context.log(`${command.operation} outcome=${result.outcome} requestCharge=${spent}`);
    if (result.outcome === 'notActive') {
      return notActive(spent);
    }
    if (result.outcome === 'unknownTarget') {
      return command.unknownTarget === 'notActive'
        ? notActive(spent)
        : notFound(command.unknownTarget.message, spent);
    }
    context.extraOutputs.set(signalROutput, result.messages);
    return jsonResponse(200, result.cook, correlationId, spent);
  } catch (error) {
    context.error(`${command.operation} failed: cosmos_update_failed`);
    return jsonResponse(
      500,
      errorBody('INTERNAL_SERVER_ERROR', command.failedMessage, context),
      correlationId,
      chargeAfterError(spent, error)
    );
  }
}
