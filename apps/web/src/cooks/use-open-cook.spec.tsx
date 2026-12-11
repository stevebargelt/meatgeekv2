import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ApiProvider } from '../api/api-context';
import type { Cook } from '../api/client';
import { HubFactoryProvider } from '../live/hub-context';
import type { CookStoppedMessage } from '../live/hub';
import { setTelemetrySink } from '../telemetry/telemetry';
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
  type FakeHubs,
  type RecordedRequest,
} from '../test/fakes';
import { createTestClient } from '../test/render';
import type { CookChart } from './chart-series';
import { useOpenCook, type OpenCook } from './use-open-cook';

const COOK = makeCook({ id: 'cook-1' });
const COMPLETED: Cook = { ...COOK, status: 'completed', endTime: '2026-11-20T23:15:00.000Z' };

const CHART: CookChart = {
  cookId: 'cook-1',
  deviceId: BRISKET_BOX.id,
  startTime: COOK.startTime,
  bucketSeconds: 3600,
  points: [{ t: '2026-11-20T14:00:00.000Z', smoker: { min: 220, max: 240, avg: 230 } }],
};

/** Ends after the stored chart's last bucket ([14:00, 15:00)). */
const AFTER_CHART = '2026-11-20T15:00:30.000Z';

type Answer = Response | Promise<Response>;

interface Server {
  /** Answers GET /cooks/cook-1; `call` counts from 1. */
  cook: (call: number) => Answer;
  /** Answers GET /cooks/cook-1/chart; `call` counts from 1. */
  chart: (call: number) => Answer;
  /** Answers GET /temperatures/current/{deviceId}; `call` counts from 1. */
  current: (call: number) => Answer;
}

const NO_READING = () => jsonResponse(404, { error: 'NO_READINGS', message: 'No reading' });

/** The API the hook calls, over the fetch fake; each answer is the test's. */
function fakeServer(overrides: Partial<Server> = {}) {
  const server: Server = {
    cook: () => jsonResponse(200, COOK),
    chart: () => jsonResponse(200, CHART),
    current: NO_READING,
    ...overrides,
  };
  const calls = { cook: 0, chart: 0, current: 0 };
  const fetch = installFetch((req: RecordedRequest) => {
    const path = apiPath(req);
    if (req.method === 'GET' && path === '/cooks/cook-1') return server.cook(++calls.cook);
    if (req.method === 'GET' && path === '/cooks/cook-1/chart') return server.chart(++calls.chart);
    if (req.method === 'GET' && path === `/temperatures/current/${BRISKET_BOX.id}`) {
      return server.current(++calls.current);
    }
    if (req.method === 'POST' && path === '/negotiate') {
      return jsonResponse(200, { url: 'https://mg.service.signalr.net/client/', accessToken: 't' });
    }
    return jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'unexpected' });
  });
  return { server, calls, ...fetch };
}

function openCook(hubs: FakeHubs = createFakeHubs()) {
  const client = createTestClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ApiProvider client={client}>
      <HubFactoryProvider createHub={hubs.createHub}>{children}</HubFactoryProvider>
    </ApiProvider>
  );
  const view = renderHook(() => useOpenCook('cook-1'), { wrapper });
  return { hubs, view, open: () => view.result.current };
}

function loadedCook(open: OpenCook): Cook | undefined {
  return open.cook.status === 'loaded' ? open.cook.cook : undefined;
}

/** The chart's rows in °F, or undefined until it is ready. */
function rows(open: OpenCook) {
  return open.chart.status === 'loaded' ? open.chart.seriesIn('fahrenheit').rows : undefined;
}

function stopped(cook: Cook): CookStoppedMessage {
  return {
    type: 'cook_stopped',
    timestamp: '2026-11-20T23:15:00.000Z',
    messageId: '6c0f8a43-8d9b-4f4f-9d3e-2b1d7a1f0c11',
    deviceId: cook.deviceId,
    userId: cook.userId,
    correlation: { id: 'req-1' },
    payload: cook,
  };
}

/** Waits until the hook's first connection is up and its backfill answered. */
async function connected(hubs: FakeHubs, open: () => OpenCook, calls: { current: number }) {
  await waitFor(() => expect(open().connection).toBe('connected'));
  await waitFor(() => expect(calls.current).toBe(1));
  expect(hubs.hubs).toHaveLength(1);
}

describe('useOpenCook', () => {
  it('opens with the Cook, the chart and the latest Reading', async () => {
    const latest = makeTemperature({ timestamp: '2026-11-20T14:30:00.000Z', smokerTemp: 226 });
    const { calls } = fakeServer({ current: () => jsonResponse(200, latest) });
    const { hubs, open } = openCook();

    expect(open().cook).toEqual({ status: 'loading' });
    expect(open().chart).toEqual({ status: 'loading' });
    expect(open().latest).toBeUndefined();

    await waitFor(() => expect(loadedCook(open())).toEqual(COOK));
    await waitFor(() => expect(rows(open())).toHaveLength(1));
    await waitFor(() => expect(open().latest).toEqual(latest));
    expect(open().connection).toBe('connected');
    expect(calls).toEqual({ cook: 1, chart: 1, current: 1 });
    expect(hubs.hubs).toHaveLength(1);
  });

  it('shows not found and a problem for the Cook read', async () => {
    fakeServer({ cook: () => jsonResponse(404, { error: 'NOT_FOUND', message: 'none' }) });
    const { open } = openCook();
    await waitFor(() => expect(open().cook).toEqual({ status: 'not-found' }));
    // No Cook, so no connection and no chart read.
    expect(open().chart).toEqual({ status: 'loading' });
  });

  it('a pushed Reading becomes the latest Reading and a chart row, only for the Cook Device, and is measured once on screen', async () => {
    const { sink, metrics } = recordingSink();
    setTelemetrySink(sink);
    try {
      const { calls } = fakeServer();
      const { hubs, open } = openCook();
      await connected(hubs, open, calls);
      await waitFor(() => expect(rows(open())).toHaveLength(1));

      const reading = makeTemperature({ timestamp: AFTER_CHART, smokerTemp: 231 });
      act(() => hubs.latest().emit('temperature', makeTemperature({ deviceId: OFFSET.id })));
      expect(open().latest).toBeUndefined();
      expect(rows(open())).toHaveLength(1);
      act(() => hubs.latest().emit('temperature', reading));

      expect(open().latest).toEqual(reading);
      expect(rows(open())).toHaveLength(2);
      expect(rows(open())?.[1]).toMatchObject({ t: Date.parse(AFTER_CHART), smoker: { avg: 231 } });
      expect(metrics.map(m => m.properties)).toEqual([{ deviceId: BRISKET_BOX.id }]);
    } finally {
      setTelemetrySink(undefined);
    }
  });

  it('a backfill that answers after a newer push never replaces it, and is not measured', async () => {
    const { sink, metrics } = recordingSink();
    setTelemetrySink(sink);
    try {
      const late = deferred<Response>();
      fakeServer({ current: () => late.promise });
      const { hubs, open } = openCook();
      await waitFor(() => expect(open().connection).toBe('connected'));

      const newer = makeTemperature({ timestamp: AFTER_CHART, smokerTemp: 240 });
      act(() => hubs.latest().emit('temperature', newer));
      await act(async () => {
        late.resolve(jsonResponse(200, makeTemperature({ timestamp: '2026-11-20T14:59:00.000Z' })));
        await late.promise;
      });
      await act(async () => {});

      expect(open().latest).toEqual(newer);
      expect(metrics).toHaveLength(1);
    } finally {
      setTelemetrySink(undefined);
    }
  });

  it('a cook_changed overtaken by a cook_stopped shows the stopped Cook', async () => {
    const slow = deferred<Response>();
    const { calls } = fakeServer({
      cook: call =>
        call === 1
          ? jsonResponse(200, COOK)
          : call === 2
            ? slow.promise
            : jsonResponse(200, COMPLETED),
    });
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    const changed = { ...COOK, notes: 'changed' };

    act(() => hubs.latest().emit('cook_changed', makeCookChanged(changed)));
    act(() => hubs.latest().emit('cook_stopped', stopped(COMPLETED)));
    await waitFor(() => expect(loadedCook(open())).toEqual(COMPLETED));

    await act(async () => {
      slow.resolve(jsonResponse(200, changed));
      await slow.promise;
    });
    await act(async () => {});
    expect(loadedCook(open())).toEqual(COMPLETED);
  });

  it('a re-read after a push that fails shows the Cook the push carried', async () => {
    const { calls } = fakeServer({
      cook: call => (call === 1 ? jsonResponse(200, COOK) : jsonResponse(503, { error: 'X' })),
    });
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    const changed = { ...COOK, notes: 'pushed' };

    act(() => hubs.latest().emit('cook_changed', makeCookChanged(changed)));
    await waitFor(() => expect(loadedCook(open())).toEqual(changed));
    // Another Cook's push reads nothing.
    act(() => hubs.latest().emit('cook_changed', makeCookChanged({ ...COOK, id: 'cook-2' })));
    act(() => hubs.latest().emit('cook_stopped', stopped({ ...COMPLETED, id: 'cook-2' })));
    expect(calls.cook).toBe(2);
    expect(hubs.latest().stop).not.toHaveBeenCalled();
  });

  it('the Cook stopping closes the connection and reads the chart once more', async () => {
    const { calls } = fakeServer({
      cook: call => jsonResponse(200, call === 1 ? COOK : COMPLETED),
    });
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    await waitFor(() => expect(rows(open())).toHaveLength(1));
    expect(calls.chart).toBe(1);

    act(() => hubs.latest().emit('cook_stopped', stopped(COMPLETED)));
    expect(hubs.latest().stop).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(loadedCook(open())).toEqual(COMPLETED));
    await waitFor(() => expect(calls.chart).toBe(2));
    expect(hubs.hubs).toHaveLength(1);
  });

  it("the page's own Stop (replaceCook) closes the connection and reads the chart once more", async () => {
    const { calls } = fakeServer();
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    await waitFor(() => expect(calls.chart).toBe(1));

    act(() => open().replaceCook(COMPLETED));
    expect(loadedCook(open())).toEqual(COMPLETED);
    expect(hubs.latest().stop).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(calls.chart).toBe(2));
    expect(calls.cook).toBe(1);
  });

  it('a chart read answered after a newer one is ignored', async () => {
    const first = deferred<Response>();
    const { calls } = fakeServer({
      cook: call => jsonResponse(200, call === 1 ? COOK : COMPLETED),
      chart: call => (call === 1 ? first.promise : jsonResponse(200, CHART)),
    });
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    await waitFor(() => expect(calls.chart).toBe(1));

    act(() => hubs.latest().emit('cook_stopped', stopped(COMPLETED)));
    await waitFor(() => expect(rows(open())).toHaveLength(1));

    await act(async () => {
      first.resolve(jsonResponse(200, { ...CHART, points: [] }));
      await first.promise;
    });
    await act(async () => {});
    expect(rows(open())).toHaveLength(1);
  });

  it('a chart problem offers retry, which reads the chart again', async () => {
    const { calls } = fakeServer({
      cook: () => jsonResponse(200, COMPLETED),
      chart: call =>
        call === 1
          ? jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'broke', requestId: 'r' })
          : jsonResponse(200, CHART),
    });
    const { hubs, open } = openCook();
    await waitFor(() => expect(open().chart.status).toBe('error'));
    // A Completed Cook opens no connection.
    expect(hubs.hubs).toHaveLength(0);

    const chart = open().chart;
    act(() => {
      if (chart.status === 'error') chart.retry();
    });
    expect(open().chart).toEqual({ status: 'loading' });
    await waitFor(() => expect(rows(open())).toHaveLength(1));
    expect(calls.chart).toBe(2);
  });

  it('a Cook read that answers after the page moved to another Cook is dropped', async () => {
    const late = deferred<Response>();
    fakeServer({ cook: () => late.promise });
    const client = createTestClient();
    const hubs = createFakeHubs();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ApiProvider client={client}>
        <HubFactoryProvider createHub={hubs.createHub}>{children}</HubFactoryProvider>
      </ApiProvider>
    );
    const view = renderHook(({ id }: { id: string }) => useOpenCook(id), {
      wrapper,
      initialProps: { id: 'cook-1' },
    });

    // The fake server answers no other Cook: cook-2 reads as a problem.
    view.rerender({ id: 'cook-2' });
    await waitFor(() => expect(view.result.current.cook.status).toBe('error'));
    await act(async () => {
      late.resolve(jsonResponse(200, COOK));
      await late.promise;
    });
    await act(async () => {});
    expect(view.result.current.cook.status).toBe('error');
    expect(hubs.hubs).toHaveLength(0);
  });

  it('after unmount, a chart or Cook answer and hub messages change nothing', async () => {
    const chart = deferred<Response>();
    const { calls } = fakeServer({ chart: () => chart.promise });
    const { hubs, open, view } = openCook();
    await connected(hubs, open, calls);
    const before = open();
    const hub = hubs.latest();

    view.unmount();
    expect(hub.stop).toHaveBeenCalledTimes(1);
    await act(async () => {
      chart.resolve(jsonResponse(200, CHART));
      await chart.promise;
      hub.emit('temperature', makeTemperature({ timestamp: AFTER_CHART }));
      hub.emit('cook_changed', makeCookChanged({ ...COOK, notes: 'late' }));
      hub.reconnected();
    });
    await act(async () => {});
    expect(open()).toBe(before);
    expect(calls).toEqual({ cook: 1, chart: 1, current: 1 });
  });
});
