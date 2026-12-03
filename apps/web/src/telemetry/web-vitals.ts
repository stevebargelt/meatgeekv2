import type { Metric } from 'web-vitals';
import { trackMetric } from './telemetry';

/** The slice of the `web-vitals` package this module uses. */
export type WebVitals = Pick<
  typeof import('web-vitals'),
  'onCLS' | 'onFCP' | 'onINP' | 'onLCP' | 'onTTFB'
>;

/** Loads `web-vitals` only when RUM is on, as a lazy chunk like the SDK. */
export const loadWebVitals = (): Promise<WebVitals> => import('web-vitals');

/**
 * Reports the Core Web Vitals (LCP, INP, CLS) and FCP and TTFB, each as a
 * metric `web_vitals_<name>` (milliseconds; CLS is a unitless score), once
 * the library has its value, usually when the page is hidden.
 */
export async function reportWebVitals(load: () => Promise<WebVitals> = loadWebVitals) {
  const { onCLS, onFCP, onINP, onLCP, onTTFB } = await load();
  for (const on of [onCLS, onFCP, onINP, onLCP, onTTFB]) {
    on(reportVital);
  }
}

/** One web vital as a metric, with web-vitals' rating (good, needs-improvement, poor). */
export function reportVital(metric: Metric): void {
  trackMetric(`web_vitals_${metric.name}`, metric.value, {
    rating: metric.rating,
    navigationType: metric.navigationType,
  });
}
