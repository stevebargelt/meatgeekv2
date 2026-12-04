import { createHash } from 'crypto';

import type { Cook, CookListResponse } from '@meatgeekv2/api-interfaces';

import type { AcceptanceApi, AcceptanceResponse } from './proof';

/**
 * Steps the proofs that wait for a Notification share (milestone-reached,
 * smoker-ready): list and stop the simulated device's active cooks, and list
 * the Owner's registered phones by id.
 *
 * The Notification itself is proved through a made-up phone token: the API
 * sends it to Apple's sandbox, Apple answers `400 BadDeviceToken`, and only
 * that answer makes the API delete a token (#244). The token's going shows
 * the push was attempted end to end.
 */

/** Not a phone: 64 hex characters, the shape Apple expects, that no phone
 *  owns. Apple's sandbox answers it `400 BadDeviceToken` (as GET /health/apns
 *  relies on), which is what makes the API delete it. */
export const MADE_UP_PHONE_TOKEN = '0'.repeat(64);

/** The token's id as the API names it: its SHA-256 in hex. */
export const MADE_UP_PHONE_TOKEN_ID = createHash('sha256')
  .update(MADE_UP_PHONE_TOKEN)
  .digest('hex');

/** Poll pacing for waiting on the made-up token to go, on the injected clock. */
export const TOKEN_GONE_POLL: { readonly intervalMs: number; readonly capMs: number } = {
  intervalMs: 2_000,
  capMs: 60_000,
};

interface PushTokenList {
  items: Array<{ id: string; registeredAt: string }>;
}

/** GET /users/me/push-tokens: the ids of the Owner's phones. */
export async function phoneIds(
  api: AcceptanceApi
): Promise<{ ids: string[]; response: AcceptanceResponse<PushTokenList> }> {
  const response = await api.request<PushTokenList>({
    method: 'GET',
    path: '/users/me/push-tokens',
  });
  api.expectStatus(response, 200);
  api.check(response, Array.isArray(response.body?.items), 'body.items is not an array');
  return { ids: response.body.items.map(t => t.id), response };
}

/** GET /cooks?deviceId=<simulated device>&status=active. The first page is
 *  the whole answer: the device lock lets a device hold one active cook. */
export async function activeCooks(api: AcceptanceApi): Promise<Cook[]> {
  const query = new URLSearchParams({ deviceId: api.simulatedDeviceId, status: 'active' });
  const response = await api.request<CookListResponse>({
    method: 'GET',
    path: `/cooks?${query.toString()}`,
    route: '/cooks',
  });
  api.expectStatus(response, 200);
  api.check(response, Array.isArray(response.body?.cooks), 'body.cooks is not an array');
  return response.body.cooks;
}

/** POST /cooks/{cookId}/stop, expecting 200. */
export async function stopCook(api: AcceptanceApi, id: string): Promise<AcceptanceResponse<Cook>> {
  const response = await api.request<Cook>({
    method: 'POST',
    path: `/cooks/${encodeURIComponent(id)}/stop`,
    route: '/cooks/{cookId}/stop',
  });
  api.expectStatus(response, 200);
  return response;
}
