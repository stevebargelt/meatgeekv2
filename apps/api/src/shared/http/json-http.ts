import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';

import { CosmosConfigError } from '../cosmos/cosmos-adapter';
import { chargeAfterError, requestChargeHeaders } from '../cosmos/request-charge';

/**
 * #950 — the JSON response shapes every HTTP route shares: the correlation id,
 * the error body, the 400 before any Cosmos call and the sanitized 500. Moved
 * here from ../../functions/devices/devices-http.ts so the Cook routes stop
 * importing from the Devices routes; each group of routes adds its own refusals
 * (../../functions/devices/devices-http.ts's device 404 and 409,
 * ../../functions/cooks/cooks-http.ts's COOK_NOT_ACTIVE).
 *
 * Every response that reached Cosmos carries `x-meatgeek-request-charge`. A
 * failure becomes a 500 with fixed text; the log line carries a fixed code or a
 * numeric status, never Cosmos error text, a name from configuration, or claims.
 */

/** The request id echoed in `X-Request-ID`: the caller's, else the invocation id. */
export function correlationIdOf(request: HttpRequest, context: InvocationContext): string {
  return request.headers.get('X-Request-ID') ?? context.invocationId;
}

/** A JSON response. `requestCharge` is set when the request reached Cosmos. */
export function jsonResponse(
  status: number,
  body: unknown,
  correlationId: string,
  requestCharge?: number
): HttpResponseInit {
  return {
    status,
    headers: {
      'Content-Type': 'application/json',
      'X-Request-ID': correlationId,
      ...requestChargeHeaders(requestCharge),
    },
    jsonBody: body,
  };
}

export function errorBody(error: string, message: string, context: InvocationContext) {
  return { error, message, requestId: context.invocationId };
}

/** 400 before any Cosmos call: no request-charge header. */
export function validationError(
  message: string,
  correlationId: string,
  context: InvocationContext
): HttpResponseInit {
  return jsonResponse(400, errorBody('VALIDATION_ERROR', message, context), correlationId);
}

/** A code safe to log for a failure: the config failure code, or a numeric
 *  status. Never the error's text. */
function failureCode(error: unknown): string {
  if (error instanceof CosmosConfigError) {
    return error.code;
  }
  if (typeof error !== 'object' || error === null) {
    return 'cosmos_failure';
  }
  if ('statusCode' in error && typeof error.statusCode === 'number') {
    return `cosmos_status_${error.statusCode}`;
  }
  if ('code' in error && typeof error.code === 'number') {
    return `cosmos_status_${error.code}`;
  }
  return 'cosmos_failure';
}

/**
 * The sanitized 500. Carries `chargeAfterError(spent, error)`: the RU of
 * earlier Cosmos calls in the same request plus whatever the failed operation
 * reported, and no header when neither is known.
 */
export function serverError(
  operation: string,
  message: string,
  error: unknown,
  correlationId: string,
  context: InvocationContext,
  spent = 0
): HttpResponseInit {
  context.error(`${operation} failed: ${failureCode(error)}`);
  return jsonResponse(
    500,
    errorBody('INTERNAL_SERVER_ERROR', message, context),
    correlationId,
    chargeAfterError(spent, error)
  );
}

/** Reads a JSON body. A malformed body is `undefined` (the caller answers 400). */
export async function readJsonBody(request: HttpRequest): Promise<{ body: unknown } | undefined> {
  try {
    return { body: await request.json() };
  } catch {
    return undefined;
  }
}
