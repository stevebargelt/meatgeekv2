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

const COOK = makeCook({
  id: 'cook-1',
  smokerTarget: 225,
  smokerTargets: [{ temperature: 225, setAt: '2026-11-20T14:00:00.000Z' }],
});
const OTHER = makeCook({ id: 'cook-2', deviceId: OFFSET.id });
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
  /** Answers GET /cooks/cook-2; `call` counts from 1. */
  other: (call: number) => Answer;
}

const NO_READING = () => jsonResponse(404, { error: 'NO_READINGS', message: 'No reading' });

/** The API the hook calls, over the fetch fake; each answer is the test's. */
function fakeServer(overrides: Partial<Server> = {}) {
  const server: Server = {
    cook: () => jsonResponse(200, COOK),
    chart: () => jsonResponse(200, CHART),
    current: NO_READING,
    other: () => jsonResponse(200, OTHER),
    ...overrides,
  };
  const calls = { cook: 0, chart: 0, current: 0 };
  // Kept apart from `calls`, which most cases compare whole.
  const more = { other: 0, otherChart: 0, negotiate: 0 };
  const fetch = installFetch((req: RecordedRequest) => {
    const path = apiPath(req);
    if (req.method === 'GET' && path === '/cooks/cook-1') return server.cook(++calls.cook);
    if (req.method === 'GET' && path === '/cooks/cook-1/chart') return server.chart(++calls.chart);
    if (req.method === 'GET' && path === `/temperatures/current/${BRISKET_BOX.id}`) {
      return server.current(++calls.current);
    }
    if (req.method === 'GET' && path === '/cooks/cook-2') return server.other(++more.other);
    if (req.method === 'GET' && path === '/cooks/cook-2/chart') {
      more.otherChart += 1;
      return jsonResponse(404, { error: 'NOT_FOUND', message: 'none' });
    }
    if (req.method === 'GET' && path === `/temperatures/current/${OFFSET.id}`) return NO_READING();
    if (req.method === 'POST' && path === '/negotiate') {
      more.negotiate += 1;
      return jsonResponse(200, { url: 'https://mg.service.signalr.net/client/', accessToken: 't' });
    }
    return jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'unexpected' });
  });
  return { server, calls, more, ...fetch };
}

function openCook(hubs: FakeHubs = createFakeHubs()) {
  const client = createTestClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ApiProvider client={client}>
      <HubFactoryProvider createHub={hubs.createHub}>{children}</HubFactoryProvider>
    </ApiProvider>
  );
  const view = renderHook(({ id }: { id: string }) => useOpenCook(id), {
    wrapper,
    initialProps: { id: 'cook-1' },
  });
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
    // The Smoker Target in effect comes from the Cook.
    expect(rows(open())?.[0]).toMatchObject({ smokerTarget: 225 });
    await waitFor(() => expect(open().latest).toEqual(latest));
    expect(open().connection).toBe('connected');
    expect(calls).toEqual({ cook: 1, chart: 1, current: 1 });
    expect(hubs.hubs).toHaveLength(1);
  });

  it('shows a problem when the Cook read fails', async () => {
    fakeServer({ cook: () => jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'x' }) });
    const { open } = openCook();
    await waitFor(() => expect(open().cook.status).toBe('error'));
  });

  it('shows not found for the Cook read', async () => {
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

  it.each([
    [
      'answered',
      (first: ReturnType<typeof deferred<Response>>) =>
        first.resolve(jsonResponse(200, { ...CHART, points: [] })),
    ],
    [
      'failed',
      (first: ReturnType<typeof deferred<Response>>) => first.reject(new TypeError('network down')),
    ],
  ])('a chart read %s after a newer one is ignored', async (_, settle) => {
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
      settle(first);
      await first.promise.catch(() => undefined);
    });
    await act(async () => {});
    expect(rows(open())).toHaveLength(1);
  });

  it('a chart read that fails on the network is a problem', async () => {
    fakeServer({
      cook: () => jsonResponse(200, COMPLETED),
      chart: () => Promise.reject(new TypeError('down')),
    });
    const { open } = openCook();
    await waitFor(() => expect(open().chart.status).toBe('error'));
  });

  it('a backfill answered after the Cook stopped changes nothing', async () => {
    const late = deferred<Response>();
    fakeServer({ current: () => late.promise });
    const { hubs, open } = openCook();
    await waitFor(() => expect(open().connection).toBe('connected'));

    act(() => open().replaceCook(COMPLETED));
    expect(hubs.latest().stop).toHaveBeenCalledTimes(1);
    await act(async () => {
      late.resolve(jsonResponse(200, makeTemperature({ timestamp: AFTER_CHART })));
      await late.promise;
    });
    await act(async () => {});
    expect(open().latest).toBeUndefined();
  });

  it('moving to another Cook drops the first one, connects only the new Cook, and re-reads the new Cook', async () => {
    const second = deferred<Response>();
    const { calls, more } = fakeServer({
      other: call =>
        call === 1 ? second.promise : jsonResponse(200, { ...OTHER, notes: 're-read' }),
    });
    const { hubs, open, view } = openCook();
    await connected(hubs, open, calls);
    await waitFor(() => expect(calls.chart).toBe(1));
    act(() => hubs.latest().emit('temperature', makeTemperature({ timestamp: AFTER_CHART })));
    expect(open().latest).toBeDefined();

    view.rerender({ id: 'cook-2' });
    expect(open().cook).toEqual({ status: 'loading' });
    expect(open().latest).toBeUndefined();
    expect(hubs.latest().stop).toHaveBeenCalledTimes(1);

    await act(async () => {
      second.resolve(jsonResponse(200, OTHER));
      await second.promise;
    });
    await waitFor(() => expect(loadedCook(open())).toEqual(OTHER));
    await waitFor(() => expect(open().connection).toBe('connected'));
    // One connection per Cook, one chart read for the new Cook: nothing for
    // the first Cook's Device under the new Cook's id.
    expect(hubs.hubs).toHaveLength(2);
    expect(more.negotiate).toBe(2);
    await waitFor(() => expect(more.otherChart).toBe(1));

    act(() => hubs.latest().emit('cook_changed', makeCookChanged(OTHER)));
    await waitFor(() => expect(loadedCook(open())?.notes).toBe('re-read'));
    expect(calls.cook).toBe(1);
    expect(more.otherChart).toBe(1);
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
    fakeServer({
      cook: () => late.promise,
      other: () => jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'x' }),
    });
    const { hubs, open, view } = openCook();

    view.rerender({ id: 'cook-2' });
    await waitFor(() => expect(open().cook.status).toBe('error'));
    await act(async () => {
      late.resolve(jsonResponse(200, COOK));
      await late.promise;
    });
    await act(async () => {});
    expect(open().cook.status).toBe('error');
    expect(hubs.hubs).toHaveLength(0);
  });

  it('after unmount, a late chart answer and hub messages send no request', async () => {
    const chart = deferred<Response>();
    const { calls } = fakeServer({ chart: () => chart.promise });
    const { hubs, open, view } = openCook();
    await connected(hubs, open, calls);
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
    expect(calls).toEqual({ cook: 1, chart: 1, current: 1 });
  });
});
