/**
 * #919: how long the web app waits for the API, and which requests it sends
 * twice. Now and then a request routed to a dev Functions instance that is
 * stopping gets no answer at all, and the browser would wait out its own
 * timeout. So each attempt has a time limit, and a request that is safe to
 * repeat is sent once more when the first attempt got no answer.
 *
 * Safe to repeat: GET, HEAD, OPTIONS, PUT and DELETE, and the POSTs the API
 * makes idempotent: `POST /devices/claim` (a second claim with the same code by
 * the same user answers 200 with the stored device). A POST that creates
 * something (start a Cook, negotiate) is sent once.
 *
 * Only the time limit running out is retried. An HTTP error status is an
 * answer, and a fetch that fails fast (offline, a refused connection) or that
 * the caller aborted is thrown as it came: the screens decide what to do with
 * those (#872's catch-up reads do not retry a network failure).
 *
 * #1043: the resend must not ride the first attempt's connection. Aborting an
 * attempt resets only its HTTP/2 stream, and the browser would send the resend
 * on the same pooled connection, to the same stopping instance, which does not
 * answer it either. `fetch` has no option that asks for a new connection, but
 * Chromium and Firefox keep requests with credentials and requests without in
 * separate connection pools (Chromium keys its pools on privacy mode, Firefox
 * on its anonymous flag). The first attempt goes without credentials (the
 * default `same-origin`, to the API's other origin), so the resend is sent with
 * `credentials: 'include'`. The API authenticates by bearer token and sets no
 * cookie, so the resend carries nothing more; its CORS answers
 * `Access-Control-Allow-Credentials: true` for its listed origins
 * (`supportCredentials` in apps/infrastructure/modules/functions/main.tf).
 * Safari's pooling is not documented: there the resend may still share the
 * connection, as it did before.
 */

/** Each attempt's time limit. */
export const REQUEST_TIME_LIMIT_MS = 20_000;

/** How many more times a request that is safe to repeat is sent. */
export const RETRIES_WHEN_SAFE = 1;

/** What the resend changes so the browser sends it on a new connection (#1043). */
const RESEND_CREDENTIALS: RequestCredentials = 'include';

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);

/** Paths, after the base URL's `/api`, whose POST the API makes idempotent. */
const IDEMPOTENT_POST_PATHS: readonly string[] = ['/devices/claim'];

/** The error a request that never got an answer fails with. */
export class NoAnswerError extends Error {
  constructor() {
    super(
      `The MeatGeek API did not answer within ${REQUEST_TIME_LIMIT_MS / 1000} seconds. Try again.`
    );
    this.name = 'NoAnswerError';
  }
}

export function isSafeToRepeat(request: Request): boolean {
  const method = request.method.toUpperCase();
  if (SAFE_METHODS.has(method)) {
    return true;
  }
  if (method !== 'POST') {
    return false;
  }
  const path = new URL(request.url).pathname;
  // Stryker disable next-line MethodExpression: equivalent while the list has one path; `every` and `some` agree on it.
  return IDEMPOTENT_POST_PATHS.some(p => path.endsWith(p));
}

export interface BoundedFetchOptions {
  /** Defaults to the global fetch, looked up on each call. */
  fetch?: (input: Request, init?: RequestInit) => Promise<Response>;
  /** Called before a retry is sent. Defaults to a console warning. */
  onRetry?: (request: Request) => void;
}

function warnRetry(request: Request): void {
  console.warn(
    `MeatGeek API: ${request.method} ${new URL(request.url).pathname} got no answer; ` +
      'sending it once more'
  );
}

/**
 * A fetch for openapi-fetch's `fetch` option that applies the policy above.
 */
export function boundedFetch(
  options: BoundedFetchOptions = {}
): (request: Request) => Promise<Response> {
  const onRetry = options.onRetry ?? warnRetry;
  return async request => {
    const send = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const attempts = 1 + (isSafeToRepeat(request) ? RETRIES_WHEN_SAFE : 0);
    for (let attempt = 1; ; attempt++) {
      const outcome = await attemptOnce(send, request, attempt > 1);
      if (outcome.kind === 'answer') {
        return outcome.response;
      }
      if (outcome.kind === 'failed') {
        throw outcome.error;
      }
      if (attempt >= attempts) {
        throw new NoAnswerError();
      }
      onRetry(request);
    }
  };
}

type Outcome =
  | { readonly kind: 'answer'; readonly response: Response }
  | { readonly kind: 'timedOut' }
  | { readonly kind: 'failed'; readonly error: unknown };

async function attemptOnce(
  send: (input: Request, init?: RequestInit) => Promise<Response>,
  request: Request,
  isResend: boolean
): Promise<Outcome> {
  const controller = new AbortController();
  // The race settles on the abort even if the fetch ignores its signal. It
  // listens before anything can abort, so a caller's signal that is already
  // aborted settles it too, with the caller's own reason.
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason));
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIME_LIMIT_MS);
  const callerSignal = request.signal;
  const onCallerAbort = () => controller.abort(callerSignal.reason);
  callerSignal.addEventListener('abort', onCallerAbort);
  try {
    if (callerSignal.aborted) {
      onCallerAbort();
    }
    // Each attempt sends its own copy, so a body can be sent twice.
    const init: RequestInit = isResend
      ? { signal: controller.signal, credentials: RESEND_CREDENTIALS }
      : { signal: controller.signal };
    const response = await Promise.race([send(request.clone(), init), aborted]);
    return { kind: 'answer', response };
  } catch (error) {
    return timedOut ? { kind: 'timedOut' } : { kind: 'failed', error };
  } finally {
    clearTimeout(timer);
    // Stryker disable next-line StringLiteral,CallExpression: equivalent. A listener left on the caller's signal only aborts this finished attempt's controller, which nothing reads any more.
    callerSignal.removeEventListener('abort', onCallerAbort);
  }
}
