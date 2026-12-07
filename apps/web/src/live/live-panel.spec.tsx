import { act, render, screen, waitFor } from '@testing-library/react';
import { ApiProvider } from '../api/api-context';
import type { Cook, Device } from '../api/client';
import {
  BRISKET_BOX,
  OFFSET,
  apiPath,
  createFakeHubs,
  deferred,
  installFetch,
  jsonResponse,
  makeCook,
  makeCookChanged,
  makeTemperature,
  recordingSink,
  trackGets,
  type FakeHubs,
  type RecordedRequest,
} from '../test/fakes';
import { createTestClient, renderPages } from '../test/render';
import type { components } from '@meatgeekv2/api-specs/types';
import { setTelemetrySink } from '../telemetry/telemetry';
import { TRACEPARENT } from '../telemetry/traceparent';
import { HubFactoryProvider } from './hub-context';
import { LivePanel } from './live-panel';

type TemperatureReading = components['schemas']['TemperatureReading'];

const COOK = makeCook({ id: 'cook-1' });
const BACKFILL = '/temperatures/current/{deviceId}';

/** Every test runs on a fake clock that starts here; nowIso() reads it. */
const T0 = new Date('2026-11-20T15:00:00.000Z');

/** Stops Date at T0 and leaves the timers real: for tests that are not about time. */
function stopTheClock() {
  jest.useFakeTimers({
    now: T0,
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'requestIdleCallback',
      'cancelIdleCallback',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  });
}

/** Fakes Date and the timers from T0: for tests about time, which advance them. */
function fakeTimers() {
  jest.useFakeTimers({ now: T0 });
}
const COMPLETED: Cook = { ...COOK, status: 'completed', endTime: '2026-11-20T23:15:00.000Z' };

interface ServerState {
  cook: Cook;
  device: Device;
  /** Answers POST /negotiate; the default is 200 with a token numbered by call. */
  negotiate?: (call: number) => Response;
  /** Answers GET /temperatures/current/{deviceId}; the default is 404 (no reading yet). */
  current?: () => Response;
  /** Answers GET /devices/{id}; the default is 200 with `device`. */
  deviceAnswer?: () => Response | Promise<Response>;
}

/** The fake API: the cook, the device, negotiate and the current reading. */
function fakeServer(server: ServerState) {
  let negotiations = 0;
  const fetch = installFetch((req: RecordedRequest) => {
    const path = apiPath(req);
    if (req.method === 'GET' && path === '/cooks/cook-1') return jsonResponse(200, server.cook);
    // The page's chart (src/cooks/cook-chart.spec.tsx tests it): not drawn here.
    if (req.method === 'GET' && path === '/cooks/cook-1/chart') {
      return jsonResponse(404, { error: 'NOT_FOUND', message: 'Cook not found' });
    }
    if (req.method === 'GET' && path === '/devices') {
      return jsonResponse(200, { devices: [server.device] });
    }
    if (req.method === 'GET' && path === `/devices/${server.device.id}`) {
      return server.deviceAnswer ? server.deviceAnswer() : jsonResponse(200, server.device);
    }
    if (req.method === 'POST' && path === '/negotiate') {
      negotiations += 1;
      return server.negotiate
        ? server.negotiate(negotiations)
        : jsonResponse(200, {
            url: 'https://mg.service.signalr.net/client/?hub=temperatureHub',
            accessToken: `tok-${negotiations}`,
          });
    }
    if (req.method === 'GET' && path === `/temperatures/current/${server.device.id}`) {
      return server.current
        ? server.current()
        : jsonResponse(404, { error: 'NO_READINGS', message: 'No reading', requestId: 'r-404' });
    }
    return jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'unexpected' });
  });
  const count = (method: string, path: string) =>
    fetch.requests.filter(r => r.method === method && apiPath(r) === path).length;
  return {
    ...fetch,
    negotiations: () => count('POST', '/negotiate'),
    backfills: () => count('GET', `/temperatures/current/${server.device.id}`),
    cookReads: () => count('GET', '/cooks/cook-1'),
  };
}

function panel(): HTMLElement {
  return screen.getByTestId('cook-live-panel');
}

function state(): string | null {
  return panel().getAttribute('data-state');
}

function badge(): string | null {
  return screen.getByTestId('live-badge').textContent;
}

function channel(name: string): string | null | undefined {
  return panel().querySelector(`[data-channel="${name}"] dd`)?.textContent;
}

function device(configuration?: Device['configuration']): Device {
  return { ...BRISKET_BOX, configuration };
}

/** What GET /devices/{id} says when IoT Hub reports the Device connected or not. */
const ONLINE: Device['liveness'] = { state: 'online', latestReadingAt: null };
const OFFLINE: Device['liveness'] = { state: 'offline', latestReadingAt: null };

/**
 * Renders /cooks/cook-1 and waits until its first hub connection has started.
 * `gets` holds the answer to each GET the page sent (see trackGets).
 */
async function openCook(server: ServerState, hubs: FakeHubs = createFakeHubs()) {
  const api = fakeServer(server);
  const { client, gets } = trackGets(createTestClient());
  const view = renderPages('/cooks/cook-1', { createHub: hubs.createHub, client });
  await waitFor(() => expect(hubs.hubs.length).toBeGreaterThan(0));
  await waitFor(() => expect(hubs.latest().start).toHaveBeenCalled());
  return { api, hubs, view, gets };
}

function push(hubs: FakeHubs, reading: Partial<TemperatureReading> = {}) {
  act(() => hubs.latest().emit('temperature', makeTemperature(reading)));
}

/** The fake clock's now, plus `offsetMs`, as an ISO timestamp. */
const nowIso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

describe('live cook panel', () => {
  beforeEach(stopTheClock);
  afterEach(() => jest.useRealTimers());

  it('shows Status unknown and the first-reading note until the first reading, then Live with the pushed values of the cook device only', async () => {
    const { api, hubs } = await openCook({ cook: COOK, device: device() });

    await waitFor(() => expect(state()).toBe('unknown'));
    expect(panel().textContent).toContain('Waiting for the first reading…');
    expect(panel().textContent).toContain('up to about 20 s');
    expect(channel('smoker')).toBe('—');
    expect(screen.getByTestId('live-reading-time').textContent).toBe('No reading yet');
    // The connection was negotiated once and backfilled once (404: no reading yet).
    await waitFor(() => expect(api.backfills()).toBe(1));
    expect(api.negotiations()).toBe(1);
    expect(hubs.latest().info.accessToken).toBe('tok-1');

    push(hubs, { deviceId: OFFSET.id, timestamp: nowIso(), smokerTemp: 999 });
    expect(state()).toBe('unknown');
    expect(channel('smoker')).toBe('—');

    push(hubs, { timestamp: nowIso(), smokerTemp: 225.04, food1Temp: 150, food3Temp: 98.6 });
    expect(state()).toBe('live');
    expect(badge()).toBe('Live · last Reading 0 s ago');
    expect(channel('smoker')).toBe('225 °F');
    expect(channel('food1')).toBe('150 °F');
    expect(channel('food2')).toBe('—');
    expect(channel('food3')).toBe('98.6 °F');
    expect(channel('food4')).toBe('—');
    expect(panel().textContent).not.toContain('Waiting for the first reading');

    push(hubs, { timestamp: nowIso(), smokerTemp: 231 });
    expect(channel('smoker')).toBe('231 °F');
    expect(channel('food1')).toBe('150 °F');
  });

  it("shows readings in a celsius device's unit", async () => {
    const { hubs } = await openCook({
      cook: COOK,
      device: device({ temperatureUnit: 'celsius' }),
    });
    await waitFor(() => expect(state()).toBe('unknown'));
    // The device answer can land after the hub starts; wait for the unit.
    push(hubs, { timestamp: nowIso(), smokerTemp: 212, food1Temp: 32 });
    await waitFor(() => expect(channel('smoker')).toBe('100 °C'));
    expect(channel('food1')).toBe('0 °C');
  });

  it("shows no temperature until the device's unit has loaded, then the reading in °C (#649)", async () => {
    const celsius = device({ temperatureUnit: 'celsius' });
    const held = deferred<Response>();
    const { hubs } = await openCook({
      cook: COOK,
      device: celsius,
      deviceAnswer: () => held.promise,
    });
    await waitFor(() => expect(state()).toBe('unknown'));

    push(hubs, { timestamp: nowIso(), smokerTemp: 212, food1Temp: 32 });
    expect(state()).toBe('live');
    expect(channel('smoker')).toBe('—');
    expect(channel('food1')).toBe('—');
    expect(panel().textContent).not.toContain('°F');

    await act(async () => held.resolve(jsonResponse(200, celsius)));
    await waitFor(() => expect(channel('smoker')).toBe('100 °C'));
    expect(channel('food1')).toBe('0 °C');
    expect(screen.queryByText(/could not be read/)).toBeNull();
  });

  it("says why there is no temperature when the device's read throws (#649)", async () => {
    const { hubs } = await openCook({
      cook: COOK,
      device: device(),
      deviceAnswer: () => Promise.reject(new TypeError('Failed to fetch')),
    });
    expect(
      await screen.findByText("Readings are not shown: this cook's Device could not be read.")
    ).toBeTruthy();
    push(hubs, { timestamp: nowIso(), smokerTemp: 225 });
    expect(channel('smoker')).toBe('—');
  });

  it.each([
    ['answers', () => jsonResponse(200, device({ temperatureUnit: 'celsius' }))],
    ['fails', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])(
    "a device read that %s after the panel moved to another cook's device is not used (#649)",
    async (_, late: () => Response | Promise<Response>) => {
      const OTHER = makeCook({ id: 'cook-2', deviceId: OFFSET.id });
      const held = deferred<void>();
      installFetch(req => {
        const path = apiPath(req);
        if (path === `/devices/${BRISKET_BOX.id}`) return held.promise.then(late);
        if (path === `/devices/${OFFSET.id}`) return jsonResponse(200, OFFSET);
        if (path.startsWith('/temperatures/current/')) {
          return jsonResponse(404, { error: 'NO_READINGS', message: 'No reading' });
        }
        if (req.method === 'POST' && path === '/negotiate') {
          return jsonResponse(200, {
            url: 'https://mg.service.signalr.net/client/',
            accessToken: 't',
          });
        }
        return jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'unexpected' });
      });
      const hubs = createFakeHubs();
      const client = createTestClient();
      const panelFor = (cook: Cook) => (
        <ApiProvider client={client}>
          <HubFactoryProvider createHub={hubs.createHub}>
            <LivePanel cook={cook} onCookStopped={jest.fn()} onCookChanged={jest.fn()} />
          </HubFactoryProvider>
        </ApiProvider>
      );
      const view = render(panelFor(COOK));
      await waitFor(() => expect(hubs.latest().start).toHaveBeenCalled());

      view.rerender(panelFor(OTHER));
      await waitFor(() => expect(hubs.hubs.length).toBe(2));
      await waitFor(() => expect(hubs.latest().start).toHaveBeenCalled());
      push(hubs, { deviceId: OFFSET.id, timestamp: nowIso(), smokerTemp: 212 });
      await waitFor(() => expect(channel('smoker')).toBe('212 °F'));

      await act(async () => {
        held.resolve();
        await held.promise;
      });
      await act(async () => {});
      expect(channel('smoker')).toBe('212 °F');
      expect(screen.queryByText(/could not be read/)).toBeNull();
    }
  );

  it("shows no temperature, and says why, when the device's unit cannot be read (#649)", async () => {
    const { hubs } = await openCook({
      cook: COOK,
      device: device(),
      deviceAnswer: () =>
        jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'down', requestId: 'r' }),
    });
    expect(
      await screen.findByText("Readings are not shown: this cook's Device could not be read.")
    ).toBeTruthy();

    push(hubs, { timestamp: nowIso(), smokerTemp: 225 });
    expect(state()).toBe('live');
    expect(channel('smoker')).toBe('—');
    expect(panel().textContent).not.toMatch(/°[FC]/);
  });

  it('shows the reading time and its age, updated every second', async () => {
    fakeTimers();
    const { hubs } = await openCook({ cook: COOK, device: device({ pollingInterval: 10 }) });
    await waitFor(() => expect(state()).toBe('unknown'));

    const readingAt = nowIso(-12_000);
    push(hubs, { timestamp: readingAt });
    act(() => jest.advanceTimersByTime(1000));
    const time = screen.getByTestId('live-reading-time').textContent ?? '';
    expect(time).toContain(new Date(readingAt).toLocaleString());
    expect(time).toMatch(/\(1[34] s ago\)$/);
    const before = time;
    act(() => jest.advanceTimersByTime(1000));
    expect(screen.getByTestId('live-reading-time').textContent).not.toBe(before);
  });

  it('is no longer Live once the reading is older than 3 × the device pollingInterval', async () => {
    fakeTimers();
    const { hubs, gets } = await openCook({
      cook: COOK,
      device: { ...device({ pollingInterval: 10 }), liveness: ONLINE },
    });
    await waitFor(() => expect(state()).toBe('online'));
    // Wait until the panel has applied GET /devices/{id}, so the 10 s interval is in effect.
    await waitFor(() => expect(gets('/devices/{id}')).not.toHaveLength(0));
    await act(async () => {
      await Promise.all(gets('/devices/{id}'));
    });

    push(hubs, { timestamp: nowIso() });
    expect(state()).toBe('live');

    act(() => jest.advanceTimersByTime(29_000));
    expect(state()).toBe('live');
    act(() => jest.advanceTimersByTime(2_000));
    expect(state()).toBe('online');
    expect(badge()).toMatch(/^Online · last Reading 3[01] s ago$/);

    // A new reading makes it live again.
    push(hubs, { timestamp: nowIso() });
    expect(state()).toBe('live');
  });

  it('uses a 30 s polling interval (Live for 90 s) when the device sets none', async () => {
    fakeTimers();
    const { hubs } = await openCook({ cook: COOK, device: device() });
    await waitFor(() => expect(state()).toBe('unknown'));

    push(hubs, { timestamp: nowIso() });
    act(() => jest.advanceTimersByTime(89_000));
    expect(state()).toBe('live');
    act(() => jest.advanceTimersByTime(2_000));
    expect(state()).toBe('unknown');
    act(() => jest.advanceTimersByTime(9_000));
    expect(badge()).toMatch(/^Status unknown · last Reading 1 min (39|40) s ago$/);
  });

  it.each([
    ['online', ONLINE, 'Online · no Readings yet'],
    ['offline', OFFLINE, 'Offline · no Readings yet'],
    ['unknown', undefined, 'Status unknown'],
    // The API judged it Live, but no Reading is on screen: not Live here.
    ['unknown', { state: 'live' as const, latestReadingAt: null }, 'Status unknown'],
  ])(
    'with no reading yet is %s, as GET /devices/{id} says (#297)',
    async (expected, liveness, words) => {
      await openCook({ cook: COOK, device: { ...device(), liveness } });
      await waitFor(() => expect(state()).toBe(expected));
      expect(badge()).toBe(words);
      expect(panel().textContent).toContain('Waiting for the first reading…');
    }
  );

  it('while not Live reads the Device again every 30 s, and not while Live (#297)', async () => {
    fakeTimers();
    const server: ServerState = {
      cook: COOK,
      device: { ...device({ pollingInterval: 10 }), liveness: ONLINE },
    };
    const { hubs, gets } = await openCook(server);
    await waitFor(() => expect(state()).toBe('online'));
    await waitFor(() => expect(gets('/devices/{id}')).toHaveLength(1));

    push(hubs, { timestamp: nowIso() });
    expect(state()).toBe('live');
    act(() => jest.advanceTimersByTime(30_000));
    expect(state()).toBe('live');
    expect(gets('/devices/{id}')).toHaveLength(1);

    // At 31 s the Reading is older than 3 × 10 s: the Device is read again at once.
    server.device = { ...server.device, liveness: OFFLINE };
    act(() => jest.advanceTimersByTime(1_000));
    expect(gets('/devices/{id}')).toHaveLength(2);
    await act(async () => {
      await gets('/devices/{id}')[1];
    });
    expect(state()).toBe('offline');
    expect(badge()).toMatch(/^Offline · last Reading 3[12] s ago$/);
    expect(channel('smoker')).toBe('225 °F');

    server.device = { ...server.device, liveness: ONLINE };
    act(() => jest.advanceTimersByTime(29_000));
    expect(gets('/devices/{id}')).toHaveLength(2);
    act(() => jest.advanceTimersByTime(1_000));
    expect(gets('/devices/{id}')).toHaveLength(3);
    await act(async () => {
      await gets('/devices/{id}')[2];
    });
    expect(state()).toBe('online');

    // A read again that fails keeps the Device the panel has.
    server.deviceAnswer = () => Promise.reject(new TypeError('Failed to fetch'));
    act(() => jest.advanceTimersByTime(30_000));
    expect(gets('/devices/{id}')).toHaveLength(4);
    await act(async () => {
      await gets('/devices/{id}')[3].catch(() => undefined);
    });
    expect(state()).toBe('online');
    expect(channel('smoker')).toBe('225 °F');
    expect(screen.queryByText(/could not be read/)).toBeNull();
  });

  it('reads the Device again as soon as it stops being Live, even within 30 s of the last read (#297)', async () => {
    fakeTimers();
    const { hubs, gets } = await openCook({
      cook: COOK,
      device: { ...device({ pollingInterval: 5 }), liveness: ONLINE },
    });
    await waitFor(() => expect(gets('/devices/{id}')).toHaveLength(1));

    push(hubs, { timestamp: nowIso() });
    act(() => jest.advanceTimersByTime(15_000));
    expect(state()).toBe('live');
    expect(gets('/devices/{id}')).toHaveLength(1);

    // At 16 s the Reading is older than 3 × 5 s, 16 s after the first read.
    act(() => jest.advanceTimersByTime(1_000));
    expect(gets('/devices/{id}')).toHaveLength(2);
  });

  it("moving to another cook's Device shows no temperature until it is read, and says so when that read fails", async () => {
    const OTHER = makeCook({ id: 'cook-2', deviceId: OFFSET.id });
    const other = deferred<Response>();
    installFetch(req => {
      const path = apiPath(req);
      if (path === `/devices/${BRISKET_BOX.id}`) return jsonResponse(200, device());
      if (path === `/devices/${OFFSET.id}`) return other.promise;
      if (path.startsWith('/temperatures/current/')) {
        return jsonResponse(404, { error: 'NO_READINGS', message: 'No reading' });
      }
      if (req.method === 'POST' && path === '/negotiate') {
        return jsonResponse(200, {
          url: 'https://mg.service.signalr.net/client/',
          accessToken: 't',
        });
      }
      return jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'unexpected' });
    });
    const hubs = createFakeHubs();
    const client = createTestClient();
    const panelFor = (cook: Cook) => (
      <ApiProvider client={client}>
        <HubFactoryProvider createHub={hubs.createHub}>
          <LivePanel cook={cook} onCookStopped={jest.fn()} onCookChanged={jest.fn()} />
        </HubFactoryProvider>
      </ApiProvider>
    );
    const view = render(panelFor(COOK));
    await waitFor(() => expect(hubs.latest().start).toHaveBeenCalled());
    push(hubs, { timestamp: nowIso(), smokerTemp: 225 });
    await waitFor(() => expect(channel('smoker')).toBe('225 °F'));

    view.rerender(panelFor(OTHER));
    await waitFor(() => expect(hubs.hubs.length).toBe(2));
    expect(channel('smoker')).toBe('—');

    await act(async () => {
      other.reject(new TypeError('Failed to fetch'));
      await other.promise.catch(() => undefined);
    });
    expect(
      await screen.findByText("Readings are not shown: this cook's Device could not be read.")
    ).toBeTruthy();
  });

  it('shows "Reconnecting…" during an automatic reconnect, then live again after a backfill', async () => {
    const reading = { timestamp: nowIso(), smokerTemp: 225 };
    let current: TemperatureReading | undefined;
    const { api, hubs } = await openCook({
      cook: COOK,
      device: device(),
      current: () =>
        current ? jsonResponse(200, current) : jsonResponse(404, { error: 'NO_READINGS' }),
    });
    await waitFor(() => expect(api.backfills()).toBe(1));
    push(hubs, reading);
    expect(state()).toBe('live');

    act(() => hubs.latest().reconnecting());
    expect(state()).toBe('reconnecting');
    expect(badge()).toBe('Reconnecting…');
    expect(channel('smoker')).toBe('225 °F');

    current = { deviceId: BRISKET_BOX.id, timestamp: nowIso(1), smokerTemp: 240 };
    act(() => hubs.latest().reconnected());
    await waitFor(() => expect(channel('smoker')).toBe('240 °F'));
    expect(api.backfills()).toBe(2);
    expect(state()).toBe('live');
    expect(api.negotiations()).toBe(1);
  });

  it('shows the backfilled reading on connect, and an older backfill never replaces a newer push', async () => {
    let current: TemperatureReading = {
      deviceId: BRISKET_BOX.id,
      timestamp: nowIso(),
      smokerTemp: 210,
      food2Temp: 120,
    };
    const { api, hubs, gets } = await openCook({
      cook: COOK,
      device: device(),
      current: () => jsonResponse(200, current),
    });
    await waitFor(() => expect(channel('smoker')).toBe('210 °F'));
    expect(channel('food2')).toBe('120 °F');
    expect(state()).toBe('live');

    push(hubs, { timestamp: nowIso(5_000), smokerTemp: 215 });
    current = { ...current, smokerTemp: 1 };
    act(() => hubs.latest().reconnected());
    // The reconnect sent the second backfill. Wait until the panel has applied its answer.
    expect(gets(BACKFILL)).toHaveLength(2);
    let answer: unknown;
    await act(async () => {
      answer = await gets(BACKFILL)[1];
    });
    expect(answer).toMatchObject({ data: { smokerTemp: 1 } });
    expect(api.backfills()).toBe(2);
    expect(channel('smoker')).toBe('215 °F');
  });

  it('after a close negotiates again and starts a new connection', async () => {
    fakeTimers();
    const { api, hubs } = await openCook({ cook: COOK, device: device() });
    await waitFor(() => expect(state()).toBe('unknown'));
    const first = hubs.latest();

    act(() => first.close());
    expect(state()).toBe('reconnecting');
    expect(badge()).toBe('Reconnecting…');

    await act(async () => {
      await jest.advanceTimersByTimeAsync(2_000);
    });
    await waitFor(() => expect(hubs.hubs).toHaveLength(2));
    expect(api.negotiations()).toBe(2);
    expect(hubs.latest().info.accessToken).toBe('tok-2');
    await waitFor(() => expect(hubs.latest().start).toHaveBeenCalled());
    await waitFor(() => expect(state()).toBe('unknown'));
    await waitFor(() => expect(api.backfills()).toBe(2));
  });

  it('sends a traceparent on POST /negotiate, a new trace on each negotiate', async () => {
    fakeTimers();
    const { api, hubs } = await openCook({ cook: COOK, device: device() });
    act(() => hubs.latest().close());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2_000);
    });
    await waitFor(() => expect(api.negotiations()).toBe(2));

    const traceparents = api.requests
      .filter(r => r.method === 'POST' && apiPath(r) === '/negotiate')
      .map(r => r.headers.get('traceparent') ?? '');
    for (const traceparent of traceparents) {
      expect(traceparent).toMatch(TRACEPARENT);
    }
    expect(new Set(traceparents.map(t => t.split('-')[1])).size).toBe(2);
  });

  it('retries a 503 or 429 from negotiate, and connects when it succeeds', async () => {
    fakeTimers();
    const hubs = createFakeHubs();
    const api = fakeServer({
      cook: COOK,
      device: device(),
      negotiate: call =>
        call === 1
          ? jsonResponse(503, { error: 'SIGNALR_UNAVAILABLE', message: 'down' })
          : call === 2
            ? jsonResponse(429, { error: 'TOO_MANY_REQUESTS', message: 'slow down' })
            : jsonResponse(200, {
                url: 'https://mg.service.signalr.net/client/',
                accessToken: 't',
              }),
    });
    renderPages('/cooks/cook-1', { createHub: hubs.createHub });
    await waitFor(() => expect(api.negotiations()).toBe(1));
    await waitFor(() => expect(badge()).toBe('Reconnecting…'));
    expect(state()).toBe('reconnecting');

    await act(async () => {
      await jest.advanceTimersByTimeAsync(2_000);
    });
    await waitFor(() => expect(api.negotiations()).toBe(2));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5_000);
    });
    await waitFor(() => expect(api.negotiations()).toBe(3));
    await waitFor(() => expect(state()).toBe('unknown'));
    expect(hubs.hubs).toHaveLength(1);
  });

  it('shows "Sign in again" on a 401 from negotiate and stops retrying', async () => {
    fakeTimers();
    const hubs = createFakeHubs();
    const api = fakeServer({
      cook: COOK,
      device: device(),
      negotiate: () => jsonResponse(401, { error: 'UNAUTHENTICATED', reason: 'NO_PRINCIPAL' }),
    });
    renderPages('/cooks/cook-1', { createHub: hubs.createHub });
    await waitFor(() => expect(badge()).toBe('Sign in again'));
    expect(state()).toBe('signed-out');
    expect(panel().textContent).toContain('Sign out and sign in again');
    // The first-reading note is only for a connected panel.
    expect(panel().textContent).not.toContain('Waiting for the first reading');

    await act(async () => {
      await jest.advanceTimersByTimeAsync(120_000);
    });
    expect(api.negotiations()).toBe(1);
    expect(hubs.hubs).toHaveLength(0);
  });

  it('on cook_stopped for this cook stops the connection, re-reads the cook and removes the panel', async () => {
    const server: ServerState = { cook: COOK, device: device() };
    const { api, hubs } = await openCook(server);
    await waitFor(() => expect(state()).toBe('unknown'));
    const hub = hubs.latest();
    expect(api.cookReads()).toBe(1);

    const envelope = {
      type: 'cook_stopped' as const,
      timestamp: nowIso(),
      messageId: '6c0f8a43-8d9b-4f4f-9d3e-2b1d7a1f0c11',
      deviceId: BRISKET_BOX.id,
      userId: COOK.userId,
      correlation: { id: 'req-1' },
    };
    // Another cook's stop is ignored, as is cook_started.
    act(() => hub.emit('cook_stopped', { ...envelope, payload: { ...COMPLETED, id: 'cook-2' } }));
    act(() =>
      hub.emit('cook_started', {
        ...envelope,
        type: 'cook_started',
        cookId: 'cook-3',
        payload: { ...COOK, id: 'cook-3' },
      })
    );
    expect(hub.stop).not.toHaveBeenCalled();
    expect(api.cookReads()).toBe(1);

    server.cook = COMPLETED;
    act(() => hub.emit('cook_stopped', { ...envelope, payload: COMPLETED }));
    expect(hub.stop).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId('cook-live-panel')).toBeNull());
    expect(api.cookReads()).toBe(2);
    const status = screen.getByText('Status', { selector: 'dt' }).nextElementSibling;
    expect(status?.textContent).toBe('completed');
    expect(screen.queryByRole('button', { name: 'Stop cook' })).toBeNull();
  });

  describe('Reading-to-screen latency', () => {
    afterEach(() => setTelemetrySink(undefined));

    it('records Device timestamp to render for each pushed Reading it shows', async () => {
      const { sink, metrics } = recordingSink();
      setTelemetrySink(sink);
      const { hubs } = await openCook({ cook: COOK, device: device() });
      await waitFor(() => expect(state()).toBe('unknown'));

      push(hubs, { timestamp: nowIso(-2_500), smokerTemp: 225 });
      push(hubs, { timestamp: nowIso(-800), smokerTemp: 226 });

      expect(channel('smoker')).toBe('226 °F');
      expect(metrics).toEqual([
        { name: 'reading_to_screen_ms', value: 2_500, properties: { deviceId: BRISKET_BOX.id } },
        { name: 'reading_to_screen_ms', value: 800, properties: { deviceId: BRISKET_BOX.id } },
      ]);
    });

    it('records nothing for a backfill, another Device, or a push older than the one shown', async () => {
      const { sink, metrics } = recordingSink();
      setTelemetrySink(sink);
      const { hubs } = await openCook({
        cook: COOK,
        device: device(),
        current: () => jsonResponse(200, makeTemperature({ timestamp: nowIso(-1_000) })),
      });
      await waitFor(() => expect(state()).toBe('live'));

      push(hubs, { deviceId: OFFSET.id, timestamp: nowIso(), smokerTemp: 999 });
      push(hubs, { timestamp: nowIso(-60_000), smokerTemp: 1 });

      expect(channel('smoker')).toBe('225 °F');
      expect(metrics).toEqual([]);
    });
  });

  it('passes each temperature message it accepts to onReading, and no other', async () => {
    fakeServer({ cook: COOK, device: device() });
    const hubs = createFakeHubs();
    const onReading = jest.fn();
    render(
      <ApiProvider client={createTestClient()}>
        <HubFactoryProvider createHub={hubs.createHub}>
          <LivePanel
            cook={COOK}
            onCookStopped={jest.fn()}
            onCookChanged={jest.fn()}
            onReading={onReading}
          />
        </HubFactoryProvider>
      </ApiProvider>
    );
    await waitFor(() => expect(hubs.latest().start).toHaveBeenCalled());
    await waitFor(() => expect(state()).toBe('unknown'));

    push(hubs, { deviceId: OFFSET.id, timestamp: nowIso(), smokerTemp: 999 });
    expect(onReading).not.toHaveBeenCalled();

    const first = makeTemperature({ timestamp: nowIso(), smokerTemp: 226 });
    const second = makeTemperature({ timestamp: nowIso(1000), smokerTemp: 227 });
    act(() => hubs.latest().emit('temperature', first));
    act(() => hubs.latest().emit('temperature', second));
    expect(onReading.mock.calls).toEqual([[first], [second]]);
    // The backfill (GET /temperatures/current) is not a pushed message.
    expect(channel('smoker')).toBe('227 °F');
  });

  it("a backfill that answers after the panel moved to another cook's device is not shown", async () => {
    const OTHER = makeCook({ id: 'cook-2', deviceId: OFFSET.id });
    const late = deferred<Response>();
    // GET /temperatures/current/{deviceId} (BRISKET_BOX's answers late, OFFSET
    // has no reading yet), GET /devices/{deviceId} and POST /negotiate.
    const api = installFetch(req => {
      const path = apiPath(req);
      if (path === `/temperatures/current/${BRISKET_BOX.id}`) return late.promise;
      if (path === `/temperatures/current/${OFFSET.id}`) {
        return jsonResponse(404, { error: 'NO_READINGS', message: 'No reading' });
      }
      if (path === `/devices/${BRISKET_BOX.id}`) return jsonResponse(200, device());
      if (path === `/devices/${OFFSET.id}`) return jsonResponse(200, OFFSET);
      if (req.method === 'POST' && path === '/negotiate') {
        return jsonResponse(200, {
          url: 'https://mg.service.signalr.net/client/',
          accessToken: 't',
        });
      }
      return jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'unexpected' });
    });
    const backfillsOf = (id: string) =>
      api.requests.filter(r => apiPath(r) === `/temperatures/current/${id}`).length;
    const hubs = createFakeHubs();
    const { client, gets } = trackGets(createTestClient());
    const panelFor = (cook: Cook) => (
      <ApiProvider client={client}>
        <HubFactoryProvider createHub={hubs.createHub}>
          <LivePanel cook={cook} onCookStopped={jest.fn()} onCookChanged={jest.fn()} />
        </HubFactoryProvider>
      </ApiProvider>
    );
    const view = render(panelFor(COOK));
    await waitFor(() => expect(backfillsOf(BRISKET_BOX.id)).toBe(1));

    view.rerender(panelFor(OTHER));
    expect(hubs.hubs[0].stop).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(backfillsOf(OFFSET.id)).toBe(1));
    await waitFor(() => expect(state()).toBe('unknown'));

    late.resolve(
      jsonResponse(200, { deviceId: BRISKET_BOX.id, timestamp: nowIso(), smokerTemp: 999 })
    );
    let answer: unknown;
    await act(async () => {
      answer = await gets(BACKFILL)[0];
    });
    expect(answer).toMatchObject({ data: { smokerTemp: 999 } });
    expect(channel('smoker')).toBe('—');
    expect(state()).toBe('unknown');
  });

  it('after unmount, messages from the fake hub reach neither the panel nor its callbacks', async () => {
    fakeTimers();
    const api = fakeServer({ cook: COOK, device: device() });
    const hubs = createFakeHubs();
    const onReading = jest.fn();
    const onCookStopped = jest.fn();
    const onCookChanged = jest.fn();
    const { client, gets } = trackGets(createTestClient());
    const view = render(
      <ApiProvider client={client}>
        <HubFactoryProvider createHub={hubs.createHub}>
          <LivePanel
            cook={COOK}
            onCookStopped={onCookStopped}
            onCookChanged={onCookChanged}
            onReading={onReading}
          />
        </HubFactoryProvider>
      </ApiProvider>
    );
    await waitFor(() => expect(state()).toBe('unknown'));
    await waitFor(() => expect(api.backfills()).toBe(1));
    const hub = hubs.latest();

    view.unmount();
    expect(hub.stop).toHaveBeenCalledTimes(1);
    act(() => {
      hub.reconnecting();
      hub.emit('temperature', makeTemperature({ timestamp: nowIso(), smokerTemp: 230 }));
      hub.emit('cook_stopped', {
        type: 'cook_stopped',
        timestamp: nowIso(),
        messageId: '6c0f8a43-8d9b-4f4f-9d3e-2b1d7a1f0c11',
        deviceId: BRISKET_BOX.id,
        userId: COOK.userId,
        correlation: { id: 'req-1' },
        payload: COMPLETED,
      });
      hub.emit('cook_changed', makeCookChanged(COOK));
      hub.reconnected();
      hub.close();
    });

    expect(onReading).not.toHaveBeenCalled();
    expect(onCookStopped).not.toHaveBeenCalled();
    expect(onCookChanged).not.toHaveBeenCalled();
    expect(hub.stop).toHaveBeenCalledTimes(1);
    // reconnected would send a backfill GET at once, and close would set a
    // timer to negotiate again: neither happened, even after a minute.
    expect(gets(BACKFILL)).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(0);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });
    expect(api.backfills()).toBe(1);
    expect(api.negotiations()).toBe(1);
    expect(hubs.hubs).toHaveLength(1);
  });

  it('unmount stops the connection and leaves no timers running', async () => {
    fakeTimers();
    const { hubs, view } = await openCook({ cook: COOK, device: device() });
    await waitFor(() => expect(state()).toBe('unknown'));
    const hub = hubs.latest();

    view.unmount();
    expect(hub.stop).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('unmount while waiting to negotiate again cancels the retry', async () => {
    fakeTimers();
    const { api, hubs, view } = await openCook({ cook: COOK, device: device() });
    await waitFor(() => expect(state()).toBe('unknown'));
    act(() => hubs.latest().close());
    expect(badge()).toBe('Reconnecting…');

    view.unmount();
    expect(jest.getTimerCount()).toBe(0);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });
    expect(api.negotiations()).toBe(1);
  });
});
