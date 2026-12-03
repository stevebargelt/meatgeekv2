import type { IConfig, IConfiguration } from '@microsoft/applicationinsights-web';
import type { AppConfig } from '../config/config';
import { setTelemetrySink, type TelemetrySink } from './telemetry';
import { reportWebVitals } from './web-vitals';

/**
 * Browser RUM: the Application Insights JavaScript SDK, sending to the
 * browser-only resource named by config.json's `rumConnectionString`
 * (#433 decision 8, ADR 0005). It records sessions, page views (route changes
 * included), unhandled exceptions and promise rejections, and a dependency
 * for every fetch, whose `traceparent` the API continues. Once started it is
 * also the sink for the app's own events and metrics (src/telemetry/telemetry.ts:
 * Reading-to-screen latency, sign-in outcomes) and for web vitals.
 */
export type RumSdkConfig = IConfiguration & IConfig;

/** The slice of the SDK's `ApplicationInsights` this module uses. */
export interface RumSdk extends TelemetrySink {
  loadAppInsights(): unknown;
  trackPageView(): void;
}

export type LoadRumSdk = (config: RumSdkConfig) => Promise<RumSdk>;

/** W3C trace context only: no legacy `Request-Id` header. `DistributedTracingModes.W3C`. */
const W3C_ONLY = 2;

/** The id of the SDK's config-sync plugin, whose CDN fetch the app's CSP would block. */
const CFG_SYNC_PLUGIN = 'AppInsightsCfgSyncPlugin';

/** The SDK configuration for `connectionString`, correlating only calls to the API. */
export function rumSdkConfig(connectionString: string, apiBaseUrl: string): RumSdkConfig {
  return {
    connectionString,
    enableAutoRouteTracking: true,
    enableUnhandledPromiseRejectionTracking: true,
    disableFetchTracking: false,
    disableAjaxTracking: false,
    distributedTracingMode: W3C_ONLY,
    // The API is another origin: send traceparent cross-origin, but only to
    // the API. Sign-in and the SignalR service get no trace headers, so their
    // CORS never sees one.
    enableCorsCorrelation: true,
    correlationHeaderDomains: [new URL(apiBaseUrl).host],
    // Every trace the browser starts is kept (100% in dev, #433 decision 2).
    samplingPercentage: 100,
    // No config fetch from js.monitor.azure.com: the CSP allows only ingestion.
    extensionConfig: { [CFG_SYNC_PLUGIN]: { blkCdnCfg: true } },
  };
}

/** Loads the SDK only when RUM is on, so a build without it never fetches the chunk. */
export const loadApplicationInsights: LoadRumSdk = async config => {
  const { ApplicationInsights } = await import('@microsoft/applicationinsights-web');
  return new ApplicationInsights({ config });
};

/**
 * Starts RUM when config.json names a connection string, records the first
 * page view (later route changes are recorded by the SDK), sends the app's
 * events and metrics to it, and starts reporting web vitals. Call before the
 * first API call, so the SDK's fetch tracking sees every call, and before
 * MSAL handles a sign-in's return, so its outcome is recorded. Resolves
 * whether RUM started; never rejects, because the app works without it.
 */
export async function startRum(
  config: AppConfig,
  load: LoadRumSdk = loadApplicationInsights,
  startWebVitals: () => Promise<void> = reportWebVitals
): Promise<boolean> {
  if (!config.rumConnectionString) {
    return false;
  }
  try {
    const sdk = await load(rumSdkConfig(config.rumConnectionString, config.apiBaseUrl));
    sdk.loadAppInsights();
    sdk.trackPageView();
    setTelemetrySink(sdk);
    startWebVitals().catch(err => console.warn('Web vitals not reported:', err));
    return true;
  } catch (err) {
    console.warn('Browser telemetry did not start:', err);
    return false;
  }
}
