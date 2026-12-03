import type { Metric } from 'web-vitals';
import { recordingSink } from '../test/fakes';
import { setTelemetrySink } from './telemetry';
import { reportVital, reportWebVitals, type WebVitals } from './web-vitals';

function vital(overrides: Partial<Metric>): Metric {
  const metric: Metric = {
    name: 'LCP',
    value: 1840.5,
    rating: 'good',
    delta: 1840.5,
    id: 'v5-1',
    entries: [],
    navigationType: 'navigate',
    navigationId: 1,
  };
  return { ...metric, ...overrides };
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
    const fake: WebVitals = {
      onCLS: report => report({ ...vital({ value: 1 }), name: 'CLS', entries: [] }),
      onFCP: report => report({ ...vital({ value: 1 }), name: 'FCP', entries: [] }),
      onINP: report => report({ ...vital({ value: 1 }), name: 'INP', entries: [] }),
      onLCP: report => report({ ...vital({ value: 1 }), name: 'LCP', entries: [] }),
      onTTFB: report => report({ ...vital({ value: 1 }), name: 'TTFB', entries: [] }),
    };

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
