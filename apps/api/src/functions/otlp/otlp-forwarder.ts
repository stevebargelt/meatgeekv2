import type { TokenCredential } from '@azure/identity';

/**
 * #595: posts a scrubbed OTLP/HTTP protobuf batch to Azure Monitor's ingestion
 * URL (a DCR stream) under the Function App's managed identity, which holds
 * Monitoring Metrics Publisher on the traces DCR (modules/native-otlp) and the
 * metrics DCR (modules/device-metrics).
 */

/** The audience Azure Monitor's OTLP ingestion accepts. */
export const MONITOR_INGESTION_SCOPE = 'https://monitor.azure.com/.default';

export type ForwardResult =
  | { ok: true }
  /** Azure Monitor refused the batch itself (400, 413): sending it again will not help. */
  | { ok: false; kind: 'rejected'; status: number }
  /** No token, no answer, or any other status: worth a retry later. */
  | { ok: false; kind: 'unavailable'; reason: string };

export type FetchLike = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: Uint8Array }
) => Promise<{ status: number; body?: { cancel(): Promise<void> } | null }>;

export interface ForwarderDeps {
  credential: TokenCredential;
  fetch: FetchLike;
}

export async function forwardOtlp(
  endpoint: string,
  body: Uint8Array,
  deps: ForwarderDeps
): Promise<ForwardResult> {
  let token: string;
  try {
    const accessToken = await deps.credential.getToken(MONITOR_INGESTION_SCOPE);
    if (!accessToken) return { ok: false, kind: 'unavailable', reason: 'token_missing' };
    token = accessToken.token;
  } catch {
    // The error can carry identity details; only a fixed code is reported.
    return { ok: false, kind: 'unavailable', reason: 'token_failed' };
  }

  let status: number;
  try {
    const response = await deps.fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/x-protobuf',
      },
      body,
    });
    status = response.status;
    // Only the status is read. Node's fetch holds the connection until the
    // body is read or cancelled, so a warm instance would otherwise pile them up.
    await response.body?.cancel().catch(() => undefined);
  } catch {
    return { ok: false, kind: 'unavailable', reason: 'ingestion_unreachable' };
  }

  if (status >= 200 && status < 300) return { ok: true };
  if (status === 400 || status === 413) return { ok: false, kind: 'rejected', status };
  return { ok: false, kind: 'unavailable', reason: `ingestion_status_${status}` };
}
