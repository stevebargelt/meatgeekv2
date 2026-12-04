import type { Cook } from '@meatgeekv2/api-interfaces';

import { buildCookEnvelope, COOK_CHANGED, type SignalROutputMessage } from './envelope';

/**
 * #734: the `cook_changed` message for a running cook whose Milestone changed,
 * addressed to `userId`, the cook's owner. Its payload is the cook as stored
 * after the change, as GET /cooks/{cookId} returns it.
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
