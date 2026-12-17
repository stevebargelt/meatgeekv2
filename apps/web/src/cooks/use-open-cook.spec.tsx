import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ApiProvider } from '../api/api-context';
import type { Cook } from '../api/client';
import { HubFactoryProvider } from '../live/hub-context';
import type { CookStoppedMessage } from '../live/hub';
import type { components } from '@meatgeekv2/api-specs/types';
import { setTelemetrySink } from '../telemetry/telemetry';
import { TRACEPARENT } from '../telemetry/traceparent';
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

type TemperatureReading = components['schemas']['TemperatureReading'];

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
  /** Answers POST /negotiate; `call` counts from 1. The default is a token numbered by call. */
  negotiate: (call: number) => Answer;
}

const NO_READING = () => jsonResponse(404, { error: 'NO_READINGS', message: 'No reading' });

/** The API the hook calls, over the fetch fake; each answer is the test's. */
function fakeServer(overrides: Partial<Server> = {}) {
  const server: Server = {
    cook: () => jsonResponse(200, COOK),
    chart: () => jsonResponse(200, CHART),
    current: NO_READING,
    other: () => jsonResponse(200, OTHER),
    negotiate: call =>
      jsonResponse(200, {
        url: 'https://mg.service.signalr.net/client/',
        accessToken: `tok-${call}`,
      }),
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
    if (req.method === 'POST' && path === '/negotiate') return server.negotiate(++more.negotiate);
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

/**
 * Waits until the hook's first connection is up and its catch-up is sent: the
 * Cook, the latest Reading and the chart, each read once more than on opening
 * (the opening reads no latest Reading).
 */
async function connected(
  hubs: FakeHubs,
  open: () => OpenCook,
  calls: { cook: number; chart: number; current: number }
) {
  await waitFor(() => expect(open().connection).toBe('connected'));
  await waitFor(() => expect(calls).toEqual({ cook: 2, chart: 2, current: 1 }));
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
    // The first connect reads the Cook, the latest Reading and the chart again.
    expect(calls).toEqual({ cook: 2, chart: 2, current: 1 });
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

      // A push no older than the one shown (the same timestamp) replaces it, and is measured.
      const again = makeTemperature({ timestamp: AFTER_CHART, smokerTemp: 232 });
      act(() => hubs.latest().emit('temperature', again));
      expect(open().latest).toEqual(again);
      expect(metrics).toHaveLength(2);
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
        call <= 2
          ? jsonResponse(200, COOK)
          : call === 3
            ? slow.promise
            : jsonResponse(200, COMPLETED),
    });
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    await waitFor(() => expect(rows(open())).toHaveLength(1));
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
    // Never Active again, even for a moment: no new connection, and so no catch-up read.
    expect(hubs.hubs).toHaveLength(1);
    expect(calls.cook).toBe(4);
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
    // Another Cook's push reads nothing; this Cook's next push, sent after it, is read once.
    act(() => hubs.latest().emit('cook_changed', makeCookChanged({ ...COOK, id: 'cook-2' })));
    act(() => hubs.latest().emit('cook_stopped', stopped({ ...COMPLETED, id: 'cook-2' })));
    const last = { ...COOK, notes: 'last' };
    act(() => hubs.latest().emit('cook_changed', makeCookChanged(last)));
    await waitFor(() => expect(loadedCook(open())).toEqual(last));
    // Opening, the first connect's catch-up (failed, so the Cook stayed), and two pushes.
    expect(calls.cook).toBe(4);
    expect(hubs.latest().stop).not.toHaveBeenCalled();
  });

  it('the Cook stopping closes the connection and reads the chart once more', async () => {
    const { calls } = fakeServer({
      cook: call => jsonResponse(200, call <= 2 ? COOK : COMPLETED),
    });
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    await waitFor(() => expect(rows(open())).toHaveLength(1));

    act(() => hubs.latest().emit('cook_stopped', stopped(COMPLETED)));
    expect(hubs.latest().stop).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(loadedCook(open())).toEqual(COMPLETED));
    await waitFor(() => expect(calls.chart).toBe(3));
    expect(hubs.hubs).toHaveLength(1);
  });

  it("the page's own Stop (replaceCook) closes the connection and reads the chart once more", async () => {
    const { calls } = fakeServer();
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    await waitFor(() => expect(loadedCook(open())).toEqual(COOK));
    await waitFor(() => expect(rows(open())).toHaveLength(1));

    act(() => open().replaceCook(COMPLETED));
    expect(loadedCook(open())).toEqual(COMPLETED);
    expect(hubs.latest().stop).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(calls.chart).toBe(3));
    expect(calls.cook).toBe(2);
  });

  it.each([
    [
      'answered',
      (first: ReturnType<typeof deferred<Response>>) => first.resolve(jsonResponse(200, CHART)),
    ],
    [
      'failed',
      (first: ReturnType<typeof deferred<Response>>) => first.reject(new TypeError('network down')),
    ],
  ])('a chart read %s after a newer one is ignored', async (_, settle) => {
    // The opening read answers after the first connect's catch-up read, which has no chart.
    const first = deferred<Response>();
    const { calls } = fakeServer({
      chart: call =>
        call === 1 ? first.promise : jsonResponse(404, { error: 'NOT_FOUND', message: 'none' }),
    });
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    await waitFor(() => expect(open().chart).toEqual({ status: 'not-available' }));

    await act(async () => {
      settle(first);
      await first.promise.catch(() => undefined);
    });
    await act(async () => {});
    expect(open().chart).toEqual({ status: 'not-available' });
  });

  it('a chart the API has none of (404) is not available, not a problem', async () => {
    fakeServer({
      cook: () => jsonResponse(200, COMPLETED),
      chart: () => jsonResponse(404, { error: 'NOT_FOUND', message: 'no chart' }),
    });
    const { open } = openCook();
    await waitFor(() => expect(open().chart).toEqual({ status: 'not-available' }));
  });

  // #904: the error code decides, so a 404 with no code (a host route miss) is a problem.
  it('a Cook read answered 404 with no error code is a problem, not "not found"', async () => {
    fakeServer({ cook: () => new Response('', { status: 404 }) });
    const { open } = openCook();
    await waitFor(() => expect(open().cook.status).toBe('error'));
  });

  it('a chart read answered 404 with no error code is a problem, not "not available"', async () => {
    fakeServer({
      cook: () => jsonResponse(200, COMPLETED),
      chart: () => new Response('', { status: 404 }),
    });
    const { open } = openCook();
    await waitFor(() => expect(open().chart.status).toBe('error'));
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
        call === 1
          ? second.promise
          : jsonResponse(200, call === 2 ? OTHER : { ...OTHER, notes: 're-read' }),
    });
    const { hubs, open, view } = openCook();
    await connected(hubs, open, calls);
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
    // One connection per Cook; the new Cook's chart read on opening and on
    // its first connect: nothing for the first Cook's Device under the new Cook's id.
    expect(hubs.hubs).toHaveLength(2);
    expect(more.negotiate).toBe(2);
    await waitFor(() => expect(more.otherChart).toBe(2));
    await waitFor(() => expect(more.other).toBe(2));
    expect(loadedCook(open())).toEqual(OTHER);

    act(() => hubs.latest().emit('cook_changed', makeCookChanged(OTHER)));
    await waitFor(() => expect(loadedCook(open())?.notes).toBe('re-read'));
    expect(calls.cook).toBe(2);
    expect(more.otherChart).toBe(2);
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

  it('a Cook read that fails after the page moved to another Cook shows no problem', async () => {
    const late = deferred<Response>();
    const second: Cook = { ...OTHER, status: 'completed', endTime: COMPLETED.endTime };
    fakeServer({ cook: () => late.promise, other: () => jsonResponse(200, second) });
    const { open, view } = openCook();

    view.rerender({ id: 'cook-2' });
    await waitFor(() => expect(loadedCook(open())).toEqual(second));
    await act(async () => {
      late.reject(new TypeError('Failed to fetch'));
      await late.promise.catch(() => undefined);
    });
    await act(async () => {});
    expect(loadedCook(open())).toEqual(second);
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
    expect(calls).toEqual({ cook: 2, chart: 2, current: 1 });
  });
});

/** One-minute buckets, as the API stores them for a Cook's chart. */
const MINUTE_CHART: CookChart = {
  cookId: 'cook-1',
  deviceId: BRISKET_BOX.id,
  startTime: COOK.startTime,
  bucketSeconds: 60,
  points: [{ t: '2026-11-20T14:00:00.000Z', smoker: { min: 224, max: 226, avg: 225 } }],
};

/** A one-minute bucket starting at `t`, Smoker average `avg`. */
const bucket = (t: string, avg: number) => ({ t, smoker: { min: avg, max: avg, avg } });

describe('useOpenCook: catching up on every connect (#872)', () => {
  it('after a drop and a reconnect, the chart has the Readings stored while down, each drawn once, and the latest is the newest', async () => {
    // While down, the API stored minutes 14:01 to 14:03; the chart read on
    // reconnect (the third) returns them.
    const caughtUp: CookChart = {
      ...MINUTE_CHART,
      points: [
        ...MINUTE_CHART.points,
        bucket('2026-11-20T14:01:00.000Z', 231),
        bucket('2026-11-20T14:02:00.000Z', 236),
        bucket('2026-11-20T14:03:00.000Z', 241),
      ],
    };
    const newest = makeTemperature({ timestamp: '2026-11-20T14:03:40.000Z', smokerTemp: 241 });
    const { calls } = fakeServer({
      chart: call => jsonResponse(200, call <= 2 ? MINUTE_CHART : caughtUp),
      current: call => (call === 1 ? NO_READING() : jsonResponse(200, newest)),
    });
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    await waitFor(() => expect(rows(open())).toHaveLength(1));

    // Pushed before the drop, inside what becomes the new chart's minute 14:01.
    const beforeDrop = makeTemperature({ timestamp: '2026-11-20T14:01:10.000Z', smokerTemp: 230 });
    act(() => hubs.latest().emit('temperature', beforeDrop));
    // And one inside what becomes the new chart's last minute, 14:03.
    const inLastMinute = makeTemperature({
      timestamp: '2026-11-20T14:03:20.000Z',
      smokerTemp: 239,
    });
    act(() => hubs.latest().emit('temperature', inLastMinute));
    expect(rows(open())).toHaveLength(3);

    act(() => hubs.latest().reconnecting());
    act(() => hubs.latest().reconnected());

    await waitFor(() => expect(calls.chart).toBe(3));
    await waitFor(() =>
      expect(rows(open())?.map(r => [new Date(r.t).toISOString(), r.smoker?.avg])).toEqual([
        ['2026-11-20T14:00:00.000Z', 225],
        ['2026-11-20T14:01:00.000Z', 231],
        ['2026-11-20T14:02:00.000Z', 236],
        ['2026-11-20T14:03:00.000Z', 241],
      ])
    );
    await waitFor(() => expect(open().latest).toEqual(newest));

    // A push after the new chart's last minute is drawn after it.
    const after = makeTemperature({ timestamp: '2026-11-20T14:04:05.000Z', smokerTemp: 244 });
    act(() => hubs.latest().emit('temperature', after));
    expect(rows(open())).toHaveLength(5);
    expect(open().latest).toEqual(after);
  });

  const MILESTONE_REACHED: Cook = {
    ...COOK,
    cuts: [
      {
        id: 'cut-1',
        name: 'Brisket',
        meatType: 'beef',
        foodPort: 1,
        milestones: [
          {
            id: 'm-1',
            temperature: 165,
            action: 'Wrap',
            state: 'reached',
            reachedAt: '2026-11-20T18:00:00.000Z',
          },
        ],
      },
    ],
  };
  const ALARM_CLEARED: Cook = {
    ...COOK,
    alarms: [
      {
        id: 'a-1',
        kind: 'smokerOutOfRange',
        raisedAt: '2026-11-20T17:00:00.000Z',
        temperature: 280,
        clearedAt: '2026-11-20T17:05:00.000Z',
      },
    ],
  };

  it.each([
    ['a Milestone reached', MILESTONE_REACHED],
    ['an Alarm cleared', ALARM_CLEARED],
    ['an edit made elsewhere', { ...COOK, smokerTarget: 250, smokerRange: 15 }],
  ])('after a reconnect, the Cook is the one read again: %s while down', async (_, whileDown) => {
    const { calls } = fakeServer({
      cook: call => jsonResponse(200, call <= 2 ? COOK : whileDown),
    });
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    await waitFor(() => expect(loadedCook(open())).toEqual(COOK));

    act(() => hubs.latest().reconnecting());
    act(() => hubs.latest().reconnected());

    await waitFor(() => expect(loadedCook(open())).toEqual(whileDown));
    expect(calls.cook).toBe(3);
  });

  it('after a reconnect, a Cook stopped while down is shown stopped, its connection closes and its chart is read once more', async () => {
    const { calls } = fakeServer({
      cook: call => jsonResponse(200, call <= 2 ? COOK : COMPLETED),
    });
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    await waitFor(() => expect(loadedCook(open())).toEqual(COOK));

    act(() => hubs.latest().reconnecting());
    act(() => hubs.latest().reconnected());

    await waitFor(() => expect(loadedCook(open())).toEqual(COMPLETED));
    expect(hubs.latest().stop).toHaveBeenCalledTimes(1);
    // The reconnect's catch-up read and the stopped Cook's read.
    await waitFor(() => expect(calls.chart).toBe(4));
    expect(hubs.hubs).toHaveLength(1);
  });

  it.each([
    ['answers 503', () => jsonResponse(503, { error: 'SERVICE_UNAVAILABLE', message: 'x' })],
    ['answers 404', () => jsonResponse(404, { error: 'NOT_FOUND', message: 'x' })],
    ['fails on the network', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])(
    'a catch-up Cook read that %s keeps the Cook on screen, with no extra retry',
    async (_, fail) => {
      const { calls } = fakeServer({
        cook: call => (call === 1 ? jsonResponse(200, COOK) : fail()),
      });
      const { hubs, open } = openCook();
      await connected(hubs, open, calls);
      await act(async () => {});
      expect(loadedCook(open())).toEqual(COOK);

      act(() => hubs.latest().reconnecting());
      act(() => hubs.latest().reconnected());
      await waitFor(() => expect(calls.cook).toBe(3));
      await waitFor(() => expect(calls.chart).toBe(3));
      await act(async () => {});
      expect(loadedCook(open())).toEqual(COOK);
      expect(calls.cook).toBe(3);
    }
  );

  it('a catch-up chart read that fails keeps the chart already drawn', async () => {
    const { calls } = fakeServer({
      chart: call =>
        call <= 2
          ? jsonResponse(200, CHART)
          : call === 3
            ? jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'x' })
            : Promise.reject(new TypeError('Failed to fetch')),
    });
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    await waitFor(() => expect(rows(open())).toHaveLength(1));

    for (const chartCall of [3, 4]) {
      act(() => hubs.latest().reconnecting());
      act(() => hubs.latest().reconnected());
      await waitFor(() => expect(calls.chart).toBe(chartCall));
      await act(async () => {});
      expect(rows(open())).toHaveLength(1);
    }
  });

  it('a connection that never comes up still leaves the Cook and the chart loaded', async () => {
    const never = deferred<Response>();
    const { calls, more } = fakeServer({ negotiate: () => never.promise });
    const { hubs, open } = openCook();

    await waitFor(() => expect(more.negotiate).toBe(1));
    await waitFor(() => expect(rows(open())).toHaveLength(1));
    expect(loadedCook(open())).toEqual(COOK);
    expect(open().connection).toBe('connecting');
    expect(hubs.hubs).toHaveLength(0);
    expect(calls).toEqual({ cook: 1, chart: 1, current: 0 });
  });
});

/** The fake clock's start, for the cases that fake time. */
const T0 = new Date('2026-11-20T15:00:00.000Z');

/** The fake clock's now, plus `offsetMs`, as an ISO timestamp. */
const nowIso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

describe('useOpenCook: the connection for pushed updates', () => {
  afterEach(() => jest.useRealTimers());

  it('is reconnecting during an automatic reconnect, then connected with a new backfill and no new negotiate', async () => {
    let current: TemperatureReading | undefined;
    const { calls, more } = fakeServer({
      current: () => (current ? jsonResponse(200, current) : NO_READING()),
    });
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    const pushed = makeTemperature({ timestamp: AFTER_CHART, smokerTemp: 225 });
    act(() => hubs.latest().emit('temperature', pushed));

    act(() => hubs.latest().reconnecting());
    expect(open().connection).toBe('reconnecting');
    expect(open().latest).toEqual(pushed);

    current = makeTemperature({ timestamp: '2026-11-20T15:00:31.000Z', smokerTemp: 240 });
    act(() => hubs.latest().reconnected());
    expect(open().connection).toBe('connected');
    await waitFor(() => expect(open().latest).toEqual(current));
    expect(calls.current).toBe(2);
    expect(more.negotiate).toBe(1);
    expect(hubs.hubs).toHaveLength(1);
  });

  it('a backfill after a reconnect that is older than the pushed Reading never replaces it', async () => {
    const answers: Promise<Response>[] = [];
    let older = false;
    const { calls } = fakeServer({
      current: () => {
        const answer = Promise.resolve(
          older
            ? jsonResponse(200, makeTemperature({ timestamp: '2026-11-20T14:59:00.000Z' }))
            : NO_READING()
        );
        answers.push(answer);
        return answer;
      },
    });
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    const pushed = makeTemperature({ timestamp: AFTER_CHART, smokerTemp: 215 });
    act(() => hubs.latest().emit('temperature', pushed));

    older = true;
    act(() => hubs.latest().reconnected());
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => {
      await answers[1];
    });
    await act(async () => {});
    expect(open().latest).toEqual(pushed);
  });

  it('after a close negotiates again for a new token, starts a new connection and backfills', async () => {
    jest.useFakeTimers({ now: T0 });
    const { calls, more } = fakeServer();
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);

    act(() => hubs.latest().close());
    expect(open().connection).toBe('reconnecting');

    await act(async () => {
      await jest.advanceTimersByTimeAsync(2_000);
    });
    await waitFor(() => expect(hubs.hubs).toHaveLength(2));
    expect(more.negotiate).toBe(2);
    expect(hubs.latest().info.accessToken).toBe('tok-2');
    await waitFor(() => expect(open().connection).toBe('connected'));
    await waitFor(() => expect(calls.current).toBe(2));
  });

  it('sends a traceparent on POST /negotiate, a new trace on each negotiate', async () => {
    jest.useFakeTimers({ now: T0 });
    const { calls, more, requests } = fakeServer();
    const { hubs, open } = openCook();
    await connected(hubs, open, calls);
    act(() => hubs.latest().close());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2_000);
    });
    await waitFor(() => expect(more.negotiate).toBe(2));

    const traceparents = requests
      .filter(r => r.method === 'POST' && apiPath(r) === '/negotiate')
      .map(r => r.headers.get('traceparent') ?? '');
    expect(traceparents).toHaveLength(2);
    for (const traceparent of traceparents) {
      expect(traceparent).toMatch(TRACEPARENT);
    }
    expect(new Set(traceparents.map(t => t.split('-')[1])).size).toBe(2);
  });

  it('retries a 503 or 429 from negotiate, and connects when it succeeds', async () => {
    jest.useFakeTimers({ now: T0 });
    const { more } = fakeServer({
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
    const { hubs, open } = openCook();
    await waitFor(() => expect(more.negotiate).toBe(1));
    await waitFor(() => expect(open().connection).toBe('reconnecting'));

    await act(async () => {
      await jest.advanceTimersByTimeAsync(2_000);
    });
    await waitFor(() => expect(more.negotiate).toBe(2));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5_000);
    });
    await waitFor(() => expect(more.negotiate).toBe(3));
    await waitFor(() => expect(open().connection).toBe('connected'));
    expect(hubs.hubs).toHaveLength(1);
  });

  it('a 401 from negotiate is signed-out, and nothing more is tried', async () => {
    jest.useFakeTimers({ now: T0 });
    const { more } = fakeServer({
      negotiate: () => jsonResponse(401, { error: 'UNAUTHENTICATED', reason: 'NO_PRINCIPAL' }),
    });
    const { hubs, open } = openCook();
    await waitFor(() => expect(open().connection).toBe('signed-out'));

    await act(async () => {
      await jest.advanceTimersByTimeAsync(120_000);
    });
    expect(more.negotiate).toBe(1);
    expect(hubs.hubs).toHaveLength(0);
  });

  it('unmount stops the connection and leaves no timers running', async () => {
    jest.useFakeTimers({ now: T0 });
    const { calls } = fakeServer();
    const { hubs, open, view } = openCook();
    await connected(hubs, open, calls);
    const hub = hubs.latest();

    view.unmount();
    expect(hub.stop).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('unmount while waiting to negotiate again cancels the retry', async () => {
    jest.useFakeTimers({ now: T0 });
    const { calls, more } = fakeServer();
    const { hubs, open, view } = openCook();
    await connected(hubs, open, calls);
    act(() => hubs.latest().close());
    expect(open().connection).toBe('reconnecting');

    view.unmount();
    expect(jest.getTimerCount()).toBe(0);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });
    expect(more.negotiate).toBe(1);
  });

  describe('reading-to-screen latency', () => {
    /** Stops Date at T0 and leaves the timers real. */
    beforeEach(() =>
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
      })
    );
    afterEach(() => setTelemetrySink(undefined));

    it('records Device timestamp to screen for each pushed Reading that becomes the latest', async () => {
      const { sink, metrics } = recordingSink();
      setTelemetrySink(sink);
      const { calls } = fakeServer();
      const { hubs, open } = openCook();
      await connected(hubs, open, calls);

      act(() => hubs.latest().emit('temperature', makeTemperature({ timestamp: nowIso(-2_500) })));
      act(() => hubs.latest().emit('temperature', makeTemperature({ timestamp: nowIso(-800) })));

      expect(metrics).toEqual([
        { name: 'reading_to_screen_ms', value: 2_500, properties: { deviceId: BRISKET_BOX.id } },
        { name: 'reading_to_screen_ms', value: 800, properties: { deviceId: BRISKET_BOX.id } },
      ]);
    });

    it('records nothing for a backfill, another Device, or a push older than the one shown', async () => {
      const { sink, metrics } = recordingSink();
      setTelemetrySink(sink);
      const backfilled = makeTemperature({ timestamp: nowIso(-1_000) });
      const { calls } = fakeServer({ current: () => jsonResponse(200, backfilled) });
      const { hubs, open } = openCook();
      await connected(hubs, open, calls);
      await waitFor(() => expect(open().latest).toEqual(backfilled));

      act(() =>
        hubs
          .latest()
          .emit('temperature', makeTemperature({ deviceId: OFFSET.id, timestamp: nowIso() }))
      );
      act(() => hubs.latest().emit('temperature', makeTemperature({ timestamp: nowIso(-60_000) })));

      expect(open().latest).toEqual(backfilled);
      expect(metrics).toEqual([]);
    });
  });
});
