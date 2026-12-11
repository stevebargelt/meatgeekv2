import { lazy, Suspense, useMemo } from 'react';
import { ProblemMessage } from '../api/problem-message';
import type { TemperatureUnit } from '../live/format';
import type { OpenCookChart } from './use-open-cook';

// recharts is only downloaded by the page that draws a chart.
const CookChartView = lazy(() => import('./cook-chart-view'));

/**
 * A view of the open Cook's chart (useOpenCook): the stored chart with the
 * Readings pushed since it was read, drawn in `unit`; its loading, "not
 * available" and problem states, with Retry.
 */
export function CookChart({ chart, unit }: { chart: OpenCookChart; unit: TemperatureUnit }) {
  const seriesIn = chart.status === 'loaded' ? chart.seriesIn : undefined;
  const series = useMemo(() => seriesIn?.(unit), [seriesIn, unit]);

  let body;
  if (chart.status === 'loading') {
    body = <p className="muted">Loading chart…</p>;
  } else if (chart.status === 'not-available') {
    body = <p className="muted">Chart not available</p>;
  } else if (chart.status === 'error') {
    body = (
      <>
        <ProblemMessage problem={chart.problem} />
        <button type="button" onClick={chart.retry}>
          Retry
        </button>
      </>
    );
  } else if (!series || series.rows.length === 0) {
    body = <p className="muted">No readings yet</p>;
  } else {
    body = (
      <div
        className="chart-frame"
        data-rows={series.rows.length}
        data-last-t={series.rows[series.rows.length - 1].t}
      >
        <Suspense fallback={<p className="muted">Loading chart…</p>}>
          <CookChartView
            rows={series.rows}
            lines={series.lines}
            hasSmokerTarget={series.hasSmokerTarget}
            unit={unit}
          />
        </Suspense>
      </div>
    );
  }

  return (
    <section
      className="card cook-chart"
      data-testid="cook-chart"
      data-state={chart.status}
      aria-label="Temperature chart"
    >
      <h2>Temperatures</h2>
      {body}
    </section>
  );
}
