/**
 * Custom events and metrics, and page views, for browser RUM. Code anywhere
 * in the app calls `trackMetric` and `trackEvent` (the router calls
 * `trackPageView`); they go to the Application Insights SDK once `startRum`
 * (src/telemetry/rum.ts) has set the sink, and nowhere while RUM is off (no
 * `rumConnectionString`, locally, in tests). They never throw: the app works
 * without telemetry.
 *
 * In App Insights a metric is a row of `customMetrics` (`name`, `value`,
 * `customDimensions` = the properties) and an event a row of `customEvents`.
 */

/** Properties recorded with an event or metric, as custom dimensions. */
export type TelemetryProperties = Record<string, string>;

/** Where events, metrics and page views go: browser RUM's SDK, once started. */
export interface TelemetrySink {
  trackEvent(event: { name: string }, properties?: TelemetryProperties): void;
  trackMetric(metric: { name: string; average: number }, properties?: TelemetryProperties): void;
  /** The app shows `path` (pathname and query); a page view when it differs from the last. */
  trackPageView(path: string): void;
}

/**
 * Device timestamp to on screen, in milliseconds, for each pushed Reading the
 * web app shows: the client half of the "Reading to screen" objective
 * (#433 decision 10).
 */
export const READING_TO_SCREEN_METRIC = 'reading_to_screen_ms';

let sink: TelemetrySink | undefined;

/** Sends later events and metrics to `next`; `undefined` stops sending. */
export function setTelemetrySink(next: TelemetrySink | undefined): void {
  sink = next;
}

/** Records one value of the metric `name`. */
export function trackMetric(name: string, value: number, properties?: TelemetryProperties): void {
  record(() => sink?.trackMetric({ name, average: value }, properties));
}

/** Records one event `name`. */
export function trackEvent(name: string, properties?: TelemetryProperties): void {
  record(() => sink?.trackEvent({ name }, properties));
}

/** The router has arrived at `path` (pathname and query, no hash). */
export function trackPageView(path: string): void {
  record(() => sink?.trackPageView(path));
}

function record(send: () => void): void {
  try {
    send();
  } catch (err) {
    console.warn('Telemetry not recorded:', err);
  }
}

/**
 * Milliseconds from a Reading's Device `timestamp` to `renderedAt` (epoch
 * ms), or undefined when the timestamp does not parse. Negative when the
 * Device's clock runs ahead of the browser's; kept, so skew shows in the data.
 */
export function readingToScreenMs(timestamp: string, renderedAt: number): number | undefined {
  const readAt = Date.parse(timestamp);
  return Number.isNaN(readAt) ? undefined : renderedAt - readAt;
}
