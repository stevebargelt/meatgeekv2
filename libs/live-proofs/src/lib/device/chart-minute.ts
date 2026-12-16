import { type DriverClock, realDriverClock } from './clock';

/**
 * #953 (from the web proof's #891 and #894): the first chart minute after a
 * Claim.
 *
 * The rule is the API's: GET /cooks/{cookId}/chart bounds its window to the
 * Device's `claimedAt` by starting it at the first whole minute at or after
 * the Claim (HAR-136, `clampWindowToClaim` in
 * apps/api/src/functions/cooks/get-cook-chart.ts:
 * `Math.ceil(claimedAtMs / MINUTE_MS) * MINUTE_MS`). A Reading stamped before
 * that minute never reaches the chart. `chart-minute.spec.ts` reads that line
 * of the API and fails if the two drift apart.
 *
 * The minute is worked out from the Claim's own time, never from now (#891:
 * rounding up from the current time misses the case where the Claim and now
 * sit either side of a minute boundary).
 */

const MINUTE_MS = 60_000;

/**
 * #891: how far the proof's clock, which stamps the Readings and notes when
 * the Claim answered, may be behind the API's, which stores `claimedAt`. Both
 * are NTP-synced; 2 s is room for that.
 */
export const CHART_CLAIM_SKEW_MS = 2_000;

/** The start of the minute `ms` is in: the start of its 60 s chart bucket. */
export function minuteStart(ms: number): number {
  return Math.floor(ms / MINUTE_MS) * MINUTE_MS;
}

/** The API's rule: the first minute the stored chart shows for a Device
 *  claimed at `claimedAtMs` (the API's clock). */
export function firstChartMinute(claimedAtMs: number): number {
  return Math.ceil(claimedAtMs / MINUTE_MS) * MINUTE_MS;
}

/**
 * The first minute every Reading stamped on the proof's clock must start at,
 * for a Claim that answered at `claimedAt` on that clock: the API's rule
 * applied to the latest `claimedAt` the API may have stored
 * (`claimedAt` + {@link CHART_CLAIM_SKEW_MS}).
 */
function firstSafeChartMinute(claimedAt: number): number {
  return firstChartMinute(claimedAt + CHART_CLAIM_SKEW_MS);
}

/**
 * Wait, once, until `clock` reaches {@link firstSafeChartMinute} of
 * `claimedAt`. At most a minute and the skew allowance after the Claim; no
 * wait when the clock is already past it. It is a wait for a known time, not
 * a poll for a state: it sleeps to the minute, and again for what is left if
 * a timer fired early. (The bounded poll takes no look at its deadline, so it
 * cannot end exactly on a known time.)
 * Refuses a `claimedAt` ahead of the clock: it was read off another clock.
 */
export async function waitForFirstChartMinute(options: {
  readonly claimedAt: number;
  readonly clock?: DriverClock;
}): Promise<{ readonly waitedMs: number; readonly firstMinute: number }> {
  const clock = options.clock ?? realDriverClock;
  const started = clock.now();
  const ahead = options.claimedAt - started;
  if (ahead > 0) {
    throw new Error(`the claim's time is ${ahead} ms ahead of the clock it is waited on`);
  }
  const firstMinute = firstSafeChartMinute(options.claimedAt);
  // No wait when the clock is already at or past the first minute: the loop's
  // guard is the only check (#1005; an early return here was the same check).
  for (let left = firstMinute - started; left > 0; left = firstMinute - clock.now()) {
    await clock.sleep(left);
  }
  return { waitedMs: clock.now() - started, firstMinute };
}

/**
 * Fail, naming `what`, when Readings stamped from `fromMs` would fall before
 * {@link firstSafeChartMinute} of `claimedAt`. A proof that waited with
 * {@link waitForFirstChartMinute} always passes; the check says so plainly
 * if a later change breaks that.
 */
export function assertChartShows(claimedAt: number, fromMs: number, what: string): void {
  const first = firstSafeChartMinute(claimedAt);
  if (fromMs < first) {
    throw new Error(
      `${what} start at ${new Date(fromMs).toISOString()}, before ` +
        `${new Date(first).toISOString()}, the first minute the stored chart shows for the ` +
        'claim: wait past the claim minute first (waitForFirstChartMinute, #894)'
    );
  }
}
