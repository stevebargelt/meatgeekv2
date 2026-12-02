import { correlationIdCanIncludeCorrelationHeader } from '@microsoft/applicationinsights-core-js';
import { DistributedTracingModes } from '@microsoft/applicationinsights-web';
import { TEST_CONFIG } from '../test/fakes';
import { rumSdkConfig, startRum, type RumSdk, type RumSdkConfig } from './rum';

const RUM =
  'InstrumentationKey=00000000-0000-0000-0000-000000000001;' +
  'IngestionEndpoint=https://westus2-0.in.applicationinsights.azure.com/';

function fakeSdk(): RumSdk & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    loadAppInsights: () => calls.push('loadAppInsights'),
    trackPageView: () => calls.push('trackPageView'),
  };
}

describe('startRum', () => {
  it('loads nothing when config.json has no connection string', async () => {
    const load = jest.fn();
    await expect(startRum(TEST_CONFIG, load)).resolves.toBe(false);
    expect(load).not.toHaveBeenCalled();
  });

  it('loads the SDK with the connection string, starts it, then records the first page view', async () => {
    const sdk = fakeSdk();
    const load = jest.fn(async (_config: RumSdkConfig) => sdk);
    await expect(startRum({ ...TEST_CONFIG, rumConnectionString: RUM }, load)).resolves.toBe(true);
    expect(load).toHaveBeenCalledWith(rumSdkConfig(RUM, TEST_CONFIG.apiBaseUrl));
    expect(sdk.calls).toEqual(['loadAppInsights', 'trackPageView']);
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
  const config = rumSdkConfig(RUM, 'https://meatgeek-v2-dev-func-1.azurewebsites.net/api');

  it('sends to the connection string, tracking routes, fetches and unhandled rejections', () => {
    expect(config).toMatchObject({
      connectionString: RUM,
      enableAutoRouteTracking: true,
      enableUnhandledPromiseRejectionTracking: true,
      disableFetchTracking: false,
      disableAjaxTracking: false,
      samplingPercentage: 100,
    });
  });

  it('sends W3C traceparent only, without the legacy Request-Id', () => {
    expect(config.distributedTracingMode).toBe(DistributedTracingModes.W3C);
  });

  it('never fetches config from the CDN, which the CSP blocks', () => {
    expect(config.extensionConfig).toEqual({ AppInsightsCfgSyncPlugin: { blkCdnCfg: true } });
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
    const correlation = config as Parameters<typeof correlationIdCanIncludeCorrelationHeader>[0];
    expect(correlationIdCanIncludeCorrelationHeader(correlation, url, appHost)).toBe(included);
  });
});
