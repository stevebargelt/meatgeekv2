import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';
import type { Cook } from '@meatgeekv2/api-interfaces';

import {
  principalFromRequest,
  unauthenticatedResponse,
  type HeaderReader,
  type PrincipalResult,
} from '../../shared/auth/principal';
import type { CooksRepository } from '../../shared/cosmos/cooks-repository';
import { getDeviceOwnership, type DeviceOwnership } from '../../shared/cosmos/devices-repository';
import { chargeAfterError } from '../../shared/cosmos/request-charge';
import { signalROutput, type SignalROutputMessage } from '../signalr/envelope';
import type { ActiveCookEvent } from './active-cook/active-cook';
import { applyToActiveCook } from './active-cook/active-cook-write';
import {
  cookNotActiveBody,
  correlationIdOf,
  errorBody,
  jsonResponse,
  validationError,
} from './cooks-http';
import { deviceNotOwnedBody } from './device-ownership';
import { getCooksRepository } from './get-cooks-repository';

/**
 * #950 — an Owner's command on a Cook: the one sequence every such route runs,
 * so a rule about it is changed in one place.
 *
 * A command ({@link OwnerCookAction}) declares only what makes it different:
 * how it validates its path and body, what it applies, and what it answers.
 * {@link runOwnerCookAction} runs, in this fixed order:
 *
 * 1. the principal: 401, before any Cosmos call;
 * 2. the `cookId` path parameter, then the command's own validation: 400,
 *    before any Cosmos call;
 * 3. the Cook, point-read in the caller's partition: 404 `Cook not found`, the
 *    same for a Cook that does not exist and another user's;
 * 4. for a command that needs a running Cook, the Cook running: 409
 *    COOK_NOT_ACTIVE ({@link cookNotActiveBody}) with the command's message.
 *    Stop declares `null` and runs on a Cook in any state, so a retried stop
 *    answers 200;
 * 5. the Cook's Device the caller's: 403 DEVICE_NOT_OWNED;
 * 6. the command's write, which answers the stored Cook, the SignalR messages
 *    to send, or a refusal (a 404 or 409 the command declares);
 * 7. the messages set on the SignalR output, then the command's after-apply
 *    step when it has one (stop's Device twin step, ADR-0009), whose refusal
 *    (stop's 503) still sends the messages; else 200 with the Cook.
 *
 * The Active Cook commands ({@link OwnerCookCommand}, run by
 * {@link runOwnerCookCommand}) are declared by their Active Cook event: step 6
 * is the Active Cook write (./active-cook/active-cook-write.ts), a
 * read-then-replace with If-Match that re-runs on a 412, so it cannot undo a
 * concurrent stop (409) or a write of the target rule; its messages are
 * `cook_changed` when the Owner sees a change (#760).
 *
 * Every answer after step 2 carries the request charge of every Cosmos call it
 * made, a 500 and the after-apply step's refusal included. A Cosmos failure up
 * to step 6 is a 500 with the command's fixed message, and the log line names
 * only the operation and the command's fixed failure class.
 *
 * Start-cook is never run through here (ADR-0012).
 */

/** The repository surface the sequence itself reads. */
type CookReader = Pick<CooksRepository, 'getCook'>;

/** The repository surface an Active Cook command uses. */
type ActiveCookCommandRepository = Pick<CooksRepository, 'getCook' | 'updateActiveCook'>;

/** The seams the sequence resolves a request through; tests pass fakes. */
export interface OwnerCookChecks<Repository extends CookReader> {
  resolvePrincipal: (request: HeaderReader) => PrincipalResult;
  getRepository: () => Repository;
  getDeviceOwnership: (userId: string, deviceId: string) => Promise<DeviceOwnership>;
}

/** The seams of an Active Cook command. */
export interface OwnerCookCommandDeps extends OwnerCookChecks<ActiveCookCommandRepository> {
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

/** A status and body the command answers instead of 200. */
interface CommandRefusal {
  readonly status: number;
  readonly body: unknown;
}

/** What the sequence knows when it reaches step 6. */
interface CommandTarget<Input, Repository> {
  readonly userId: string;
  readonly cookId: string;
  readonly correlationId: string;
  readonly input: Input;
  readonly repository: Repository;
  readonly context: InvocationContext;
}

/** What a command's write did. `outcome` names it in the log line. */
export type CommandApplied = {
  readonly outcome: string;
  readonly requestCharge: number;
} & (
  | { readonly refusal: CommandRefusal }
  | {
      readonly cook: Cook;
      /** Set on the SignalR output; absent sets nothing. */
      readonly messages?: SignalROutputMessage[];
      /** Runs after the messages are set: its charge is added, and its
       *  refusal answers instead of 200. It never throws. */
      readonly afterApply?: () => Promise<{
        readonly requestCharge: number;
        readonly refusal?: CommandRefusal;
      }>;
    }
);

/** One Owner command on a Cook, as the sequence runs it. */
export interface OwnerCookAction<Input, Repository extends CookReader> {
  /** Names the command in its log lines. */
  readonly operation: string;
  /** Its path parameters other than `cookId`, and its body. Reads no Cosmos. */
  readonly validate: (request: HttpRequest) => Promise<CommandInput<Input>> | CommandInput<Input>;
  /** The 409's message, for a command that needs a running Cook; `null` for
   *  one that runs on a Cook in any state (stop). Required, so no command
   *  drops the check by leaving it out. */
  readonly notActiveMessage: string | null;
  /** Step 6: the write. A throw is the 500. */
  readonly apply: (target: CommandTarget<Input, Repository>) => Promise<CommandApplied>;
  /** The 500's message. */
  readonly failedMessage: string;
  /** The fixed class the 500's log line names. */
  readonly failureClass: string;
}

/** One Active Cook command: what it reads from the request and the event it
 *  applies. */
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

/** The 409 COOK_NOT_ACTIVE refusal with `message`. */
function notActiveRefusal(message: string, context: InvocationContext): CommandRefusal {
  return { status: 409, body: cookNotActiveBody(message, context) };
}

/** The 404 NOT_FOUND refusal with `message`. */
export function notFoundRefusal(message: string, context: InvocationContext): CommandRefusal {
  return { status: 404, body: errorBody('NOT_FOUND', message, context) };
}

/** Runs `action` on the Cook `request` names, for the signed-in Owner. */
export async function runOwnerCookAction<Input, Repository extends CookReader>(
  action: OwnerCookAction<Input, Repository>,
  request: HttpRequest,
  context: InvocationContext,
  deps: OwnerCookChecks<Repository>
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
  const input = await action.validate(request);
  if (!input.ok) {
    return validationError(input.message, correlationId, context);
  }

  const refuse = (refusal: CommandRefusal, spent: number) =>
    jsonResponse(refusal.status, refusal.body, correlationId, spent);

  let spent = 0;
  let applied: CommandApplied;
  try {
    const repository = deps.getRepository();
    const existing = await repository.getCook(userId, cookId);
    spent += existing.requestCharge;
    if (!existing.cook) {
      return refuse(notFoundRefusal('Cook not found', context), spent);
    }
    if (action.notActiveMessage !== null && existing.cook.status !== 'active') {
      return refuse(notActiveRefusal(action.notActiveMessage, context), spent);
    }

    const ownership = await deps.getDeviceOwnership(userId, existing.cook.deviceId);
    spent += ownership.requestCharge;
    if (ownership.status !== 'owned') {
      return jsonResponse(403, deviceNotOwnedBody(context.invocationId), correlationId, spent);
    }

    applied = await action.apply({
      userId,
      cookId,
      correlationId,
      input: input.value,
      repository,
      context,
    });
    spent += applied.requestCharge;
    context.log(`${action.operation} outcome=${applied.outcome} requestCharge=${spent}`);
  } catch (error) {
    context.error(`${action.operation} failed: ${action.failureClass}`);
    return jsonResponse(
      500,
      errorBody('INTERNAL_SERVER_ERROR', action.failedMessage, context),
      correlationId,
      chargeAfterError(spent, error)
    );
  }

  if ('refusal' in applied) {
    return refuse(applied.refusal, spent);
  }
  if (applied.messages) {
    context.extraOutputs.set(signalROutput, applied.messages);
  }
  if (applied.afterApply) {
    const after = await applied.afterApply();
    spent += after.requestCharge;
    if (after.refusal) {
      return refuse(after.refusal, spent);
    }
  }
  return jsonResponse(200, applied.cook, correlationId, spent);
}

/** Runs `command` on the Cook `request` names, for the signed-in Owner. */
export function runOwnerCookCommand<Input>(
  command: OwnerCookCommand<Input>,
  request: HttpRequest,
  context: InvocationContext,
  deps: OwnerCookCommandDeps
): Promise<HttpResponseInit> {
  return runOwnerCookAction(activeCookAction(command, deps.now), request, context, deps);
}

/** An Active Cook command as the sequence's step 6: the event through the
 *  Active Cook write, and each outcome's answer. */
function activeCookAction<Input>(
  command: OwnerCookCommand<Input>,
  now: () => Date
): OwnerCookAction<Input, ActiveCookCommandRepository> {
  return {
    operation: command.operation,
    validate: command.validate,
    notActiveMessage: command.notActiveMessage,
    failedMessage: command.failedMessage,
    failureClass: 'cosmos_update_failed',
    apply: async ({ userId, cookId, correlationId, input, repository, context }) => {
      const result = await applyToActiveCook(
        { userId, cookId, correlationId },
        command.event(input, now().toISOString()),
        { repository }
      );
      const { outcome, requestCharge } = result;
      if (outcome === 'notActive') {
        return {
          outcome,
          requestCharge,
          refusal: notActiveRefusal(command.notActiveMessage, context),
        };
      }
      if (outcome === 'unknownTarget') {
        const answer = command.unknownTarget;
        return {
          outcome,
          requestCharge,
          refusal:
            answer === 'notActive'
              ? notActiveRefusal(command.notActiveMessage, context)
              : notFoundRefusal(answer.message, context),
        };
      }
      return { outcome, requestCharge, cook: result.cook, messages: result.messages };
    },
  };
}
