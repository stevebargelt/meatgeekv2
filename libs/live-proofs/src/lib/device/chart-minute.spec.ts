import { readFileSync } from 'fs';
import { resolve } from 'path';

import {
  assertChartShows,
  CHART_CLAIM_SKEW_MS,
  firstChartMinute,
  minuteStart,
  waitForFirstChartMinute,
} from './chart-minute';
import type { DriverClock } from './clock';

/**
 * #953: the first chart minute after a Claim, computed from the Claim's time
 * and never from now (#891), on a fake clock. Moved from the web proof's
 * helpers tests (#894), with the runs that found each case.
 */

function clockAt(start: number) {
  const sleeps: number[] = [];
  const c = {
    time: start,
    sleeps,
    now: () => c.time,
    sleep: (ms: number) => {
      c.sleeps.push(ms);
      c.time += ms;
      return Promise.resolve();
    },
    after: () => () => undefined,
  };
  return c satisfies DriverClock;
}

const at = (iso: string) => Date.parse(iso);

describe("the API's rule", () => {
  it('the chart starts at the first whole minute at or after the claim', () => {
    expect(firstChartMinute(at('2026-12-11T05:08:13.300Z'))).toBe(at('2026-12-11T05:09:00.000Z'));
    expect(firstChartMinute(at('2026-12-11T05:09:00.000Z'))).toBe(at('2026-12-11T05:09:00.000Z'));
  });

  it('is the rule clampWindowToClaim applies (apps/api/src/functions/cooks/get-cook-chart.ts)', () => {
    const api = readFileSync(
      resolve(__dirname, '../../../../../apps/api/src/functions/cooks/get-cook-chart.ts'),
      'utf8'
    );
    expect(api).toContain('function clampWindowToClaim(');
    expect(api).toContain(
      'const firstWholeMinuteMs = Math.ceil(claimedAtMs / MINUTE_MS) * MINUTE_MS;'
    );
    expect(api).toContain('const MINUTE_MS = 60_000;');
  });

  it('the minute a time is in, as the chart buckets it', () => {
    expect(minuteStart(at('2026-12-11T05:00:07.250Z'))).toBe(at('2026-12-11T05:00:00.000Z'));
    expect(minuteStart(at('2026-12-11T05:01:00.000Z'))).toBe(at('2026-12-11T05:01:00.000Z'));
  });
});

describe('waitForFirstChartMinute (#891, #894)', () => {
  it('works from the claim, not from now: a claim and a later drop in the same minute wait to the next minute', async () => {
    // Run 48717403241: claimDevice 201 at 05:08:13.30, the dip stamped from 05:08:28.9.
    const claimedAt = at('2026-12-11T05:08:13.300Z');
    const c = clockAt(at('2026-12-11T05:08:28.900Z'));
    const result = await waitForFirstChartMinute({ claimedAt, clock: c });
    expect(CHART_CLAIM_SKEW_MS).toBe(2_000);
    expect(c.sleeps).toEqual([31_100]);
    expect(result).toEqual({ waitedMs: 31_100, firstMinute: at('2026-12-11T05:09:00.000Z') });
  });

  it('works from the claim, not from now: a clock already in a later minute does not round on from it', async () => {
    // Rounding up from now (05:09:30) would wait to 05:10; the chart starts at 05:09.
    const claimedAt = at('2026-12-11T05:08:13.300Z');
    const c = clockAt(at('2026-12-11T05:09:30.000Z'));
    expect(await waitForFirstChartMinute({ claimedAt, clock: c })).toEqual({
      waitedMs: 0,
      firstMinute: at('2026-12-11T05:09:00.000Z'),
    });
    expect(c.sleeps).toEqual([]);
  });

  it('a drop already in the first chart minute does not wait (#1005)', async () => {
    // The clock is exactly on the first minute the chart shows for the claim.
    const claimedAt = at('2026-12-11T05:08:13.300Z');
    const c = clockAt(at('2026-12-11T05:09:00.000Z'));
    expect(await waitForFirstChartMinute({ claimedAt, clock: c })).toEqual({
      waitedMs: 0,
      firstMinute: at('2026-12-11T05:09:00.000Z'),
    });
    expect(c.sleeps).toEqual([]);
    expect(c.now()).toBe(at('2026-12-11T05:09:00.000Z'));
  });

  it("a claim early in a minute (run 48724193493): waits to the next minute, so step 6's Readings are in a minute the chart shows", async () => {
    const claimedAt = at('2026-12-11T06:01:26.000Z');
    const c = clockAt(at('2026-12-11T06:01:26.400Z'));
    expect(await waitForFirstChartMinute({ claimedAt, clock: c })).toMatchObject({
      waitedMs: 33_600,
    });
    expect(c.now()).toBe(at('2026-12-11T06:02:00.000Z'));
    expect(() => assertChartShows(claimedAt, c.now(), "step 6's Readings")).not.toThrow();
    expect(() =>
      assertChartShows(claimedAt, at('2026-12-11T06:01:27.000Z'), "step 6's Readings")
    ).toThrow(
      "step 6's Readings start at 2026-12-11T06:01:27.000Z, before 2026-12-11T06:02:00.000Z, " +
        'the first minute the stored chart shows for the claim: wait past the claim minute ' +
        'first (waitForFirstChartMinute, #894)'
    );
  });

  it('a claim in the last seconds of a minute waits through the next minute too, since the API may have stored it past the boundary', async () => {
    const claimedAt = at('2026-12-11T06:01:58.500Z');
    const c = clockAt(at('2026-12-11T06:01:58.900Z'));
    expect(await waitForFirstChartMinute({ claimedAt, clock: c })).toEqual({
      waitedMs: 61_100,
      firstMinute: at('2026-12-11T06:03:00.000Z'),
    });
    expect(c.now()).toBe(at('2026-12-11T06:03:00.000Z'));
    // A boundary-crossing moment the proof would think safe is not.
    expect(() =>
      assertChartShows(claimedAt, at('2026-12-11T06:02:30.000Z'), 'the dip Readings')
    ).toThrow(
      'the dip Readings start at 2026-12-11T06:02:30.000Z, before 2026-12-11T06:03:00.000Z'
    );
  });

  it('a claim 2 s or more before the boundary waits only to that boundary', async () => {
    const claimedAt = at('2026-12-11T06:01:57.999Z');
    const c = clockAt(claimedAt);
    expect(await waitForFirstChartMinute({ claimedAt, clock: c })).toMatchObject({
      firstMinute: at('2026-12-11T06:02:00.000Z'),
      waitedMs: 2_001,
    });
  });

  it("a proof clock behind the API's: a claim just before a boundary waits for the minute after it", async () => {
    const claimedAt = at('2026-12-11T05:08:59.000Z');
    const c = clockAt(at('2026-12-11T05:09:00.000Z'));
    expect(await waitForFirstChartMinute({ claimedAt, clock: c })).toMatchObject({
      waitedMs: 60_000,
    });
    expect(c.now()).toBe(firstChartMinute(claimedAt + 1_500));
  });

  it('a claim on a minute boundary waits for the next minute, since the API may have stored it just after', async () => {
    const claimedAt = at('2026-12-11T05:09:00.000Z');
    const c = clockAt(at('2026-12-11T05:09:00.500Z'));
    expect(await waitForFirstChartMinute({ claimedAt, clock: c })).toMatchObject({
      waitedMs: 59_500,
    });
  });

  it('never waits longer than a minute and the skew allowance', async () => {
    const claimedAt = at('2026-12-11T05:07:58.001Z');
    const c = clockAt(claimedAt);
    const { waitedMs } = await waitForFirstChartMinute({ claimedAt, clock: c });
    expect(waitedMs).toBe(61_999);
    expect(waitedMs).toBeLessThanOrEqual(60_000 + CHART_CLAIM_SKEW_MS);
  });

  it('a timer that fires early is followed by a sleep for what is left', async () => {
    const claimedAt = at('2026-12-11T05:08:13.300Z');
    const c = clockAt(at('2026-12-11T05:08:28.900Z'));
    let first = true;
    c.sleep = (ms: number) => {
      c.sleeps.push(ms);
      c.time += first ? ms - 3 : ms;
      first = false;
      return Promise.resolve();
    };
    await waitForFirstChartMinute({ claimedAt, clock: c });
    expect(c.sleeps).toEqual([31_100, 3]);
    expect(c.now()).toBe(at('2026-12-11T05:09:00.000Z'));
  });

  it('refuses a claim time ahead of the clock it is waited on', async () => {
    const c = clockAt(at('2026-12-11T05:08:00.000Z'));
    await expect(
      waitForFirstChartMinute({ claimedAt: at('2026-12-11T05:08:30.000Z'), clock: c })
    ).rejects.toThrow("the claim's time is 30000 ms ahead of the clock it is waited on");
    expect(c.sleeps).toEqual([]);
  });
});
