import type { IPublicClientApplication } from '@azure/msal-browser';
import { MsalProvider } from '@azure/msal-react';
import type { ReactElement } from 'react';
import { BrowserRouter } from 'react-router-dom';
import { App } from './app/app';
import { ConfigErrorPage, NotConfiguredPage } from './app/status-pages';
import { createMsalInstance, restoreActiveAccount } from './auth/msal';
import { loadConfig, type AppConfig } from './config/config';
import { RoutePageViews } from './telemetry/route-page-views';
import { startRum as startBrowserRum } from './telemetry/rum';

export interface BootstrapDeps {
  fetchConfig?: typeof fetch;
  createMsal?: (config: AppConfig) => IPublicClientApplication;
  startRum?: (config: AppConfig) => Promise<boolean>;
}

/**
 * Loads /config.json and decides what to render before anything renders:
 * a config error, the "not configured" page while clientId is empty, or the
 * app inside MSAL and the router. Browser RUM starts (when config.json names
 * it) before anything else, so its fetch tracking sees every API call; the
 * router tells it each page it arrives at.
 */
export async function bootstrap({
  fetchConfig,
  createMsal = createMsalInstance,
  startRum = startBrowserRum,
}: BootstrapDeps = {}): Promise<ReactElement> {
  const result = await loadConfig(fetchConfig);
  if (result.kind === 'invalid') {
    return <ConfigErrorPage problems={result.problems} />;
  }
  await startRum(result.config);
  if (result.kind === 'not-configured') {
    return <NotConfiguredPage />;
  }

  let instance: IPublicClientApplication;
  try {
    instance = createMsal(result.config);
    await instance.initialize();
    restoreActiveAccount(instance);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return <ConfigErrorPage problems={[`Sign-in could not start: ${message}`]} />;
  }

  return (
    <MsalProvider instance={instance}>
      <BrowserRouter>
        <RoutePageViews />
        <App config={result.config} />
      </BrowserRouter>
    </MsalProvider>
  );
}
