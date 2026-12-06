import type {
  ApplicationInsights,
  IConfig,
  IConfiguration,
  IPageViewTelemetry,
} from '@microsoft/applicationinsights-web';
import type { AppConfig } from '../config/config';
import { setTelemetrySink, type TelemetrySink } from './telemetry';
import { reportWebVitals } from './web-vitals';

/**
 * Browser RUM: the Application Insights JavaScript SDK, sending to the
 * browser-only resource named by config.json's `rumConnectionString`
 * (#433 decision 8, ADR 0005). It records sessions, a page view for each page
 * the app arrives at, unhandled exceptions and promise rejections, and a
 * dependency for every fetch, whose `traceparent` the API continues. Once
 * started it is also the sink for the app's own events and metrics
 * (src/telemetry/telemetry.ts: Reading-to-screen latency, sign-in outcomes),
 * for web vitals, and for the router's page changes (route-page-views.ts).
 */
export type RumSdkConfig = IConfiguration & IConfig;

type TraceContext = ReturnType<ApplicationInsights['getTraceCtx']>;

/** The slice of the SDK's `ApplicationInsights` this module uses. */
export interface RumSdk extends Omit<TelemetrySink, 'trackPageView'> {
  loadAppInsights(): unknown;
  trackPageView(pageView: IPageViewTelemetry): void;
  setTraceCtx(traceCtx: TraceContext): void;
  core: { getTraceCtx(createNew: boolean): TraceContext };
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
    // Page views come from the router (route-page-views.ts), #787. The SDK's
    // route tracking recorded one per history call, MSAL's sign-in cleanup
    // and the router's own included, and read the url 500 ms later.
    enableAutoRouteTracking: false,
    // A batch still unanswered when a full navigation ends the page stays
    // unsent in sessionStorage, and the next page sends it again: a
    // duplicate of every item ingestion had already accepted (#787). Unsent
    // items still go out on unload (fetch keepalive or beacon).
    enableSessionStorageBuffer: false,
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
const loadApplicationInsights: LoadRumSdk = async config => {
  const { ApplicationInsights } = await import('@microsoft/applicationinsights-web');
  return new ApplicationInsights({ config });
};

/**
 * Records a page view for each path (pathname and query, never a hash) it is
 * given that differs from the last: the page load, then each route change.
 * A repeat is not a navigation: the router reporting the page load again,
 * StrictMode running its effect twice, a link to the page already shown. The
 * url is `origin` and the path, so a sign-in return is recorded without its
 * auth response. A route change starts a new trace first, as the SDK's route
 * tracking did, so its page view and the API calls of the page it shows share
 * a trace id; it refers back to the page it left and has no duration (no
 * navigation timing).
 */
function pageViewRecorder(sdk: RumSdk, origin: string): (path: string) => void {
  let shown: string | undefined;
  return path => {
    if (path === shown) {
      return;
    }
    if (shown === undefined) {
      // The page load: the SDK times it from the navigation timing.
      sdk.trackPageView({ uri: origin + path });
    } else {
      sdk.setTraceCtx(sdk.core.getTraceCtx(true));
      sdk.trackPageView({
        uri: origin + path,
        refUri: origin + shown,
        properties: { duration: 0 },
      });
    }
    shown = path;
  };
}

/**
 * Starts RUM when config.json names a connection string, records the page
 * load's page view (route changes come from the router through the sink),
 * sends the app's events and metrics to it, and starts reporting web vitals.
 * Call before the first API call, so the SDK's fetch tracking sees every
 * call, and before MSAL handles a sign-in's return, so its outcome is
 * recorded. Resolves whether RUM started; never rejects, because the app
 * works without it.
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
    const { origin, pathname, search } = window.location;
    const trackPageView = pageViewRecorder(sdk, origin);
    trackPageView(pathname + search);
    setTelemetrySink({
      trackEvent: (event, properties) => sdk.trackEvent(event, properties),
      trackMetric: (metric, properties) => sdk.trackMetric(metric, properties),
      trackPageView,
    });
    startWebVitals().catch(err => console.warn('Web vitals not reported:', err));
    return true;
  } catch (err) {
    console.warn('Browser telemetry did not start:', err);
    return false;
  }
}
