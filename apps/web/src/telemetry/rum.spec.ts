import {
  correlationIdCanIncludeCorrelationHeader,
  createDistributedTraceContext,
} from '@microsoft/applicationinsights-core-js';
import { DistributedTracingModes } from '@microsoft/applicationinsights-web';
import { TEST_CONFIG } from '../test/fakes';
import { recordingSink } from '../test/fakes';
import { rumSdkConfig, startRum, type RumSdk, type RumSdkConfig } from './rum';
import { setTelemetrySink, trackEvent, trackMetric, trackPageView } from './telemetry';

const RUM =
  'InstrumentationKey=00000000-0000-0000-0000-000000000001;' +
  'IngestionEndpoint=https://westus2-0.in.applicationinsights.azure.com/';
const ORIGIN = window.location.origin;

/**
 * The SDK's slice, recording each call in order. `core.getTraceCtx` makes a
 * real new trace context each time, kept in `traces`.
 */
function fakeSdk() {
  const calls: unknown[] = [];
  const traces: unknown[] = [];
  const recorded = recordingSink();
  const sdk: RumSdk = {
    trackEvent: recorded.sink.trackEvent,
    trackMetric: recorded.sink.trackMetric,
    loadAppInsights: () => calls.push('loadAppInsights'),
    trackPageView: pageView => calls.push(['trackPageView', pageView]),
    setTraceCtx: traceCtx => calls.push(['setTraceCtx', traceCtx]),
    core: {
      getTraceCtx: createNew => {
        const traceCtx = createDistributedTraceContext();
        traces.push(traceCtx);
        calls.push(['getTraceCtx', createNew]);
        return traceCtx;
      },
    },
  };
  return { sdk, calls, traces, ...recorded };
}

/** Starts RUM on `sdk` with the page at `url`. */
async function startAt(url: string, sdk: RumSdk) {
  window.history.replaceState(null, '', url);
  await startRum(
    { ...TEST_CONFIG, rumConnectionString: RUM },
    async () => sdk,
    async () => undefined
  );
}

afterEach(() => {
  setTelemetrySink(undefined);
  window.history.replaceState(null, '', '/');
});

describe('startRum', () => {
  it('loads nothing, and records nothing, when config.json has no connection string', async () => {
    const load = jest.fn();
    const vitals = jest.fn();
    await expect(startRum(TEST_CONFIG, load, vitals)).resolves.toBe(false);
    expect(load).not.toHaveBeenCalled();
    expect(vitals).not.toHaveBeenCalled();
  });

  it('loads the SDK with the connection string, starts it, then records the page load without its hash', async () => {
    window.history.replaceState(null, '', '/cooks?status=active#code=from-sign-in');
    const { sdk, calls } = fakeSdk();
    const load = jest.fn(async (_config: RumSdkConfig) => sdk);
    await expect(
      startRum({ ...TEST_CONFIG, rumConnectionString: RUM }, load, async () => undefined)
    ).resolves.toBe(true);
    expect(load).toHaveBeenCalledWith(rumSdkConfig(RUM, TEST_CONFIG.apiBaseUrl));
    expect(calls).toEqual([
      'loadAppInsights',
      ['trackPageView', { uri: `${ORIGIN}/cooks?status=active` }],
    ]);
  });

  it('records the page load once: the router arriving at it is not another page view', async () => {
    const { sdk, calls } = fakeSdk();
    await startAt('/cooks?status=active', sdk);
    calls.length = 0;

    trackPageView('/cooks?status=active');

    expect(calls).toEqual([]);
  });

  it('starts a new trace for each route change, then records it referring back, once per path', async () => {
    const { sdk, calls, traces } = fakeSdk();
    await startAt('/', sdk);
    calls.length = 0;

    trackPageView('/cooks');
    trackPageView('/cooks');
    trackPageView('/cooks/c-1');

    expect(calls).toEqual([
      ['getTraceCtx', true],
      ['setTraceCtx', traces[0]],
      [
        'trackPageView',
        { uri: `${ORIGIN}/cooks`, refUri: `${ORIGIN}/`, properties: { duration: 0 } },
      ],
      ['getTraceCtx', true],
      ['setTraceCtx', traces[1]],
      [
        'trackPageView',
        { uri: `${ORIGIN}/cooks/c-1`, refUri: `${ORIGIN}/cooks`, properties: { duration: 0 } },
      ],
    ]);
    expect(traces[1]).not.toBe(traces[0]);
  });

  it("sends the app's events and metrics to the SDK once it has started", async () => {
    const { sdk, events, metrics } = fakeSdk();
    await startRum(
      { ...TEST_CONFIG, rumConnectionString: RUM },
      async () => sdk,
      async () => undefined
    );

    trackMetric('reading_to_screen_ms', 900);
    trackEvent('sign_in', { outcome: 'success' });

    expect(metrics).toEqual([{ name: 'reading_to_screen_ms', value: 900, properties: undefined }]);
    expect(events).toEqual([{ name: 'sign_in', properties: { outcome: 'success' } }]);
  });

  it('starts web vitals reporting once the SDK has started', async () => {
    const { sdk } = fakeSdk();
    const vitals = jest.fn(async () => undefined);
    await startRum({ ...TEST_CONFIG, rumConnectionString: RUM }, async () => sdk, vitals);
    expect(vitals).toHaveBeenCalledTimes(1);
  });

  it('still resolves true when web vitals fail to load', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { sdk } = fakeSdk();
    const failed = new Error('vitals chunk failed');
    await expect(
      startRum(
        { ...TEST_CONFIG, rumConnectionString: RUM },
        async () => sdk,
        () => Promise.reject(failed)
      )
    ).resolves.toBe(true);
    await Promise.resolve();
    expect(warn).toHaveBeenCalledWith('Web vitals not reported:', failed);
    warn.mockRestore();
  });

  it('resolves false, without throwing, when the SDK fails to load or start', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failed = new Error('chunk failed');
    await expect(
      startRum({ ...TEST_CONFIG, rumConnectionString: RUM }, async () => Promise.reject(failed))
    ).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith('Browser telemetry did not start:', failed);
    warn.mockRestore();
  });
});

describe('rumSdkConfig', () => {
  // Built inside each test, not at collection time, so a mutant in
  // rumSdkConfig is live while the test that checks it runs.
  const sdkConfig = () => rumSdkConfig(RUM, 'https://meatgeek-v2-dev-func-1.azurewebsites.net/api');

  it('sends to the connection string, tracking fetches and unhandled rejections', () => {
    expect(sdkConfig()).toMatchObject({
      connectionString: RUM,
      enableUnhandledPromiseRejectionTracking: true,
      disableFetchTracking: false,
      disableAjaxTracking: false,
      samplingPercentage: 100,
    });
  });

  // #787: rum-page-views.spec.tsx shows what each one changes.
  it('leaves page views to the router, and keeps no unanswered batch for the next page', () => {
    expect(sdkConfig()).toMatchObject({
      enableAutoRouteTracking: false,
      enableSessionStorageBuffer: false,
    });
  });

  it('sends W3C traceparent only, without the legacy Request-Id', () => {
    expect(sdkConfig().distributedTracingMode).toBe(DistributedTracingModes.W3C);
  });

  it('never fetches config from the CDN, which the CSP blocks', () => {
    expect(sdkConfig().extensionConfig).toEqual({ AppInsightsCfgSyncPlugin: { blkCdnCfg: true } });
  });

  // The SDK's own check decides which fetches get its trace headers.
  const appHost = 'meatgeekv2-web.vercel.app';
  it.each([
    ['https://meatgeek-v2-dev-func-1.azurewebsites.net/api/devices', true],
    ['https://meatgeek-v2-dev-func-1.azurewebsites.net/api/negotiate', true],
    ['https://login.microsoftonline.com/tenant/oauth2/v2.0/token', false],
    ['https://mg.service.signalr.net/client/negotiate?hub=temperatureHub', false],
    ['https://other-func.azurewebsites.net/api/devices', false],
  ])('puts trace headers on %s: %s', (url, included) => {
    // The AJAX plugin falls back to these root fields; the helper's type marks them required.
    const correlation = sdkConfig() as Parameters<
      typeof correlationIdCanIncludeCorrelationHeader
    >[0];
    expect(correlationIdCanIncludeCorrelationHeader(correlation, url, appHost)).toBe(included);
  });
});
