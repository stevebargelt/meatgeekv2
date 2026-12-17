import { InteractionRedirectError } from '../auth/token';
import type { Refusal } from './outcome';

/**
 * What the UI shows when a call fails. The API's error bodies are flat,
 * `{error, message, requestId}` (the 401 variant carries `reason` in place of
 * `message`). The id a User quotes is the request's trace id, which the API
 * returns as `X-Request-ID` (#433 decision 3) and App Insights finds the
 * request by; the body's `requestId` (the caller's `X-Request-ID`, else the invocation id) stands in only when
 * the header cannot be read.
 */
export interface ApiProblem {
  status?: number;
  code?: string;
  message: string;
  /** The trace id from the response's `X-Request-ID`. */
  traceId?: string;
  /** The body's `requestId`, kept only when there is no trace id. */
  requestId?: string;
  /** The call stopped because the page is leaving for sign-in: not a failure to show. */
  redirecting?: true;
  /** The API refused for a reason the UI acts on (./outcome classifies it). */
  refusal?: Refusal;
}

/** Builds an ApiProblem from an openapi-fetch `error` body and its response. */
export function problemFromResponse(body: unknown, response: Response): ApiProblem {
  const fields = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const code = stringField(fields, 'error');
  const reason = stringField(fields, 'reason');
  const message =
    stringField(fields, 'message') ??
    (response.status === 401
      ? `You are not authorized${reason ? ` (${reason})` : ''}. Try signing out and in again.`
      : `The request failed with HTTP ${response.status}.`);
  const traceId = response.headers.get('X-Request-ID') || undefined;
  return {
    status: response.status,
    code,
    message,
    ...(traceId ? { traceId } : { requestId: stringField(fields, 'requestId') }),
  };
}

/** Builds an ApiProblem from a thrown error (network failure, token failure). */
export function problemFromError(err: unknown): ApiProblem {
  if (err instanceof InteractionRedirectError) {
    return { message: err.message, redirecting: true };
  }
  return { message: err instanceof Error ? err.message : String(err) };
}

function stringField(fields: Record<string, unknown>, key: string): string | undefined {
  const value = fields[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}
