import { randomBytes } from 'node:crypto';
import { HttpResponse, type HttpResponseInit, type PostInvocationContext } from '@azure/functions';

/**
 * Every HTTP response's `X-Request-ID` is the trace id of the request's trace
 * (#433 decision 3): the id a User quotes and the one App Insights finds the
 * request by. The Functions host continues an inbound W3C `traceparent` (or
 * starts a new trace) and hands it to the worker as `traceContext.traceParent`,
 * so its trace id is the request's. The handlers still set their own
 * `X-Request-ID` (the caller's, else the invocation id) and use it in error
 * bodies and logs; this post-invocation hook overwrites only the header.
 * @public Its spec loads this module with require(), which knip does not follow.
 */
export const REQUEST_ID_HEADER = 'X-Request-ID';

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const INVALID_TRACE_ID = '0'.repeat(32);

/** The trace id of a W3C `traceparent`, or undefined when it is not a valid one. */
export function traceIdOf(traceParent: string | undefined): string | undefined {
  const match = traceParent === undefined ? null : TRACEPARENT.exec(traceParent.trim());
  if (!match || match[1] === 'ff' || match[2] === INVALID_TRACE_ID) return undefined;
  return match[2];
}

/** A new random W3C trace id (32 lowercase hex, not all zeros). The
 *  acceptance suite's traceparent proof (#686) sends ids made by it too. */
export function newTraceId(): string {
  for (;;) {
    const id = randomBytes(16).toString('hex');
    if (id !== INVALID_TRACE_ID) return id;
  }
}

const EXPOSE_HEADERS = 'Access-Control-Expose-Headers';

/**
 * The HTTP result with `X-Request-ID` set to `traceId`, and exposed to a
 * cross-origin caller (the web app), everything else kept. A browser hides
 * every response header that is not CORS-safelisted or listed in
 * `Access-Control-Expose-Headers`, and App Service CORS sets no such list.
 * @public Its spec loads this module with require(), which knip does not follow.
 */
export function withRequestId(result: unknown, traceId: string): unknown {
  if (result instanceof HttpResponse) {
    stamp(result.headers, traceId);
    return result;
  }
  const init = (typeof result === 'object' && result !== null ? result : {}) as HttpResponseInit;
  const headers = new HttpResponse({ headers: init.headers }).headers;
  stamp(headers, traceId);
  return { ...init, headers: Object.fromEntries(headers.entries()) };
}

function stamp(headers: Headers, traceId: string): void {
  headers.set(REQUEST_ID_HEADER, traceId);
  const exposed = headers
    .get(EXPOSE_HEADERS)
    ?.split(',')
    .some(name => name.trim().toLowerCase() === REQUEST_ID_HEADER.toLowerCase());
  if (exposed !== true) {
    headers.append(EXPOSE_HEADERS, REQUEST_ID_HEADER);
  }
}

/** Post-invocation hook: stamps the trace id on every HTTP trigger's response. */
export function stampTraceRequestId(hook: PostInvocationContext): void {
  const context = hook.invocationContext;
  if (context.options.trigger.type !== 'httpTrigger') return;
  const traceId = traceIdOf(context.traceContext?.traceParent) ?? newTraceId();
  hook.result = withRequestId(hook.result, traceId);
}
