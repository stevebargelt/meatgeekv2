import { act, render, screen, waitFor } from '@testing-library/react';
import type { components } from '@meatgeekv2/api-specs/types';
import { ApiProvider } from '../api/api-context';
import type { Device } from '../api/client';
import {
  BRISKET_BOX,
  OFFSET,
  apiPath,
  deferred,
  installFetch,
  jsonResponse,
  makeTemperature,
  trackGets,
  type RecordedRequest,
} from '../test/fakes';
import { createTestClient } from '../test/render';
import type { ConnectionStatus } from './live-connection';
import { LivePanel } from './live-panel';

type TemperatureReading = components['schemas']['TemperatureReading'];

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
/** Answers GET /devices/{id} for `device`, by default with `device`. */
interface DeviceServer {
  device: Device;
  deviceAnswer?: () => Response | Promise<Response>;
}

function fakeDevice(server: DeviceServer) {
  return installFetch((req: RecordedRequest) => {
    if (req.method === 'GET' && apiPath(req) === `/devices/${server.device.id}`) {
      return server.deviceAnswer ? server.deviceAnswer() : jsonResponse(200, server.device);
    }
    return jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'unexpected' });
  });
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

interface PanelProps {
  deviceId: string;
  reading: TemperatureReading | undefined;
  status: ConnectionStatus;
}

/**
 * Renders the panel for BRISKET_BOX as useOpenCook would hand it its parts:
 * no Reading yet, connected. `update` hands it new ones, `push` a new latest
 * Reading. `gets` holds the answer to each GET it sent (see trackGets).
 */
function openPanel(server: DeviceServer, initial: Partial<PanelProps> = {}) {
  fakeDevice(server);
  const { client, gets } = trackGets(createTestClient());
  let props: PanelProps = {
    deviceId: server.device.id,
    reading: undefined,
    status: 'connected',
    ...initial,
  };
  const ui = () => (
    <ApiProvider client={client}>
      <LivePanel {...props} />
    </ApiProvider>
  );
  const view = render(ui());
  const update = (next: Partial<PanelProps>) => {
    props = { ...props, ...next };
    view.rerender(ui());
  };
  const push = (reading: Partial<TemperatureReading> = {}) =>
    update({ reading: makeTemperature(reading) });
  /** Waits, inside act, until the panel has applied every GET /devices/{id} answer so far. */
  const deviceRead = () =>
    act(async () => {
      await Promise.all(gets('/devices/{id}').map(answer => answer.catch(() => undefined)));
    });
  return { view, gets, update, push, deviceRead };
}

/** The fake clock's now, plus `offsetMs`, as an ISO timestamp. */
const nowIso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

// The connection, the backfill, which Device's Readings count and the
// reading-to-screen metric belong to useOpenCook: src/cooks/use-open-cook.spec.tsx.
describe('live cook panel', () => {
  beforeEach(stopTheClock);
  afterEach(() => jest.useRealTimers());

  it('shows Status unknown and the first-reading note until the first reading, then Live with its values', async () => {
    const { push, deviceRead } = openPanel({ device: device() });

    await deviceRead();
    expect(state()).toBe('unknown');
    expect(panel().textContent).toContain('Waiting for the first reading…');
    expect(panel().textContent).toContain('up to about 20 s');
    expect(channel('smoker')).toBe('—');
    expect(screen.getByTestId('live-reading-time').textContent).toBe('No reading yet');

    push({ timestamp: nowIso(), smokerTemp: 225.04, food1Temp: 150, food3Temp: 98.6 });
    expect(state()).toBe('live');
    expect(badge()).toBe('Live · last Reading 0 s ago');
    expect(screen.getByTestId('live-badge').className).toBe('badge badge-live');
    expect(screen.getByRole('heading').textContent).toBe(
      'Live readings Live · last Reading 0 s ago'
    );
    expect(panel().textContent).not.toContain('sign in again');
    expect(channel('smoker')).toBe('225 °F');
    expect(channel('food1')).toBe('150 °F');
    expect(channel('food2')).toBe('—');
    expect(channel('food3')).toBe('98.6 °F');
    expect(channel('food4')).toBe('—');
    expect(panel().textContent).not.toContain('Waiting for the first reading');

    push({ timestamp: nowIso(), smokerTemp: 231 });
    expect(channel('smoker')).toBe('231 °F');
    expect(channel('food1')).toBe('150 °F');
  });

  it("shows readings in a celsius device's unit", async () => {
    const { push, deviceRead } = openPanel({ device: device({ temperatureUnit: 'celsius' }) });
    await deviceRead();
    expect(state()).toBe('unknown');
    push({ timestamp: nowIso(), smokerTemp: 212, food1Temp: 32 });
    await waitFor(() => expect(channel('smoker')).toBe('100 °C'));
    expect(channel('food1')).toBe('0 °C');
  });

  it("shows no temperature until the device's unit has loaded, then the reading in °C (#649)", async () => {
    const celsius = device({ temperatureUnit: 'celsius' });
    const held = deferred<Response>();
    const { push } = openPanel({ device: celsius, deviceAnswer: () => held.promise });

    push({ timestamp: nowIso(), smokerTemp: 212, food1Temp: 32 });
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
    const { push } = openPanel({
      device: device(),
      deviceAnswer: () => Promise.reject(new TypeError('Failed to fetch')),
    });
    expect(
      await screen.findByText("Readings are not shown: this cook's Device could not be read.")
    ).toBeTruthy();
    push({ timestamp: nowIso(), smokerTemp: 225 });
    expect(channel('smoker')).toBe('—');
  });

  it.each([
    ['answers', () => jsonResponse(200, device({ temperatureUnit: 'celsius' }))],
    ['fails', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])(
    "a device read that %s after the panel moved to another cook's device is not used (#649)",
    async (_, late: () => Response | Promise<Response>) => {
      const held = deferred<void>();
      installFetch(req => {
        const path = apiPath(req);
        if (path === `/devices/${BRISKET_BOX.id}`) return held.promise.then(late);
        if (path === `/devices/${OFFSET.id}`) return jsonResponse(200, OFFSET);
        return jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'unexpected' });
      });
      const client = createTestClient();
      const panelFor = (deviceId: string, reading?: TemperatureReading) => (
        <ApiProvider client={client}>
          <LivePanel deviceId={deviceId} reading={reading} status="connected" />
        </ApiProvider>
      );
      const view = render(panelFor(BRISKET_BOX.id));
      view.rerender(
        panelFor(
          OFFSET.id,
          makeTemperature({ deviceId: OFFSET.id, timestamp: nowIso(), smokerTemp: 212 })
        )
      );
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
    const { push } = openPanel({
      device: device(),
      deviceAnswer: () =>
        jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'down', requestId: 'r' }),
    });
    expect(
      await screen.findByText("Readings are not shown: this cook's Device could not be read.")
    ).toBeTruthy();

    push({ timestamp: nowIso(), smokerTemp: 225 });
    expect(state()).toBe('live');
    expect(channel('smoker')).toBe('—');
    expect(panel().textContent).not.toMatch(/°[FC]/);
  });

  it('shows the reading time and its age, updated every second', async () => {
    fakeTimers();
    const { push, deviceRead } = openPanel({ device: device({ pollingInterval: 10 }) });
    await deviceRead();
    expect(state()).toBe('unknown');

    const readingAt = nowIso(-12_000);
    push({ timestamp: readingAt });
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
    const { push, deviceRead } = openPanel({
      device: { ...device({ pollingInterval: 10 }), liveness: ONLINE },
    });
    // Once the panel has applied GET /devices/{id}, the 10 s interval is in
    // effect. No time has passed, so the panel's clock ticks on whole seconds
    // from the Reading's timestamp.
    await deviceRead();
    expect(state()).toBe('online');

    push({ timestamp: nowIso() });
    expect(state()).toBe('live');

    // Exactly 3 × 10 s old is still Live.
    act(() => jest.advanceTimersByTime(30_000));
    expect(state()).toBe('live');
    act(() => jest.advanceTimersByTime(1_000));
    expect(state()).toBe('online');
    expect(badge()).toBe('Online · last Reading 31 s ago');

    // A new reading makes it live again.
    push({ timestamp: nowIso() });
    expect(state()).toBe('live');
  });

  it('uses a 30 s polling interval (Live for 90 s) when the device sets none', async () => {
    fakeTimers();
    const { push, deviceRead } = openPanel({ device: device() });
    await deviceRead();
    expect(state()).toBe('unknown');

    push({ timestamp: nowIso() });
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
      openPanel({ device: { ...device(), liveness } });
      await waitFor(() => expect(state()).toBe(expected));
      expect(badge()).toBe(words);
      expect(panel().textContent).toContain('Waiting for the first reading…');
    }
  );

  it('while not Live reads the Device again every 30 s, and not while Live (#297)', async () => {
    fakeTimers();
    const server: DeviceServer = {
      device: { ...device({ pollingInterval: 10 }), liveness: ONLINE },
    };
    const { push, gets } = openPanel(server);
    await waitFor(() => expect(state()).toBe('online'));
    await waitFor(() => expect(gets('/devices/{id}')).toHaveLength(1));

    push({ timestamp: nowIso() });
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
    // The panel's clock ticks once a second, so the age it shows can trail the fake clock's by up to 1 s.
    expect(badge()).toMatch(/^Offline · last Reading 3[012] s ago$/);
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
    const { push, gets } = openPanel({
      device: { ...device({ pollingInterval: 5 }), liveness: ONLINE },
    });
    // Online once the panel has applied GET /devices/{id}, so the 5 s interval is in effect.
    await waitFor(() => expect(state()).toBe('online'));
    expect(gets('/devices/{id}')).toHaveLength(1);

    push({ timestamp: nowIso() });
    act(() => jest.advanceTimersByTime(15_000));
    expect(state()).toBe('live');
    expect(gets('/devices/{id}')).toHaveLength(1);

    // At 16 s the Reading is older than 3 × 5 s, 16 s after the first read.
    act(() => jest.advanceTimersByTime(1_000));
    expect(gets('/devices/{id}')).toHaveLength(2);
  });

  it("moving to another cook's Device shows no temperature until it is read, and says so when that read fails", async () => {
    const other = deferred<Response>();
    installFetch(req => {
      const path = apiPath(req);
      if (path === `/devices/${BRISKET_BOX.id}`) return jsonResponse(200, device());
      if (path === `/devices/${OFFSET.id}`) return other.promise;
      return jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'unexpected' });
    });
    const client = createTestClient();
    const panelFor = (deviceId: string, reading: TemperatureReading) => (
      <ApiProvider client={client}>
        <LivePanel deviceId={deviceId} reading={reading} status="connected" />
      </ApiProvider>
    );
    const view = render(
      panelFor(BRISKET_BOX.id, makeTemperature({ timestamp: nowIso(), smokerTemp: 225 }))
    );
    await waitFor(() => expect(channel('smoker')).toBe('225 °F'));

    view.rerender(
      panelFor(
        OFFSET.id,
        makeTemperature({ deviceId: OFFSET.id, timestamp: nowIso(), smokerTemp: 225 })
      )
    );
    expect(channel('smoker')).toBe('—');

    await act(async () => {
      other.reject(new TypeError('Failed to fetch'));
      await other.promise.catch(() => undefined);
    });
    expect(
      await screen.findByText("Readings are not shown: this cook's Device could not be read.")
    ).toBeTruthy();
  });

  it.each([
    ['connecting', 'Connecting…'],
    ['reconnecting', 'Reconnecting…'],
  ] as const)(
    'while %s shows "%s" and keeps the Reading it has, with no first-reading note',
    async (status, words) => {
      const { update, deviceRead } = openPanel({ device: device() }, { status });
      await deviceRead();
      await waitFor(() => expect(badge()).toBe(words));
      expect(state()).toBe(status);
      expect(panel().textContent).not.toContain('Waiting for the first reading');

      update({ reading: makeTemperature({ timestamp: nowIso(), smokerTemp: 225 }) });
      expect(badge()).toBe(words);
      await waitFor(() => expect(channel('smoker')).toBe('225 °F'));

      update({ status: 'connected' });
      expect(state()).toBe('live');
    }
  );

  it('shows "Sign in again" when signed out, and says how', async () => {
    const { deviceRead } = openPanel({ device: device() }, { status: 'signed-out' });
    await deviceRead();
    await waitFor(() => expect(badge()).toBe('Sign in again'));
    expect(state()).toBe('signed-out');
    expect(panel().textContent).toContain('Sign out and sign in again');
    // The first-reading note is only for a connected panel.
    expect(panel().textContent).not.toContain('Waiting for the first reading');
  });

  it('unmount leaves no timers running', async () => {
    fakeTimers();
    const { view, deviceRead } = openPanel({ device: device() });
    await deviceRead();
    expect(state()).toBe('unknown');

    view.unmount();
    expect(jest.getTimerCount()).toBe(0);
  });
});
