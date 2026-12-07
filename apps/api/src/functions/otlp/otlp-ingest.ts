import { gunzipSync } from 'node:zlib';

import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';
import { ManagedIdentityCredential } from '@azure/identity';

import {
  principalFromRequest,
  unauthenticatedResponse,
  type HeaderReader,
  type PrincipalResult,
} from '../../shared/auth/principal';
import { correlationIdOf, errorBody } from '../devices/devices-http';
import { metricsCodec, tracesCodec } from './otlp-codec';
import { forwardOtlp, type FetchLike, type ForwardResult } from './otlp-forwarder';
import { scrubMetrics, scrubTraces, type ScrubReport } from './otlp-scrub';
import { FixedWindowRateLimiter, type RateDecision } from './rate-limiter';
import { tracedFetch } from '../../shared/telemetry/traced-fetch';

/**
 * #595 (#433 decision 9): POST /otlp/v1/traces and POST /otlp/v1/metrics, the
 * OTLP/HTTP export endpoints for signed-in clients (the iOS app). Each batch
 * is checked, scrubbed (otlp-scrub.ts) and forwarded to Azure Monitor with the
 * Function App's managed identity, so a phone never holds an ingestion
 * credential. There is no logs route: a client's logs are not accepted.
 *
 * In order, a request is refused with:
 *   401 UNAUTHENTICATED         no usable sign-in;
 *   429 RATE_LIMITED            over OTLP_RATE_LIMIT requests per User per minute (Retry-After);
 *   415 UNSUPPORTED_MEDIA_TYPE  not application/x-protobuf, or encoded other than gzip;
 *   413 PAYLOAD_TOO_LARGE       over OTLP_MAX_BODY_BYTES, sent or unzipped;
 *   400 VALIDATION_ERROR        not an OTLP export request, or Azure Monitor refused it;
 *   503 TELEMETRY_UNAVAILABLE   no ingestion URL configured, or Azure Monitor did not take it.
 * Success is 200 with an empty Export*ServiceResponse (no bytes), as OTLP/HTTP
 * specifies. OTLP exporters retry 429 and 503 and drop the rest.
 */

export type OtlpSignal = 'traces' | 'metrics';

/** Largest body accepted, before and after gzip. */
export const OTLP_MAX_BODY_BYTES = 512 * 1024;
/** Requests one User may make per minute (per instance; see rate-limiter.ts). */
export const OTLP_RATE_LIMIT = 30;
export const OTLP_RATE_WINDOW_MS = 60_000;

/**
 * The app settings the ingestion URLs arrive in (modules/functions).
 * @public Its spec loads this module with require(), which knip does not follow.
 */
export const OTLP_ENDPOINT_SETTINGS: Record<OtlpSignal, string> = {
  traces: 'MEATGEEK_OTLP_TRACES_ENDPOINT',
  metrics: 'MEATGEEK_OTLP_METRICS_ENDPOINT',
};

const PROTOBUF = 'application/x-protobuf';

export interface OtlpIngestDeps {
  resolvePrincipal(request: HeaderReader): PrincipalResult;
  takeRequest(userId: string): RateDecision;
  /** The ingestion URL for a signal; undefined where it is not configured. */
  endpointFor(signal: OtlpSignal): string | undefined;
  forward(endpoint: string, body: Uint8Array): Promise<ForwardResult>;
}

let defaultDeps: OtlpIngestDeps | undefined;

/** One per warm instance, so the rate limiter's windows and the credential's
 *  token cache live across invocations. */
export function defaultOtlpIngestDeps(): OtlpIngestDeps {
  if (!defaultDeps) {
    const limiter = new FixedWindowRateLimiter({
      limit: OTLP_RATE_LIMIT,
      windowMs: OTLP_RATE_WINDOW_MS,
      now: () => Date.now(),
      maxTrackedUsers: 10_000,
    });
    const credential = new ManagedIdentityCredential();
    const traced = tracedFetch((input, init) => fetch(input, init));
    const fetchLike: FetchLike = (url, init) => traced(url, init);
    defaultDeps = {
      resolvePrincipal: principalFromRequest,
      takeRequest: userId => limiter.take(userId),
      endpointFor: signal => process.env[OTLP_ENDPOINT_SETTINGS[signal]] || undefined,
      forward: (endpoint, body) => forwardOtlp(endpoint, body, { credential, fetch: fetchLike }),
    };
  }
  return defaultDeps;
}

type ReadBody = { ok: true; bytes: Uint8Array } | { ok: false; status: 400 | 413 | 415 };

/** Reads at most OTLP_MAX_BODY_BYTES, then unzips to at most as many. */
async function readBody(request: HttpRequest): Promise<ReadBody> {
  // Headers trims a value's surrounding whitespace itself.
  const encoding = (request.headers.get('content-encoding') ?? 'identity').toLowerCase();
  if (encoding !== 'identity' && encoding !== 'gzip') return { ok: false, status: 415 };

  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > OTLP_MAX_BODY_BYTES) {
    return { ok: false, status: 413 };
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // The Functions host streams the body as bytes.
      const chunk: Uint8Array = value;
      total += chunk.byteLength;
      if (total > OTLP_MAX_BODY_BYTES) {
        await reader.cancel();
        return { ok: false, status: 413 };
      }
      chunks.push(chunk);
    }
  }
  const sent = Buffer.concat(chunks);
  if (encoding === 'identity') return { ok: true, bytes: sent };

  try {
    return { ok: true, bytes: gunzipSync(sent, { maxOutputLength: OTLP_MAX_BODY_BYTES }) };
  } catch (error) {
    const tooLarge =
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ERR_BUFFER_TOO_LARGE';
    return { ok: false, status: tooLarge ? 413 : 400 };
  }
}

/** Decodes, scrubs and re-encodes one batch; undefined when it is not one. */
function scrubbed(
  signal: OtlpSignal,
  bytes: Uint8Array
): { body: Uint8Array; report: ScrubReport } | undefined {
  try {
    if (signal === 'traces') {
      const message = tracesCodec.decode(bytes);
      const report = scrubTraces(message);
      return { body: tracesCodec.encode(message).finish(), report };
    }
    const message = metricsCodec.decode(bytes);
    const report = scrubMetrics(message);
    return { body: metricsCodec.encode(message).finish(), report };
  } catch {
    // A decode error can quote the body; it is not logged.
    return undefined;
  }
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  correlationId: string,
  context: InvocationContext,
  extraHeaders: Record<string, string> = {}
): HttpResponseInit {
  return {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-ID': correlationId, ...extraHeaders },
    jsonBody: errorBody(code, message, context),
  };
}

const REFUSALS = {
  400: ['VALIDATION_ERROR', 'The body is not an OTLP export request.'],
  413: ['PAYLOAD_TOO_LARGE', `The body is over ${OTLP_MAX_BODY_BYTES} bytes, sent or unzipped.`],
  415: [
    'UNSUPPORTED_MEDIA_TYPE',
    'Send OTLP as application/x-protobuf, uncompressed or with Content-Encoding: gzip.',
  ],
} as const;

export async function otlpIngestHandler(
  signal: OtlpSignal,
  request: HttpRequest,
  context: InvocationContext,
  deps: OtlpIngestDeps = defaultOtlpIngestDeps()
): Promise<HttpResponseInit> {
  const correlationId = correlationIdOf(request, context);
  const principal = deps.resolvePrincipal(request);
  if (!principal.authenticated) {
    return unauthenticatedResponse(principal.reason, correlationId);
  }

  const decision = deps.takeRequest(principal.principal.userId);
  if (!decision.allowed) {
    context.warn(`otlp ${signal} refused: rate_limited`);
    return errorResponse(
      429,
      'RATE_LIMITED',
      'Too many telemetry exports; retry after the Retry-After seconds.',
      correlationId,
      context,
      { 'Retry-After': String(decision.retryAfterSeconds) }
    );
  }

  const contentType = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const read: ReadBody =
    contentType === PROTOBUF ? await readBody(request) : { ok: false, status: 415 };
  const batch = read.ok ? scrubbed(signal, read.bytes) : undefined;
  if (!batch) {
    const status = read.ok ? 400 : read.status;
    const [code, message] = REFUSALS[status];
    context.warn(`otlp ${signal} refused: ${code}`);
    return errorResponse(status, code, message, correlationId, context);
  }

  const endpoint = deps.endpointFor(signal);
  if (!endpoint) {
    context.error(`otlp ${signal} not forwarded: ${OTLP_ENDPOINT_SETTINGS[signal]} is not set`);
    return errorResponse(
      503,
      'TELEMETRY_UNAVAILABLE',
      'Telemetry ingestion is not configured here.',
      correlationId,
      context
    );
  }

  const result = await deps.forward(endpoint, batch.body);
  if (!result.ok) {
    if (result.kind === 'rejected') {
      context.warn(`otlp ${signal} refused by Azure Monitor: status ${result.status}`);
      return errorResponse(
        400,
        'VALIDATION_ERROR',
        'Azure Monitor refused this batch.',
        correlationId,
        context
      );
    }
    context.error(`otlp ${signal} not forwarded: ${result.reason}`);
    return errorResponse(
      503,
      'TELEMETRY_UNAVAILABLE',
      'Telemetry ingestion did not take the batch; retry later.',
      correlationId,
      context
    );
  }

  context.log(
    `otlp ${signal} forwarded: items=${batch.report.items} removedAttributes=${batch.report.removedAttributes}`
  );
  return {
    status: 200,
    headers: { 'Content-Type': PROTOBUF, 'X-Request-ID': correlationId },
  };
}

export const otlpTracesHandler = (request: HttpRequest, context: InvocationContext) =>
  otlpIngestHandler('traces', request, context);
export const otlpMetricsHandler = (request: HttpRequest, context: InvocationContext) =>
  otlpIngestHandler('metrics', request, context);
