#!/usr/bin/env node
// #881 (replaces owner check 433.42): after the live iOS proof, checks that
// its sign-in reached dev's Azure Monitor workspace (the Device metrics
// workspace, `<prefix>-amw`) and that the PromQL the two iOS alert rules use
// (`ios-sign-in-success`, `ios-reading-to-screen` in
// apps/infrastructure/modules/monitoring/main.tf) reads it. The iOS Live
// Proof workflow runs it after the proof, logged in as the dev app-publish
// identity, which holds Monitoring Data Reader on the workspace.
//
//   PROMETHEUS_QUERY_ENDPOINT=https://<amw>.<region>.prometheus.monitor.azure.com \
//   PROMETHEUS_TOKEN="$(az account get-access-token --resource https://prometheus.monitor.azure.com --query accessToken -o tsv)" \
//   node apps/ios/scripts/sign-in-metrics.mjs --since <epoch seconds before the proof signed in>
//
// Each rule's expression, without its threshold and with its window set to
// the time since `--since` (so a sign-in before this run is not counted), is
// one query:
//   1. sign-in count: the rule's denominator, at least 1;
//   2. sign-in success: the rule's whole expression, a value (0–100);
//   3. reading to screen: the rule's 95th percentile, a value.
// The app exports every 30 s and the workspace ingests a minute or two later,
// so each query is asked again every POLL_S until it holds, for at most
// INGESTION_BOUND_S in all. Prints one `PASS`/`FAIL metrics. <query>` line
// each, naming the query, and exits 1 when one fails, 2 on a usage error.
// Node built-ins only. The token is never printed.
import { pathToFileURL } from 'node:url';

/// From the first query to the last look: the app's 30 s export, then the
/// workspace's ingestion (Azure Monitor's managed Prometheus: typically
/// under 2 minutes). The proof signs in minutes before it ends, so the
/// first look usually passes.
export const INGESTION_BOUND_S = 240;
/// How often a query that did not hold yet is asked again.
export const POLL_S = 20;
/// Added to the window, for the app's export of the sign-in (every 30 s)
/// and the clock between the runner and the workspace.
export const WINDOW_SLACK_S = 60;

/// The rules' expressions with the window as `${w}` and no threshold. A test
/// (test/sign-in-metrics.test.mjs) checks each against main.tf's rule.
export const QUERIES = [
  {
    name: 'sign-in count',
    rule: 'ios-sign-in-success',
    ruleWindow: '1h',
    promql: w => `sum(histogram_count(sum_over_time({"sign_in_success"}[${w}])))`,
    holds: value => value >= 1,
    expect: 'at least 1 (this run signed in)',
  },
  {
    name: 'sign-in success',
    rule: 'ios-sign-in-success',
    ruleWindow: '1h',
    promql: w =>
      `100 * sum(histogram_sum(sum_over_time({"sign_in_success"}[${w}]))) / sum(histogram_count(sum_over_time({"sign_in_success"}[${w}])))`,
    holds: value => value >= 0 && value <= 100,
    expect: 'a percentage',
  },
  {
    name: 'reading to screen',
    rule: 'ios-reading-to-screen',
    ruleWindow: '30m',
    promql: w =>
      `histogram_quantile(0.95, sum by (le) (sum_over_time({"reading_to_screen_ms"}[${w}])))`,
    holds: value => value >= 0,
    expect: 'a 95th percentile in ms (this run showed pushed Readings)',
  },
];

export class UsageError extends Error {}

export function parseArgs(argv, env) {
  const at = argv.indexOf('--since');
  const since = at >= 0 ? Number(argv[at + 1]) : NaN;
  if (!Number.isInteger(since) || since <= 0)
    throw new UsageError('--since <epoch seconds> is required');
  const endpoint = (env.PROMETHEUS_QUERY_ENDPOINT ?? '').replace(/\/+$/, '');
  if (!/^https:\/\//.test(endpoint))
    throw new UsageError('PROMETHEUS_QUERY_ENDPOINT must be an https URL');
  const token = env.PROMETHEUS_TOKEN ?? '';
  if (!token) throw new UsageError('PROMETHEUS_TOKEN is empty');
  return { since, endpoint, token };
}

/// The window from `since` to `now` (seconds), with the slack, as PromQL.
export function windowFor(since, now) {
  return `${Math.max(1, Math.ceil(now - since)) + WINDOW_SLACK_S}s`;
}

/// One instant query. Returns the first sample's value, or null when the
/// result is empty; throws naming the HTTP status or the API's error.
export async function instant({ endpoint, token, fetch }, promql, time) {
  const response = await fetch(`${endpoint}/api/v1/query`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ query: promql, time: String(time) }).toString(),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`);
  const body = JSON.parse(text);
  if (body.status !== 'success')
    throw new Error(`${body.errorType ?? 'error'}: ${body.error ?? text.slice(0, 300)}`);
  const sample = body.data?.result?.[0]?.value;
  return sample ? Number(sample[1]) : null;
}

/// Asks each query until it holds or the bound has passed. `now` (seconds)
/// and `sleep` (seconds) are the clock; the test passes a fake one. Returns
/// the PASS/FAIL lines and whether all held.
export async function check({ since, endpoint, token, fetch, now, sleep, log }) {
  const deadline = now() + INGESTION_BOUND_S;
  let ok = true;
  for (const query of QUERIES) {
    let last = 'no answer';
    let passed = false;
    for (;;) {
      const started = now();
      const promql = query.promql(windowFor(since, started));
      try {
        const value = await instant({ endpoint, token, fetch }, promql, started);
        last = value === null ? 'an empty result' : String(value);
        if (value !== null && Number.isFinite(value) && query.holds(value)) {
          log(`PASS metrics. ${query.name} (${query.rule}): ${promql} = ${value}`);
          passed = true;
          break;
        }
      } catch (error) {
        last = `an error (${error.message})`;
      }
      if (started >= deadline) break;
      await sleep(POLL_S);
    }
    if (!passed) {
      ok = false;
      log(
        `FAIL metrics. ${query.name} (${query.rule}): ${query.promql(windowFor(since, now()))} gave ${last} ` +
          `within ${INGESTION_BOUND_S} s, expected ${query.expect}`
      );
    }
  }
  return ok;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2), process.env);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`sign-in-metrics: ${error.message}`);
    process.exit(2);
  }
  const ok = await check({
    ...args,
    fetch: globalThis.fetch,
    now: () => Date.now() / 1000,
    sleep: seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000)),
    log: line => console.log(line),
  });
  process.exit(ok ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
