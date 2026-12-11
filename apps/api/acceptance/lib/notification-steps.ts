import { createHash } from 'crypto';

import type { Cook, CookListResponse } from '@meatgeekv2/api-interfaces';

import type { AcceptanceApi, AcceptanceResponse } from './proof';
import { ProofFailure } from './proof';
import type { SentReading } from './telemetry';
import { expectSimDeviceExit0, parseSentReading } from './telemetry';

/**
 * Steps the proofs that wait for a Notification share (milestone-reached,
 * smoker-ready, notification-rules): list and stop the simulated device's
 * active cooks, list the Owner's registered phones by id, and send readings
 * tagged with a cook.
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

const show = (value: unknown) => (value === undefined ? 'absent' : JSON.stringify(value));

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Runs `simdevice --twin <args>` and returns its `count` readings; fails
 *  unless it applied cook `id` and printed the twin line and those readings. */
export async function sendTagged(
  api: AcceptanceApi,
  id: string,
  args: string[],
  count: number,
  timeoutMs: number
): Promise<SentReading[]> {
  const run = await api.runSimDevice(args, { timeoutMs });
  expectSimDeviceExit0(run);
  const [twin, ...readings] = run.messages;
  if (run.unparsedLines !== 0 || readings.length !== count) {
    throw new ProofFailure(
      `simdevice printed ${run.messages.length} JSON line(s) and ${run.unparsedLines} ` +
        `other line(s) on stdout, expected the twin line and ${count} reading lines`
    );
  }
  const applied =
    isObject(twin) && isObject(twin['reported']) ? twin['reported']['activeCookId'] : undefined;
  if (applied !== id) {
    throw new ProofFailure(
      `the device applied cook ${show(applied)}, not ${id}: its readings are not tagged ` +
        'with the cook'
    );
  }
  return readings.map(reading => parseSentReading(api, reading));
}
