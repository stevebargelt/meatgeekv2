#!/usr/bin/env node
// #932: before the live iOS proof launches the app, waits until the dev API
// answers, so a cold start after a dev redeploy is spent here and not inside
// the app's first request (15 s, sent once more: RequestPolicy). Run by
// run-live-proof.sh with the API base URL the built app calls:
//
//   node apps/ios/scripts/api-warm.mjs https://<function app>.azurewebsites.net/api
//
// Asks GET <base>/health/cosmos with no token, each attempt waiting at most
// ATTEMPT_S and followed by a POLL_S pause, for at most LIMIT_S in all. Every route sits
// behind Easy Auth, so without a token the answer is its 401; Easy Auth runs
// on the Function App's instance, so a 401 (or a 2xx or 3xx) means the front
// end has an instance serving the app. It does not mean a function ran: the
// 401 never reaches the Functions host (App Insights logs no 401 request), so
// the Node worker's own start-up, 2.6 s in #932, is still the app's first
// request's. Any other answer is asked again: a 5xx (the front end's 502 or
// 503 while one starts), another 4xx (a stopped site's 403, a wrong host's
// 404: not the app answering), a dropped connection or no answer within
// ATTEMPT_S.
//
// Prints one line, which the workflow's filter and run summary keep:
//   PASS 0. api warm after <s> s (GET /health/cosmos answered <status>)
//   FAIL 0. the API did not answer within 3 min (GET /health/cosmos: <last>)
// and exits 0, or 1 when it never answered, 2 on a usage error, or 3 when it
// failed itself (an exit code means one thing: a crash is never "the API did
// not answer"). Node built-ins only.
import { pathToFileURL } from 'node:url';

/// The longest the proof waits for the API. The cold start in #932 held
/// requests for over 30 s; 3 min is the issue's bound.
export const LIMIT_S = 180;
/// One attempt's longest wait for an answer: past the 30 s the front end held
/// a request in #932, so one attempt can ride out a whole cold start.
export const ATTEMPT_S = 60;
/// The pause after an attempt that did not answer.
export const POLL_S = 5;
export const ROUTE = '/health/cosmos';

/// Whether a status shows the app's instance answering: Easy Auth's 401, or a
/// 2xx or 3xx. A 403 or 404 comes from the front end, not the app.
export function isWarm(status) {
  return status === 401 || (status >= 200 && status < 400);
}

export class UsageError extends Error {}

export function parseArgs(argv) {
  const base = (argv[0] ?? '').replace(/\/+$/, '');
  if (!/^https?:\/\/[^/]+/.test(base))
    throw new UsageError(`the API base URL must be an http(s) URL, got "${argv[0] ?? ''}"`);
  return { base };
}

/// Asks until the API answers or LIMIT_S has passed. `now` (seconds),
/// `sleep` (seconds) and `signal` (seconds → AbortSignal) are the clock; the
/// test passes a fake one. Returns whether it answered, after logging the
/// PASS or FAIL line.
export async function warm({ base, fetch, now, sleep, signal, log }) {
  const started = now();
  const deadline = started + LIMIT_S;
  let last = 'no attempt';
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    try {
      const response = await fetch(`${base}${ROUTE}`, {
        method: 'GET',
        signal: signal(Math.min(ATTEMPT_S, remaining)),
      });
      if (isWarm(response.status)) {
        log(
          `PASS 0. api warm after ${Math.round(now() - started)} s (GET ${ROUTE} answered ${response.status})`
        );
        return true;
      }
      last = `answered ${response.status}`;
    } catch (error) {
      last = error?.name === 'TimeoutError' ? 'no answer' : `${error?.message ?? error}`;
    }
    const left = deadline - now();
    if (left > 0) await sleep(Math.min(POLL_S, left));
  }
  log(`FAIL 0. the API did not answer within ${LIMIT_S / 60} min (GET ${ROUTE}: ${last})`);
  return false;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`api-warm: ${error.message}`);
    process.exit(2);
  }
  const ok = await warm({
    ...args,
    fetch: globalThis.fetch,
    now: () => Date.now() / 1000,
    sleep: seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000)),
    signal: seconds => AbortSignal.timeout(seconds * 1000),
    log: line => console.log(line),
  });
  process.exit(ok ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    await main();
  } catch (error) {
    // Not Node's default exit 1, which means the API never answered.
    console.error(`api-warm: failed: ${error?.stack ?? error}`);
    process.exit(3);
  }
}
