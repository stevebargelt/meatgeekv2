import { BrowserUtils } from '@azure/msal-browser';
import { ApplicationInsights } from '@microsoft/applicationinsights-web';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { bootstrap } from '../bootstrap';
import type { AppConfig } from '../config/config';
import {
  BRISKET_BOX,
  TEST_CONFIG,
  createFakeMsal,
  installFetch,
  jsonResponse,
} from '../test/fakes';
import { startRum, type RumSdkConfig } from './rum';
import { setTelemetrySink, trackEvent } from './telemetry';

// Browser RUM's page views (#787), end to end: the web app as main.tsx
// renders it (bootstrap, BrowserRouter on jsdom's real history, StrictMode),
// with the real Application Insights SDK started by startRum from the
// configuration rumSdkConfig ships. Only the SDK's HTTP sender is a fake
// (`httpXHROverride`): it records each batch the SDK would POST to ingestion.
// The clock is fake: the SDK's own timers (batching, route tracking) and
// jsdom's history events run when the test advances it.

// bootstrap starts the real MSAL instance; the provider below ignores it, and
// the pages get the fake from useMsal.
const mockMsal = createFakeMsal();
jest.mock('@azure/msal-react', () => ({
  MsalProvider: ({ children }: { children: unknown }) => children,
  useMsal: () => ({ instance: mockMsal, accounts: mockMsal.getAllAccounts(), inProgress: 'none' }),
}));

const RUM =
  'InstrumentationKey=00000000-0000-0000-0000-000000000001;' +
  'IngestionEndpoint=https://westus2-0.in.applicationinsights.azure.com/';
const CONFIG: AppConfig = { ...TEST_CONFIG, rumConnectionString: RUM };
const API = TEST_CONFIG.apiBaseUrl;
const INGESTION = 'https://westus2-0.in.applicationinsights.azure.com/';
const ORIGIN = window.location.origin;

/** One telemetry item as the SDK serialises it for ingestion. */
interface Envelope {
  tags: Record<string, string>;
  data: {
    baseType: string;
    baseData: { url?: string; duration?: string; properties?: Record<string, string> };
  };
}

/** A page view the SDK sent: its url, referrer, duration and trace (operation) id. */
interface SentPageView {
  url: string | undefined;
  refUri: string | undefined;
  duration: string | undefined;
  operationId: string;
}

/**
 * Stands in for the ingestion endpoint: records each batch the SDK POSTs. It
 * answers 200 with every item accepted, or, with `answer: false`, never
 * answers (a POST still in flight when the page goes away).
 */
function fakeIngestion({ answer = true } = {}) {
  const batches: Envelope[][] = [];
  const instances: ApplicationInsights[] = [];
  const httpXHROverride = {
    sendPOST(
      payload: { data: string | Uint8Array },
      oncomplete: (status: number, headers: Record<string, string>, response?: string) => void
    ) {
      const envelopes: Envelope[] = JSON.parse(String(payload.data));
      batches.push(envelopes);
      if (answer) {
        const count = envelopes.length;
        const body = { itemsReceived: count, itemsAccepted: count, errors: [] };
        oncomplete(200, {}, JSON.stringify(body));
      }
    },
  };
  /** startRum's loader: the real SDK with the shipped config, sending through the fake. */
  const load = async (config: RumSdkConfig) => {
    const sdk = new ApplicationInsights({
      config: {
        ...config,
        extensionConfig: {
          ...config.extensionConfig,
          AppInsightsChannelPlugin: { httpXHROverride, alwaysUseXhrOverride: true },
        },
      },
    });
    instances.push(sdk);
    return sdk;
  };
  /** Every page view the SDK has sent, in the order it sent them. */
  const pageViews = (): SentPageView[] =>
    batches
      .flat()
      .filter(envelope => envelope.data.baseType === 'PageviewData')
      .map(({ tags, data: { baseData } }) => ({
        url: baseData.url,
        refUri: baseData.properties?.['refUri'],
        duration: baseData.duration,
        operationId: tags['ai.operation.id'],
      }));
  /** Takes each SDK out of the page (its history, fetch and unload hooks), once; synchronous. */
  const unload = () => {
    for (const sdk of instances.splice(0)) {
      void sdk.unload(false);
    }
  };
  return { load, pageViews, unload };
}

type Ingestion = ReturnType<typeof fakeIngestion>;
let ingestions: Ingestion[] = [];
let api: ReturnType<typeof fakeApi>;

/** The API the pages call: a device list and no cooks. Returns the recorded requests. */
function fakeApi() {
  return installFetch(req => {
    if (req.method === 'GET' && req.url === `${API}/devices`) {
      return jsonResponse(200, { devices: [BRISKET_BOX] });
    }
    if (req.method === 'GET' && req.url.startsWith(`${API}/cooks?`)) {
      return jsonResponse(200, { cooks: [], limit: 100, hasMore: false });
    }
    return jsonResponse(404, { error: 'NOT_FOUND', message: req.url, requestId: 'r' });
  });
}

/**
 * Loads the web app at `url` as the browser does: main.tsx's bootstrap and
 * StrictMode, with RUM on and sending to `ingestion`.
 */
async function loadPage(url: string, ingestion: Ingestion) {
  window.history.replaceState(null, '', url);
  const element = await bootstrap({
    fetchConfig: async () => jsonResponse(200, CONFIG),
    startRum: config => startRum(config, ingestion.load, async () => undefined),
  });
  return render(<StrictMode>{element}</StrictMode>);
}

/** Lets the SDK's timers and jsdom's queued history events run, then its batch go. */
async function settle() {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(20_000);
  });
}

function click(name: string) {
  fireEvent.click(screen.getByRole('link', { name }));
}

// jsdom has no Beacon API; the browsers the app supports all do. The SDK
// checks for it once, at its first start, before it picks its unload sender.
beforeAll(() => {
  Object.defineProperty(window.navigator, 'sendBeacon', {
    value: () => true,
    configurable: true,
  });
});

beforeEach(() => {
  jest.useFakeTimers();
  api = fakeApi();
});

afterEach(() => {
  ingestions.forEach(ingestion => ingestion.unload());
  ingestions = [];
  setTelemetrySink(undefined);
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  jest.restoreAllMocks();
  jest.useRealTimers();
});

function newIngestion(options?: { answer?: boolean }) {
  const ingestion = fakeIngestion(options);
  ingestions.push(ingestion);
  return ingestion;
}

describe('browser RUM page views', () => {
  it('records one page view of / for a sign-in return, without the auth response', async () => {
    const ingestion = newIngestion();
    await loadPage('/#code=verify-code&state=verify-state&client_info=e30', ingestion);
    await screen.findByRole('heading', { name: 'Devices' });

    // MSAL's handleRedirectPromise takes the auth response out of the URL:
    // location.hash = "" (a popstate), then history.replaceState to "/".
    act(() => BrowserUtils.clearHash(window));
    await settle();

    expect(window.location.href).toBe(`${ORIGIN}/`);
    expect(ingestion.pageViews().map(pv => pv.url)).toEqual([`${ORIGIN}/`]);
  });

  it('records one page view per in-app navigation, each with the url it arrived at', async () => {
    const ingestion = newIngestion();
    await loadPage('/', ingestion);
    await screen.findByRole('heading', { name: 'Devices' });
    await settle();

    // No time passes between the clicks, as in the verify journey.
    click('Devices'); // the page already shown: no navigation
    click('Claim a device');
    click('Cooks');
    click('Devices');
    await settle();

    const views = ingestion.pageViews();
    expect(views.map(pv => pv.url)).toEqual([
      `${ORIGIN}/`,
      `${ORIGIN}/devices/claim`,
      `${ORIGIN}/cooks`,
      `${ORIGIN}/`,
    ]);
    // A route change refers back to the page it left, and is not timed: the
    // load's page view alone carries the navigation timing.
    expect(views.slice(1).map(pv => [pv.refUri, pv.duration])).toEqual([
      [`${ORIGIN}/`, '00:00:00.000'],
      [`${ORIGIN}/devices/claim`, '00:00:00.000'],
      [`${ORIGIN}/cooks`, '00:00:00.000'],
    ]);
  });

  it('starts a new trace at each route change, which the next page’s API calls carry', async () => {
    const ingestion = newIngestion();
    await loadPage('/', ingestion);
    await screen.findByRole('heading', { name: 'Devices' });

    click('Cooks');
    await screen.findByRole('heading', { name: 'Cooks' });
    await settle();

    const [load, cooks] = ingestion.pageViews();
    expect(cooks.url).toBe(`${ORIGIN}/cooks`);
    expect(cooks.operationId).not.toBe(load.operationId);
    const cooksCall = api.requests.find(req => req.url.startsWith(`${API}/cooks?`));
    // traceparent = 00-<trace id>-<span id>-<flags>; the SDK put its trace id there.
    expect(cooksCall?.headers.get('traceparent')?.split('-')[1]).toBe(cooks.operationId);
  });

  it('records one page view when StrictMode runs the mount effects twice', async () => {
    const ingestion = newIngestion();
    await loadPage('/cooks', ingestion);
    await screen.findByRole('heading', { name: 'Cooks' });
    await settle();

    expect(ingestion.pageViews().map(pv => pv.url)).toEqual([`${ORIGIN}/cooks`]);
  });

  it('does not send a page view again from the next page when the page left before ingestion answered', async () => {
    const first = newIngestion({ answer: false });
    const page = await loadPage('/', first);
    await screen.findByRole('heading', { name: 'Devices' });
    await settle();
    expect(first.pageViews().map(pv => pv.url)).toEqual([`${ORIGIN}/`]);

    // A full navigation (the journey's page.goto): the POST above is still in
    // flight, and this tab's sessionStorage outlives the page.
    const kept = Object.entries(window.sessionStorage);
    page.unmount();
    first.unload();
    kept.forEach(([key, value]) => window.sessionStorage.setItem(key, value));

    const next = newIngestion();
    await loadPage('/devices/claim', next);
    await screen.findByRole('heading', { name: 'Claim a device' });
    await settle();

    expect(next.pageViews().map(pv => pv.url)).toEqual([`${ORIGIN}/devices/claim`]);
  });

  it('sends what is still queued when the page goes away, with a request that outlives the page', async () => {
    // With the sessionStorage buffer off, nothing sends a queued item later:
    // it goes at unload or never. The SDK's own senders, as in the browser,
    // from the shipped config. A synchronous XHR, which a browser refuses
    // while it dismisses a page, is recorded and goes nowhere.
    const syncXhrs: string[] = [];
    jest.spyOn(XMLHttpRequest.prototype, 'open').mockImplementation(function (
      this: XMLHttpRequest,
      _method: string,
      url: string | URL,
      async?: boolean
    ) {
      if (async === false) {
        syncXhrs.push(String(url));
      }
    });
    jest.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => undefined);
    jest.spyOn(XMLHttpRequest.prototype, 'setRequestHeader').mockImplementation(() => undefined);
    let sdk: ApplicationInsights | undefined;
    const element = await bootstrap({
      fetchConfig: async () => jsonResponse(200, CONFIG),
      startRum: config =>
        startRum(
          config,
          async sdkConfig => (sdk = new ApplicationInsights({ config: sdkConfig })),
          async () => undefined
        ),
    });
    render(<StrictMode>{element}</StrictMode>);
    await screen.findByRole('heading', { name: 'Devices' });
    await settle();

    // Queued, and the batch timer has not fired: the page goes away first.
    trackEvent('queued_at_unload');
    void sdk?.unload(false);

    // The batch went by fetch keepalive. (Its body is a jsdom Blob, which
    // Node's Request cannot read, so the request is checked, not its items.)
    const toIngestion = api.fetchMock.mock.calls
      .map(([input]) => input)
      .filter(req => req.url === `${INGESTION}v2/track`);
    expect(toIngestion.map(req => [req.method, req.keepalive])).toEqual([['POST', true]]);
    expect(syncXhrs).toEqual([]);
  });
});
