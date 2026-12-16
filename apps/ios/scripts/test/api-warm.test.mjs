// #932: api-warm.mjs, which waits for the dev API to answer before the live
// iOS proof launches the app. No live API: a fake fetch answers, and the
// waits run on a fake clock that each attempt and pause advances.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { ATTEMPT_S, isWarm, LIMIT_S, parseArgs, POLL_S, UsageError, warm } from '../api-warm.mjs';

const BASE = 'https://api.example.test/api';

class TimeoutError extends Error {
  name = 'TimeoutError';
}

/**
 * Runs warm() against `answers`, one per attempt: a status, or an object
 * `{ takes, status }` / `{ takes, error }` (seconds the attempt lasts). An
 * attempt past the list answers nothing for as long as its signal allows.
 */
async function run(answers) {
  let clock = 1_000;
  const calls = [];
  const lines = [];
  const ok = await warm({
    base: BASE,
    now: () => clock,
    sleep: async seconds => {
      clock += seconds;
    },
    signal: seconds => ({ seconds }),
    fetch: async (url, init) => {
      calls.push({ url, at: clock, waits: init.signal.seconds });
      const next = answers[calls.length - 1];
      const answer = typeof next === 'number' ? { takes: 0, status: next } : next;
      if (answer === undefined) {
        clock += init.signal.seconds;
        throw new TimeoutError('The operation was aborted due to timeout');
      }
      clock += answer.takes;
      if (answer.error) throw answer.error;
      return { status: answer.status };
    },
    log: line => lines.push(line),
  });
  return { ok, calls, lines, elapsed: clock - 1_000 };
}

describe('api-warm.mjs: waits for the API to answer', () => {
  it("passes on Easy Auth's 401 at once, asking GET <base>/health/cosmos", async () => {
    const { ok, calls, lines } = await run([401]);
    assert.equal(ok, true);
    assert.deepEqual(
      calls.map(c => c.url),
      [`${BASE}/health/cosmos`]
    );
    assert.deepEqual(lines, ['PASS 0. api warm after 0 s (GET /health/cosmos answered 401)']);
  });

  it('asks again after a 503, a dropped connection and no answer, and says how long it took', async () => {
    const { ok, calls, lines } = await run([
      { takes: 1, status: 503 },
      { takes: 2, error: new TypeError('fetch failed') },
      { takes: ATTEMPT_S, error: new TimeoutError('timed out') },
      { takes: 3, status: 200 },
    ]);
    assert.equal(ok, true);
    assert.equal(calls.length, 4);
    // 1 + 5 + 2 + 5 + 60 + 5 + 3
    assert.deepEqual(lines, [
      `PASS 0. api warm after ${1 + 2 + ATTEMPT_S + 3 + 3 * POLL_S} s (GET /health/cosmos answered 200)`,
    ]);
  });

  it("a stopped site's 403 or a wrong host's 404 is not the app answering: asks again", async () => {
    const { ok, calls, lines } = await run([403, 404, 401]);
    assert.equal(ok, true);
    assert.equal(calls.length, 3);
    assert.deepEqual(lines, [
      `PASS 0. api warm after ${2 * POLL_S} s (GET /health/cosmos answered 401)`,
    ]);
  });

  it('counts 401 and 2xx-3xx as warm, and nothing else', () => {
    assert.deepEqual(
      [199, 200, 302, 399, 400, 401, 403, 404, 499, 500, 503].filter(isWarm),
      [200, 302, 399, 401]
    );
  });

  it('a cold start held past one attempt: the attempt waits up to ATTEMPT_S, never past the limit', async () => {
    const { calls } = await run([]);
    assert.ok(calls.every(c => c.waits <= ATTEMPT_S && c.waits > 0));
    const last = calls[calls.length - 1];
    assert.ok(last.at - 1_000 + last.waits <= LIMIT_S, JSON.stringify(calls));
  });
});

describe('api-warm.mjs: gives up after 3 minutes (#932)', () => {
  it('never answers: FAIL 0 after exactly LIMIT_S, naming the last answer', async () => {
    const { ok, lines, elapsed } = await run([]);
    assert.equal(ok, false);
    assert.equal(LIMIT_S, 180);
    assert.equal(elapsed, LIMIT_S);
    assert.deepEqual(lines, [
      'FAIL 0. the API did not answer within 3 min (GET /health/cosmos: no answer)',
    ]);
  });

  it('only 5xx: FAIL 0 names the last status', async () => {
    const answers = Array.from({ length: 1_000 }, () => ({ takes: 1, status: 502 }));
    const { ok, lines, elapsed } = await run(answers);
    assert.equal(ok, false);
    assert.ok(elapsed <= LIMIT_S, String(elapsed));
    assert.deepEqual(lines, [
      'FAIL 0. the API did not answer within 3 min (GET /health/cosmos: answered 502)',
    ]);
  });

  it('only a 403: FAIL 0 names it, never PASS', async () => {
    const answers = Array.from({ length: 1_000 }, () => ({ takes: 1, status: 403 }));
    const { ok, lines } = await run(answers);
    assert.equal(ok, false);
    assert.deepEqual(lines, [
      'FAIL 0. the API did not answer within 3 min (GET /health/cosmos: answered 403)',
    ]);
  });
});

describe('api-warm.mjs: its argument', () => {
  it('takes the base URL, without a trailing slash', () => {
    assert.deepEqual(parseArgs([`${BASE}/`]), { base: BASE });
  });

  it('refuses no URL or one that is not http(s)', () => {
    assert.throws(() => parseArgs([]), UsageError);
    assert.throws(() => parseArgs(['claimed']), UsageError);
  });
});

describe('api-warm.mjs: its exit codes', () => {
  const script = fileURLToPath(new URL('../api-warm.mjs', import.meta.url));

  it('a failure of its own exits 3, never 1 ("the API did not answer")', () => {
    // The clock throws before any request is made, so no API is asked.
    const breakClock = 'data:text/javascript,Date.now=()=>{throw new Error("clock broke")}';
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ['--import', breakClock, script, BASE],
      {
        encoding: 'utf8',
      }
    );
    assert.equal(status, 3, stderr);
    assert.match(stderr, /^api-warm: failed: Error: clock broke/m);
    assert.doesNotMatch(stdout, /FAIL 0\./);
  });

  it('a URL it refuses exits 2', () => {
    const { status, stderr } = spawnSync(process.execPath, [script, 'claimed'], {
      encoding: 'utf8',
    });
    assert.equal(status, 2, stderr);
    assert.match(stderr, /^api-warm: the API base URL must be an http\(s\) URL/m);
  });
});
