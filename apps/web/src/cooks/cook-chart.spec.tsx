import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Cook } from '../api/client';
import { problemFromResponse } from '../api/problem';
import { BRISKET_BOX, installResizeObserver, makeCook, makeTemperature } from '../test/fakes';
import { buildChartSeries, type CookChart as StoredChart } from './chart-series';
import { CookChart } from './cook-chart';
import type { OpenCookChart } from './use-open-cook';

const COOK = makeCook({ id: 'cook-1', startTime: '2026-11-20T14:00:00.000Z' });
const COMPLETED: Cook = { ...COOK, status: 'completed', endTime: '2026-11-20T23:15:00.000Z' };

const CHART: StoredChart = {
  cookId: 'cook-1',
  deviceId: BRISKET_BOX.id,
  startTime: COOK.startTime,
  bucketSeconds: 3600,
  points: [
    {
      t: '2026-11-20T14:00:00.000Z',
      smoker: { min: 220, max: 240, avg: 230 },
      food1: { min: 40, max: 120, avg: 80 },
    },
    {
      t: '2026-11-20T15:00:00.000Z',
      smoker: { min: 225, max: 235, avg: 229.5 },
      food1: { min: 120, max: 150, avg: 135 },
    },
  ],
};

/** What useOpenCook returns for a stored chart, with `pushed` Readings, for `cook`. */
function ready(
  cook: Cook,
  chart: StoredChart = CHART,
  pushed: Parameters<typeof buildChartSeries>[1] = []
): OpenCookChart {
  return { status: 'loaded', seriesIn: unit => buildChartSeries(chart, pushed, unit, cook) };
}

function draw(chart: OpenCookChart, unit: 'fahrenheit' | 'celsius' = 'fahrenheit') {
  return render(<CookChart chart={chart} unit={unit} />);
}

function chartSection(): HTMLElement {
  return screen.getByTestId('cook-chart');
}

function avgLines(): Element[] {
  return Array.from(chartSection().querySelectorAll('svg .recharts-line'));
}

describe('cook chart', () => {
  // The chart view is a React.lazy chunk that pulls in recharts. Its load is
  // an event: await it here, once, so the tests below never race it. React.lazy's
  // import() then resolves from jest's module registry, and each test waits for
  // the drawn SVG lines (the chunk loaded and rendered), with no deadline of its
  // own (src/test/setup.ts).
  beforeAll(async () => {
    await import('./cook-chart-view');
  });

  let restoreResizeObserver: () => void;
  beforeEach(() => {
    restoreResizeObserver = installResizeObserver();
  });
  afterEach(() => restoreResizeObserver());

  it('shows loading, then an SVG chart with one avg line per Probe Line present', async () => {
    const view = draw({ status: 'loading' });
    expect(within(chartSection()).getByText('Loading chart…')).toBeTruthy();
    expect(chartSection().getAttribute('data-state')).toBe('loading');

    view.rerender(<CookChart chart={ready(COMPLETED)} unit="fahrenheit" />);
    await waitFor(() => expect(avgLines()).toHaveLength(2));
    expect(chartSection().querySelector('svg')).not.toBeNull();
    expect(chartSection().querySelector('.chart-line-smoker')).not.toBeNull();
    expect(chartSection().querySelector('.chart-line-food1')).not.toBeNull();
    expect(chartSection().querySelector('.chart-line-food2')).toBeNull();
    // The legend names each Probe Line drawn.
    const legend = chartSection().querySelector('.recharts-legend-wrapper');
    expect(legend?.textContent).toBe('SmokerFood 1');
    expect(chartSection().getAttribute('data-state')).toBe('loaded');
  });

  it('draws the Smoker Target history as a step line after the Smoker line in the legend', async () => {
    const cook: Cook = {
      ...COMPLETED,
      smokerTarget: 275,
      smokerTargets: [
        { temperature: 225, setAt: '2026-11-20T14:00:00.000Z' },
        { temperature: 275, setAt: '2026-11-20T14:40:00.000Z' },
      ],
    };
    draw(ready(cook));

    await waitFor(() =>
      expect(chartSection().querySelector('.chart-line-smoker-target path')).not.toBeNull()
    );
    const step = chartSection().querySelector(
      '.chart-line-smoker-target path.recharts-line-curve'
    ) as SVGPathElement;
    // stepAfter: from the first row a horizontal segment, then a vertical one at the second.
    expect(step.getAttribute('d')).toMatch(/^M([^,]+),([^L]+)L[^,]+,\2L\S+$/);
    expect(step.getAttribute('stroke-dasharray')).toBe('6 4');
    const legend = chartSection().querySelector('.recharts-legend-wrapper');
    expect(legend?.textContent).toBe('SmokerSmoker targetFood 1');
  });

  it('draws no Smoker Target line for a cook without one', async () => {
    draw(ready({ ...COMPLETED, smokerTargets: [] }));
    await waitFor(() => expect(avgLines()).toHaveLength(2));
    expect(chartSection().querySelector('.chart-line-smoker-target')).toBeNull();
  });

  it('draws the pushed Readings after the stored chart, in the unit it is given', async () => {
    const pushedAt = '2026-11-20T16:00:30.000Z';
    draw(
      ready(COMPLETED, CHART, [makeTemperature({ timestamp: pushedAt, smokerTemp: 212 })]),
      'celsius'
    );
    await waitFor(() => expect(avgLines()).toHaveLength(2));
    const frame = chartSection().querySelector('.chart-frame') as HTMLElement;
    expect(frame.getAttribute('data-rows')).toBe('3');
    expect(frame.getAttribute('data-last-t')).toBe(String(Date.parse(pushedAt)));
    expect(chartSection().textContent).toContain('°C');
  });

  it("says the Smoker line's lowest and highest drawn values, in the unit it is given (#878)", async () => {
    const pushed = [makeTemperature({ timestamp: '2026-11-20T16:00:30.000Z', smokerTemp: 212 })];
    const { unmount } = draw(ready(COMPLETED, CHART, pushed), 'celsius');
    await waitFor(() => expect(avgLines()).toHaveLength(2));
    let frame = chartSection().querySelector('.chart-frame');
    // 212 °F (the pushed Reading) and 240 °F (the first bucket's max).
    expect(frame?.getAttribute('data-smoker-lo')).toBe('100');
    expect(frame?.getAttribute('data-smoker-hi')).toBe('115.6');
    unmount();

    draw(ready(COMPLETED), 'fahrenheit');
    await waitFor(() => expect(avgLines()).toHaveLength(2));
    frame = chartSection().querySelector('.chart-frame');
    expect(frame?.getAttribute('data-smoker-lo')).toBe('220');
    expect(frame?.getAttribute('data-smoker-hi')).toBe('240');
  });

  it('says no Smoker range when no row has a Smoker value (#878)', async () => {
    const chart: StoredChart = {
      ...CHART,
      points: CHART.points.map(({ t, food1 }) => ({ t, food1 })),
    };
    draw(ready(COMPLETED, chart));
    await waitFor(() => expect(chartSection().querySelector('.chart-frame')).not.toBeNull());
    const frame = chartSection().querySelector('.chart-frame');
    expect(frame?.hasAttribute('data-smoker-lo')).toBe(false);
    expect(frame?.hasAttribute('data-smoker-hi')).toBe(false);
  });

  it('shows "Chart not available"', () => {
    draw({ status: 'not-available' });
    expect(within(chartSection()).getByText('Chart not available')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the problem, and Retry calls retry', async () => {
    const retry = jest.fn();
    const response = new Response(null, { status: 500 });
    const problem = problemFromResponse(
      { error: 'INTERNAL_SERVER_ERROR', message: 'Something broke', requestId: 'req-500' },
      response
    );
    draw({ status: 'error', problem, retry });

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Something broke');
    expect(alert.textContent).toContain('req-500');
    await userEvent.click(within(chartSection()).getByRole('button', { name: 'Retry' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('shows "No readings yet" when the chart has no points', () => {
    draw(ready(COMPLETED, { ...CHART, points: [] }));
    expect(within(chartSection()).getByText('No readings yet')).toBeTruthy();
    expect(chartSection().querySelector('svg')).toBeNull();
  });
});
