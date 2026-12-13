// #881: sign-in-metrics.mjs, which checks after the live iOS proof that its
// sign-in reached the metrics workspace. Its queries are the two iOS rules'
// expressions in main.tf, and its waits run on a fake clock.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  check,
  INGESTION_BOUND_S,
  parseArgs,
  POLL_S,
  QUERIES,
  UsageError,
  windowFor,
  WINDOW_SLACK_S,
} from '../sign-in-metrics.mjs';

const MAIN_TF = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../infrastructure/modules/monitoring/main.tf'
);

/** Each rule's `expression`, unquoted, by alert name. */
function ruleExpressions() {
  const tf = readFileSync(MAIN_TF, 'utf8');
  const rules = {};
  for (const match of tf.matchAll(
    /alert\s*=\s*"([^"]+)"\s*\n\s*enabled\s*=\s*\w+\s*\n\s*expression\s*=\s*"((?:[^"\\]|\\.)*)"/g
  )) {
    rules[match[1]] = match[2].replace(/\\"/g, '"');
  }
  return rules;
}

describe("sign-in-metrics.mjs: the queries are the iOS rules' PromQL", () => {
  const rules = ruleExpressions();

  it('finds both iOS rules in main.tf', () => {
    assert.ok(rules['ios-sign-in-success'], Object.keys(rules).join(', '));
    assert.ok(rules['ios-reading-to-screen'], Object.keys(rules).join(', '));
  });

  for (const query of QUERIES) {
    it(`${query.name}: the ${query.rule} rule's expression at its own window, without the threshold`, () => {
      const rule = rules[query.rule];
      const atRuleWindow = query.promql(query.ruleWindow);
      const withoutThreshold = rule.replace(/\s*[<>]=?\s*[\d.]+$/, '');
      // The count is the success rate's denominator; the others are the whole expression.
      assert.ok(
        withoutThreshold === atRuleWindow || withoutThreshold.endsWith(` / ${atRuleWindow}`),
        `${atRuleWindow}\nis not ${rule}`
      );
    });
  }
});

describe('sign-in-metrics.mjs: arguments', () => {
  const env = { PROMETHEUS_QUERY_ENDPOINT: 'https://amw.example/', PROMETHEUS_TOKEN: 't' };

  it('reads --since, the endpoint without its trailing slash, and the token', () => {
    assert.deepEqual(parseArgs(['--since', '1765434590'], env), {
      since: 1765434590,
      endpoint: 'https://amw.example',
      token: 't',
    });
  });

  it('refuses a missing --since, a non-https endpoint or no token', () => {
    assert.throws(() => parseArgs([], env), UsageError);
    assert.throws(() => parseArgs(['--since', 'x'], env), UsageError);
    assert.throws(
      () => parseArgs(['--since', '1'], { ...env, PROMETHEUS_QUERY_ENDPOINT: 'http://a' }),
      UsageError
    );
    assert.throws(() => parseArgs(['--since', '1'], { ...env, PROMETHEUS_TOKEN: '' }), UsageError);
  });

  it('the window is the time since --since, rounded up, plus the slack', () => {
    assert.equal(windowFor(1000, 1300.2), `${301 + WINDOW_SLACK_S}s`);
  });
});

/** A fake clock and a fake workspace answering from `answers(promql, call)`. */
function harness(answers) {
  let clock = 1_765_434_590;
  const calls = [];
  const lines = [];
  return {
    calls,
    lines,
    run: () =>
      check({
        since: clock - 600,
        endpoint: 'https://amw.example',
        token: 'secret-token',
        now: () => clock,
        sleep: async seconds => {
          clock += seconds;
        },
        log: line => lines.push(line),
        fetch: async (url, init) => {
          const promql = new URLSearchParams(init.body).get('query');
          calls.push({ url, promql, auth: init.headers.authorization });
          const answer = answers(promql, calls.length);
          if (typeof answer === 'number') {
            return { ok: false, status: answer, text: async () => 'denied' };
          }
          const result = answer === null ? [] : [{ metric: {}, value: [clock, String(answer)] }];
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ status: 'success', data: { result } }),
          };
        },
      }),
  };
}

describe('sign-in-metrics.mjs: the check', () => {
  it('passes when every query holds at once, one look each, naming each query', async () => {
    const h = harness(promql =>
      promql.startsWith('histogram_quantile') ? '850' : promql.startsWith('100') ? '100' : '1'
    );
    assert.equal(await h.run(), true);
    assert.equal(h.calls.length, 3);
    assert.equal(h.calls[0].url, 'https://amw.example/api/v1/query');
    assert.equal(h.calls[0].auth, 'Bearer secret-token');
    assert.match(h.calls[0].promql, new RegExp(`\\[${600 + WINDOW_SLACK_S}s\\]`));
    assert.deepEqual(
      h.lines.map(l => l.split(':')[0]),
      [
        'PASS metrics. sign-in count (ios-sign-in-success)',
        'PASS metrics. sign-in success (ios-sign-in-success)',
        'PASS metrics. reading to screen (ios-reading-to-screen)',
      ]
    );
    assert.ok(!h.lines.join('\n').includes('secret-token'));
  });

  it('waits for ingestion: an empty result is asked again until the sign-in is counted', async () => {
    const h = harness((promql, call) =>
      call <= 3 ? null : promql.startsWith('histogram_quantile') ? '850' : '1'
    );
    assert.equal(await h.run(), true);
    assert.equal(h.calls.length, 6);
    assert.match(h.calls[3].promql, new RegExp(`\\[${600 + 3 * POLL_S + WINDOW_SLACK_S}s\\]`));
  });

  it('fails naming the query and what it gave once the bound has passed', async () => {
    const h = harness(promql => (promql.startsWith('sum(histogram_count') ? null : '1'));
    assert.equal(await h.run(), false);
    const fail = h.lines.find(l => l.startsWith('FAIL '));
    assert.match(
      fail,
      /^FAIL metrics\. sign-in count \(ios-sign-in-success\): sum\(histogram_count\(sum_over_time\(\{"sign_in_success"\}\[\d+s\]\)\)\) gave an empty result within 240 s, expected at least 1/
    );
    // Bounded: one look per poll until a look at or after the deadline.
    assert.equal(
      h.calls.filter(c => c.promql.startsWith('sum(histogram_count')).length,
      INGESTION_BOUND_S / POLL_S + 1
    );
  });

  it('a refused query fails with its HTTP status, not a crash', async () => {
    const h = harness(() => 403);
    assert.equal(await h.run(), false);
    assert.equal(h.lines.filter(l => l.startsWith('FAIL ')).length, 3);
    assert.match(h.lines[0], /gave an error \(HTTP 403: denied\)/);
  });
});
