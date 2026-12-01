import type { components } from '@meatgeekv2/api-specs/types';
import { toDisplayUnit, type TemperatureUnit } from '../live/format';
import type { TemperatureMessage } from '../live/hub';

export type CookChart = components['schemas']['CookChart'];
type Cook = components['schemas']['Cook'];

/** The cook's Smoker Target history and current value, as GET /cooks/{cookId} returns them. */
export type SmokerTargetHistory = Pick<Cook, 'smokerTarget' | 'smokerTargets'>;

/** The chart's Probe Lines, in legend and colour order. */
export const PROBE_LINES = [
  { line: 'smoker', reading: 'smokerTemp', label: 'Smoker' },
  { line: 'food1', reading: 'food1Temp', label: 'Food 1' },
  { line: 'food2', reading: 'food2Temp', label: 'Food 2' },
  { line: 'food3', reading: 'food3Temp', label: 'Food 3' },
  { line: 'food4', reading: 'food4Temp', label: 'Food 4' },
] as const;

export type ProbeLine = (typeof PROBE_LINES)[number]['line'];

/** One Probe Line at one time, in the display unit. */
export interface ProbeLineValue {
  avg: number;
  lo: number;
  hi: number;
}

/**
 * One x position: a server bucket (at its start) or a pushed reading (at its
 * timestamp), with the Smoker Target in effect then, in the display unit.
 */
export type ChartRow = { t: number; smokerTarget?: number } & {
  [C in ProbeLine]?: ProbeLineValue;
};

export interface ChartSeries {
  rows: ChartRow[];
  /** Probe Lines with a value in at least one row, in PROBE_LINES order. */
  lines: ProbeLine[];
  /** Whether at least one row has a Smoker Target: the chart draws its step line. */
  hasSmokerTarget: boolean;
}

/** At most this many pushed readings are drawn after the server series; the newest are kept. */
export const MAX_PUSHED_ROWS = 2000;

/**
 * The rows the chart draws: the server's buckets, then the readings pushed
 * since it loaded that fall after the last bucket, all in `unit`.
 *
 * A bucket covers `[t, t + bucketSeconds)`, so a pushed reading earlier than
 * the last bucket's end is already counted in the server series and is
 * dropped. The kept ones become one row each (`avg = lo = hi`), oldest first,
 * capped at MAX_PUSHED_ROWS. Values arrive in °F and are converted with
 * formatTemperature's rules.
 *
 * Each row also carries the Smoker Target in effect at its time
 * ({@link smokerTargetAt}), so a change shows at the first row at or after it.
 */
export function buildChartSeries(
  chart: CookChart,
  pushed: readonly TemperatureMessage[],
  unit: TemperatureUnit,
  smoker: SmokerTargetHistory = {}
): ChartSeries {
  const rows: ChartRow[] = chart.points.map(point => {
    const row: ChartRow = { t: Date.parse(point.t) };
    for (const { line } of PROBE_LINES) {
      const value = point[line];
      if (value) {
        row[line] = {
          avg: toDisplayUnit(value.avg, unit),
          lo: toDisplayUnit(value.min, unit),
          hi: toDisplayUnit(value.max, unit),
        };
      }
    }
    return row;
  });

  const last = chart.points[chart.points.length - 1];
  const seriesEnd = last ? Date.parse(last.t) + chart.bucketSeconds * 1000 : -Infinity;
  const live = pushed
    .map(message => ({ message, t: Date.parse(message.timestamp) }))
    .filter(({ t }) => t >= seriesEnd)
    .sort((a, b) => a.t - b.t)
    .slice(-MAX_PUSHED_ROWS);
  for (const { message, t } of live) {
    const row: ChartRow = { t };
    for (const { line, reading } of PROBE_LINES) {
      const value = message[reading];
      if (value !== undefined) {
        const shown = toDisplayUnit(value, unit);
        row[line] = { avg: shown, lo: shown, hi: shown };
      }
    }
    rows.push(row);
  }

  let hasSmokerTarget = false;
  for (const row of rows) {
    const target = smokerTargetAt(smoker, row.t);
    if (target !== undefined) {
      row.smokerTarget = toDisplayUnit(target, unit);
      hasSmokerTarget = true;
    }
  }

  const lines = PROBE_LINES.map(({ line }) => line).filter(line =>
    rows.some(row => row[line] !== undefined)
  );
  return { rows, lines, hasSmokerTarget };
}

/**
 * The Smoker Target (°F) in effect at `t`: the last one set at or before `t`.
 * None before the first. While the cook has no Smoker Target (cleared), its
 * last value is not drawn past when it was set: the history does not say when
 * it was cleared.
 */
function smokerTargetAt({ smokerTarget, smokerTargets = [] }: SmokerTargetHistory, t: number) {
  let index = -1;
  smokerTargets.forEach((change, i) => {
    if (Date.parse(change.setAt) <= t) index = i;
  });
  if (index < 0) return undefined;
  if (index === smokerTargets.length - 1 && smokerTarget === undefined) return undefined;
  return smokerTargets[index].temperature;
}
