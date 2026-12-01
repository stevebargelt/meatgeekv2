import { makeTemperature } from '../test/fakes';
import { MAX_PUSHED_ROWS, buildChartSeries, type CookChart } from './chart-series';

const HOUR_MS = 3600 * 1000;
const T0 = Date.parse('2026-11-20T14:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

function makeChart(points: CookChart['points'], bucketSeconds: CookChart['bucketSeconds'] = 3600) {
  return {
    cookId: 'cook-1',
    deviceId: 'meatgeek3',
    startTime: iso(T0),
    bucketSeconds,
    points,
  } satisfies CookChart;
}

const TWO_HOURS = makeChart([
  {
    t: iso(T0),
    smoker: { min: 220, max: 240, avg: 230 },
    food1: { min: 40, max: 120, avg: 80 },
  },
  {
    t: iso(T0 + HOUR_MS),
    smoker: { min: 225, max: 235, avg: 229.5 },
    food1: { min: 120, max: 150, avg: 135 },
  },
]);

describe('buildChartSeries', () => {
  it('maps min, max and avg to lo, hi and avg for each Probe Line, at the bucket start', () => {
    const { rows, lines } = buildChartSeries(TWO_HOURS, [], 'fahrenheit');
    expect(rows).toEqual([
      { t: T0, smoker: { avg: 230, lo: 220, hi: 240 }, food1: { avg: 80, lo: 40, hi: 120 } },
      {
        t: T0 + HOUR_MS,
        smoker: { avg: 229.5, lo: 225, hi: 235 },
        food1: { avg: 135, lo: 120, hi: 150 },
      },
    ]);
    expect(lines).toEqual(['smoker', 'food1']);
  });

  it('omits a Probe Line absent from every point, and keeps one present in only some', () => {
    const chart = makeChart([
      { t: iso(T0), smoker: { min: 1, max: 3, avg: 2 } },
      {
        t: iso(T0 + HOUR_MS),
        smoker: { min: 1, max: 3, avg: 2 },
        food3: { min: 5, max: 5, avg: 5 },
      },
    ]);
    const { rows, lines } = buildChartSeries(chart, [], 'fahrenheit');
    expect(lines).toEqual(['smoker', 'food3']);
    expect(rows[0]).not.toHaveProperty('food3');
    for (const row of rows) {
      expect(row).not.toHaveProperty('food1');
      expect(row).not.toHaveProperty('food2');
      expect(row).not.toHaveProperty('food4');
    }
  });

  it('drops a pushed reading inside the last bucket and appends one after it', () => {
    const lastBucketEnd = T0 + 2 * HOUR_MS;
    const inside = makeTemperature({ timestamp: iso(lastBucketEnd - 1000), smokerTemp: 999 });
    const atEnd = makeTemperature({ timestamp: iso(lastBucketEnd), smokerTemp: 231 });
    const after = makeTemperature({
      timestamp: iso(lastBucketEnd + 30_000),
      smokerTemp: 232,
      food1Temp: undefined,
      food2Temp: 70,
    });

    const { rows, lines } = buildChartSeries(TWO_HOURS, [after, inside, atEnd], 'fahrenheit');

    expect(rows).toHaveLength(4);
    expect(rows[2]).toEqual({
      t: lastBucketEnd,
      smoker: { avg: 231, lo: 231, hi: 231 },
      food1: { avg: 150, lo: 150, hi: 150 },
    });
    expect(rows[3]).toEqual({
      t: lastBucketEnd + 30_000,
      smoker: { avg: 232, lo: 232, hi: 232 },
      food2: { avg: 70, lo: 70, hi: 70 },
    });
    expect(rows.some(row => row.smoker?.avg === 999)).toBe(false);
    expect(lines).toEqual(['smoker', 'food1', 'food2']);
  });

  it('appends every pushed reading when the chart has no points', () => {
    const pushed = [makeTemperature({ timestamp: iso(T0), smokerTemp: 200, food1Temp: undefined })];
    const { rows, lines } = buildChartSeries(makeChart([]), pushed, 'fahrenheit');
    expect(rows).toEqual([{ t: T0, smoker: { avg: 200, lo: 200, hi: 200 } }]);
    expect(lines).toEqual(['smoker']);
  });

  it(`caps pushed rows at ${MAX_PUSHED_ROWS}, keeping the newest`, () => {
    const start = T0 + 2 * HOUR_MS;
    const pushed = Array.from({ length: MAX_PUSHED_ROWS + 50 }, (_, i) =>
      makeTemperature({ timestamp: iso(start + i * 1000), smokerTemp: i })
    );
    const { rows } = buildChartSeries(TWO_HOURS, pushed.reverse(), 'fahrenheit');
    expect(rows).toHaveLength(2 + MAX_PUSHED_ROWS);
    const live = rows.slice(2);
    expect(live[0].smoker?.avg).toBe(50);
    expect(live[live.length - 1].smoker?.avg).toBe(MAX_PUSHED_ROWS + 49);
    // Oldest first.
    expect(live.every((row, i) => i === 0 || row.t > live[i - 1].t)).toBe(true);
  });

  it('converts server and pushed values to celsius with formatTemperature rounding', () => {
    const pushed = [
      makeTemperature({ timestamp: iso(T0 + 2 * HOUR_MS), smokerTemp: 225, food1Temp: 32 }),
    ];
    const { rows } = buildChartSeries(TWO_HOURS, pushed, 'celsius');
    // 230 °F = 110 °C, 220 °F = 104.4 °C, 240 °F = 115.6 °C.
    expect(rows[0].smoker).toEqual({ avg: 110, lo: 104.4, hi: 115.6 });
    expect(rows[1].smoker).toEqual({ avg: 109.7, lo: 107.2, hi: 112.8 });
    expect(rows[2]).toEqual({
      t: T0 + 2 * HOUR_MS,
      smoker: { avg: 107.2, lo: 107.2, hi: 107.2 },
      food1: { avg: 0, lo: 0, hi: 0 },
    });
  });

  describe('Smoker Target steps', () => {
    const HALF_HOUR_MS = HOUR_MS / 2;
    const THREE_HOURS = makeChart([
      { t: iso(T0), smoker: { min: 1, max: 3, avg: 2 } },
      { t: iso(T0 + HOUR_MS), smoker: { min: 1, max: 3, avg: 2 } },
      { t: iso(T0 + 2 * HOUR_MS), smoker: { min: 1, max: 3, avg: 2 } },
    ]);
    const RAISED = {
      smokerTarget: 275,
      smokerTargets: [
        { temperature: 225, setAt: iso(T0 + HALF_HOUR_MS) },
        { temperature: 275, setAt: iso(T0 + HOUR_MS) },
      ],
    };

    it('gives each row the Smoker Target in effect at its time, none before the first', () => {
      const pushed = [makeTemperature({ timestamp: iso(T0 + 3 * HOUR_MS), smokerTemp: 270 })];
      const { rows, hasSmokerTarget } = buildChartSeries(THREE_HOURS, pushed, 'fahrenheit', RAISED);
      expect(rows.map(row => row.smokerTarget)).toEqual([undefined, 275, 275, 275]);
      expect(rows[0]).not.toHaveProperty('smokerTarget');
      expect(hasSmokerTarget).toBe(true);
    });

    it('steps at the first row at or after a change', () => {
      const smoker = {
        smokerTarget: 250,
        smokerTargets: [
          { temperature: 225, setAt: iso(T0) },
          { temperature: 250, setAt: iso(T0 + HOUR_MS + 1) },
        ],
      };
      const { rows } = buildChartSeries(THREE_HOURS, [], 'fahrenheit', smoker);
      expect(rows.map(row => row.smokerTarget)).toEqual([225, 225, 250]);
    });

    it('converts the Smoker Target to celsius', () => {
      const { rows } = buildChartSeries(THREE_HOURS, [], 'celsius', RAISED);
      // 275 °F = 135 °C.
      expect(rows[2].smokerTarget).toBe(135);
    });

    it('does not draw a cleared Smoker Target past its change, since when it was cleared is unknown', () => {
      const cleared = { smokerTargets: RAISED.smokerTargets };
      const pushed = [makeTemperature({ timestamp: iso(T0 + 3 * HOUR_MS) })];
      const { rows, hasSmokerTarget } = buildChartSeries(
        THREE_HOURS,
        pushed,
        'fahrenheit',
        cleared
      );
      expect(rows.map(row => row.smokerTarget)).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
      expect(hasSmokerTarget).toBe(false);

      const earlier = {
        smokerTargets: [
          { temperature: 225, setAt: iso(T0) },
          { temperature: 275, setAt: iso(T0 + 2 * HOUR_MS) },
        ],
      };
      const steps = buildChartSeries(THREE_HOURS, [], 'fahrenheit', earlier).rows;
      expect(steps.map(row => row.smokerTarget)).toEqual([225, 225, undefined]);
    });

    it('draws a Smoker Target cleared and set again from its new change on', () => {
      // 225 at T0, cleared, then 275 set again at T0 + 1 h and later cleared and
      // set to 275 once more at T0 + 2 h: the API appends each set, even an
      // equal one, and keeps the history on a clear (cook-smoker.ts).
      const history = [
        { temperature: 225, setAt: iso(T0) },
        { temperature: 275, setAt: iso(T0 + HOUR_MS) },
        { temperature: 275, setAt: iso(T0 + 2 * HOUR_MS) },
      ];
      const cleared = buildChartSeries(THREE_HOURS, [], 'fahrenheit', { smokerTargets: history });
      expect(cleared.rows.map(row => row.smokerTarget)).toEqual([225, 275, undefined]);

      // Set again: drawn at its change. When it was cleared is not in the
      // history, so the earlier 275 runs on through the cleared span.
      const setAgain = buildChartSeries(THREE_HOURS, [], 'fahrenheit', {
        smokerTarget: 275,
        smokerTargets: history,
      });
      expect(setAgain.rows.map(row => row.smokerTarget)).toEqual([225, 275, 275]);
      expect(setAgain.hasSmokerTarget).toBe(true);
    });

    it('has no Smoker Target line for a cook that never had one', () => {
      const { rows, hasSmokerTarget } = buildChartSeries(THREE_HOURS, [], 'fahrenheit', {
        smokerTargets: [],
      });
      expect(rows.every(row => !('smokerTarget' in row))).toBe(true);
      expect(hasSmokerTarget).toBe(false);
      expect(buildChartSeries(THREE_HOURS, [], 'fahrenheit').hasSmokerTarget).toBe(false);
    });
  });
});
