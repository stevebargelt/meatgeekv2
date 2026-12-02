import type { Metric } from 'web-vitals';
import { recordingSink } from '../test/fakes';
import { setTelemetrySink } from './telemetry';
import { reportVital, reportWebVitals, type WebVitals } from './web-vitals';

function vital(overrides: Partial<Metric>): Metric {
  return {
    name: 'LCP',
    value: 1840.5,
    rating: 'good',
    delta: 1840.5,
    id: 'v5-1',
    entries: [],
    navigationType: 'navigate',
    ...overrides,
  } as Metric;
}

afterEach(() => setTelemetrySink(undefined));

describe('reportVital', () => {
  it('sends a web vital as a metric named for it, with its rating and navigation type', () => {
    const { sink, metrics } = recordingSink();
    setTelemetrySink(sink);

    reportVital(vital({ name: 'LCP', value: 1840.5, rating: 'good' }));
    reportVital(
      vital({ name: 'CLS', value: 0.12, rating: 'needs-improvement', navigationType: 'reload' })
    );

    expect(metrics).toEqual([
      {
        name: 'web_vitals_LCP',
        value: 1840.5,
        properties: { rating: 'good', navigationType: 'navigate' },
      },
      {
        name: 'web_vitals_CLS',
        value: 0.12,
        properties: { rating: 'needs-improvement', navigationType: 'reload' },
      },
    ]);
  });
});

describe('reportWebVitals', () => {
  it('reports CLS, FCP, INP, LCP and TTFB through reportVital', async () => {
    const { sink, metrics } = recordingSink();
    setTelemetrySink(sink);
    const names = ['CLS', 'FCP', 'INP', 'LCP', 'TTFB'] as const;
    const fake = Object.fromEntries(
      names.map(name => [
        `on${name}`,
        (report: (metric: Metric) => void) => report(vital({ name, value: 1 })),
      ])
    ) as unknown as WebVitals;

    await reportWebVitals(async () => fake);

    expect(metrics.map(m => m.name)).toEqual([
      'web_vitals_CLS',
      'web_vitals_FCP',
      'web_vitals_INP',
      'web_vitals_LCP',
      'web_vitals_TTFB',
    ]);
  });
});
