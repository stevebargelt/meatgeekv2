import type { Cook } from '@meatgeekv2/api-interfaces';

import type { CooksRepository, StoredCookDocument } from '../../../shared/cosmos/cooks-repository';
import { buildCookEnvelope, COOK_CHANGED, type SignalROutputMessage } from '../../signalr/envelope';
import { changeOn, namesUnknownTarget, ownerSeesChange, type ActiveCookEvent } from './active-cook';

/**
 * #760 — the Active Cook write: the one way an event reaches a running Cook's
 * stored document, and the one place that decides whether its Owner is told.
 *
 * It runs the Active Cook module's change ({@link changeOn}) through
 * `CooksRepository.updateActiveCook` (storage and the ETag retry), compares the
 * Cook the change ran on with the Cook stored after it, and answers the
 * `cook_changed` message to send when the Owner sees a change
 * ({@link ownerSeesChange}). An acknowledge naming a Milestone or Alarm the
 * Cook does not have writes nothing and answers `unknownTarget`.
 *
 * Callers set `messages` on their SignalR output; the bookkeeping writers
 * (what was notified, the Lock-screen Activity) never get one.
 */

/** Whose Cook, and the correlation id `cook_changed` carries. */
export interface ActiveCookTarget {
  readonly userId: string;
  readonly cookId: string;
  readonly correlationId: string;
}

export type ActiveCookWrite =
  | { readonly outcome: 'notActive'; readonly requestCharge: number }
  | { readonly outcome: 'unknownTarget'; readonly requestCharge: number }
  | {
      readonly outcome: 'updated' | 'unchanged';
      readonly cook: Cook;
      readonly stored: StoredCookDocument;
      readonly requestCharge: number;
      /** `[cook_changed]` when the Owner sees a change, else none. */
      readonly messages: SignalROutputMessage<Cook>[];
    };

/**
 * The `cook_changed` message for `cook`, addressed to `userId`, its Owner. Its
 * payload is the Cook as stored after the change, as GET /cooks/{cookId}
 * returns it.
 */
export function cookChangedMessage(
  userId: string,
  cook: Cook,
  correlationId: string
): SignalROutputMessage<Cook> {
  return {
    target: COOK_CHANGED,
    userId,
    arguments: [buildCookEnvelope(COOK_CHANGED, cook, correlationId)],
  };
}

/** Applies `event` to the running Cook `target` names. */
export async function applyToActiveCook(
  target: ActiveCookTarget,
  event: ActiveCookEvent,
  deps: { readonly repository: Pick<CooksRepository, 'updateActiveCook'> }
): Promise<ActiveCookWrite> {
  const change = changeOn(event);
  // The version the write was made from, and whether the event named a target
  // it lacks: the last version the change ran on (a retry runs it again on the
  // newer version). Unset only when the Cook was not running.
  let ran: { readonly before: StoredCookDocument; readonly unknown: boolean } | undefined;
  const result = await deps.repository.updateActiveCook(target.userId, target.cookId, cook => {
    ran = { before: cook, unknown: namesUnknownTarget(cook, event) };
    return ran.unknown ? undefined : change(cook);
  });
  if (result.outcome === 'notActive' || ran === undefined) {
    return { outcome: 'notActive', requestCharge: result.requestCharge };
  }
  if (ran.unknown) return { outcome: 'unknownTarget', requestCharge: result.requestCharge };
  const seen = ownerSeesChange(ran.before, result.stored);
  return {
    ...result,
    messages: seen ? [cookChangedMessage(target.userId, result.cook, target.correlationId)] : [],
  };
}
