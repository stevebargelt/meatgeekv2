import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { components } from '@meatgeekv2/api-specs/types';
import { useApi } from '../api/api-context';
import type { Cook } from '../api/client';
import { problemFromError, problemFromResponse, type ApiProblem } from '../api/problem';
import type { TemperatureUnit } from '../live/format';
import type { TemperatureMessage } from '../live/hub';
import { useHubFactory } from '../live/hub-context';
import { openLiveConnection, type ConnectionStatus } from '../live/live-connection';
import { READING_TO_SCREEN_METRIC, readingToScreenMs, trackMetric } from '../telemetry/telemetry';
import { currentTimeMs } from './time';
import {
  buildChartSeries,
  MAX_PUSHED_ROWS,
  type ChartSeries,
  type CookChart as StoredChart,
} from './chart-series';

type TemperatureReading = components['schemas']['TemperatureReading'];

type OpenCookState =
  | { status: 'loading' }
  | { status: 'not-found' }
  | { status: 'error'; problem: ApiProblem }
  | { status: 'loaded'; cook: Cook };

export type OpenCookChart =
  | { status: 'loading' }
  | { status: 'not-available' }
  | { status: 'error'; problem: ApiProblem; retry: () => void }
  /**
   * Ready to draw: the stored chart with the Readings pushed since it was
   * read appended, and the Smoker Target in effect at each row. Values come
   * from the API in °F; `seriesIn` gives the rows in the Device's unit.
   */
  | { status: 'loaded'; seriesIn: (unit: TemperatureUnit) => ChartSeries };

export interface OpenCook {
  cook: OpenCookState;
  /** The latest Reading of the Cook's Device (°F), pushed or backfilled; none yet. */
  latest: TemperatureReading | undefined;
  chart: OpenCookChart;
  /** The connection for pushed updates, while the Cook is Active. */
  connection: ConnectionStatus;
  /** Shows a Cook the page's own write (Stop, Acknowledge, an edit) returned. */
  replaceCook: (cook: Cook) => void;
}

type StoredChartState =
  | { status: 'loading' }
  | { status: 'not-available' }
  | { status: 'error'; problem: ApiProblem }
  | { status: 'loaded'; chart: StoredChart };

/**
 * Everything an open Cook page knows about its Cook (#871), with the ordering
 * rules written once:
 *
 * - GET /cooks/{cookId} on opening; again after a `cook_changed` or
 *   `cook_stopped` push for this Cook. The read started last wins; a re-read
 *   that fails falls back to the Cook the push carried.
 * - While the Cook is Active, one connection for pushed updates (the
 *   connection module, with its reconnect and backoff). The connection closes
 *   on `cook_stopped`, when the Cook is no longer Active, and on unmount.
 * - Catch-up (#872): on every connect, the first one included, the Cook, the
 *   latest Reading (GET /temperatures/current) and the chart are read again,
 *   so what was stored while the page was away shows. The first connect's
 *   re-read covers what was stored between the opening reads and the
 *   connection coming up. A catch-up Cook read that fails keeps the Cook on
 *   screen: no notice, no extra retry; the next connect or push corrects it.
 *   A Reading older than the one shown never replaces it.
 * - GET /cooks/{cookId}/chart once the Cook is read (never waiting on the
 *   connection), again on every connect, when the Cook's status changes and
 *   on Retry. A chart read answered after a newer one started is ignored; one
 *   that fails keeps a chart already drawn. The Cook's Device's pushed
 *   Readings are kept for the chart; those older than the end of the stored
 *   chart's last minute are not drawn, so a re-read chart draws each once.
 * - The reading-to-screen metric is recorded once a pushed Reading is the
 *   latest, never for a backfilled one.
 * - Nothing changes after unmount.
 */
export function useOpenCook(cookId: string): OpenCook {
  const api = useApi();
  const createHub = useHubFactory();
  const [cook, setCook] = useState<OpenCookState>({ status: 'loading' });
  const [latest, setLatest] = useState<TemperatureReading | undefined>(undefined);
  const [pushed, setPushed] = useState<TemperatureMessage[]>([]);
  const [stored, setStored] = useState<StoredChartState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  // Counts connects; each one reads the chart again.
  const [connects, setConnects] = useState(0);
  const [connection, setConnection] = useState<ConnectionStatus>('connecting');
  // The Cook read started last; a read that is not it when it answers is dropped.
  const latestRead = useRef<object>({});
  // The last pushed message, until it is the latest Reading or a newer push replaces it.
  const pushedRef = useRef<TemperatureMessage | undefined>(undefined);

  // Runs after the commit that made `latest` the pushed Reading. A backfill's
  // age is how long the Device has been quiet, not how long delivery took.
  useEffect(() => {
    if (latest === undefined || latest !== pushedRef.current) return;
    pushedRef.current = undefined;
    const latencyMs = readingToScreenMs(latest.timestamp, currentTimeMs());
    if (latencyMs !== undefined) {
      trackMetric(READING_TO_SCREEN_METRIC, latencyMs, { deviceId: latest.deviceId });
    }
  }, [latest]);

  useEffect(() => {
    const read = {};
    latestRead.current = read;
    setCook({ status: 'loading' });
    setLatest(undefined);
    setPushed([]);
    setStored({ status: 'loading' });
    void (async () => {
      let next: OpenCookState;
      try {
        const { data, error, response } = await api.GET('/cooks/{cookId}', {
          params: { path: { cookId } },
        });
        if (data !== undefined) next = { status: 'loaded', cook: data };
        else if (response.status === 404) next = { status: 'not-found' };
        else next = { status: 'error', problem: problemFromResponse(error, response) };
      } catch (err) {
        next = { status: 'error', problem: problemFromError(err) };
      }
      if (read === latestRead.current) setCook(next);
    })();
    // Stryker disable next-line BlockStatement: equivalent. The next Cook's read takes the token over itself, and a read answered after unmount sets state on nothing.
    return () => {
      // Drops every Cook read in flight: another Cook, or unmounted.
      latestRead.current = {};
    };
  }, [api, cookId]);

  // Reads the Cook again. One that fails shows `fallback`: the Cook a push
  // carried, or, for a catch-up, none, which keeps the Cook on screen.
  const reread = useCallback(
    async (fallback?: Cook) => {
      const read = {};
      latestRead.current = read;
      let next = fallback;
      try {
        const { data } = await api.GET('/cooks/{cookId}', { params: { path: { cookId } } });
        if (data !== undefined) next = data;
      } catch {
        // keep the fallback
      }
      if (read === latestRead.current && next !== undefined) {
        setCook({ status: 'loaded', cook: next });
      }
    },
    [api, cookId]
  );

  // Stryker disable next-line ArrayDeclaration: equivalent. A constant dependency list keeps the callback as stable as an empty one.
  const replaceCook = useCallback((next: Cook) => setCook({ status: 'loaded', cook: next }), []);

  // Only the Cook this page is for: in the commit that moves to another Cook,
  // the state still holds the previous one, whose Device must not be connected.
  const loaded = cook.status === 'loaded' && cook.cook.id === cookId ? cook.cook : undefined;
  const deviceId = loaded?.deviceId;
  const active = loaded?.status === 'active';
  const cookStatus = loaded?.status;

  useEffect(() => {
    if (!active || deviceId === undefined) return;
    let mounted = true;

    // Keep whichever Reading is newer: a backfill can race a push.
    const show = (next: TemperatureReading) => {
      if (!mounted) return;
      setLatest(previous =>
        previous && Date.parse(next.timestamp) < Date.parse(previous.timestamp) ? previous : next
      );
    };

    const backfill = async () => {
      try {
        const { data } = await api.GET('/temperatures/current/{deviceId}', {
          params: { path: { deviceId } },
        });
        // 404 is "no reading yet"; any other failure leaves the Reading as it is.
        if (data) show(data);
      } catch {
        // A failed backfill is not fatal: pushes still arrive.
      }
    };

    const stop = openLiveConnection({
      negotiate: async () => {
        const { data, response } = await api.POST('/negotiate');
        return data ? { ok: true, info: data } : { ok: false, status: response.status };
      },
      createHub,
      // A stopped connection calls nothing, so only the backfill needs `mounted`.
      onStatus: setConnection,
      // Catch-up: whatever was stored while the page was not connected.
      onConnected: () => {
        void backfill();
        void reread();
        // Stryker disable next-line ArithmeticOperator: equivalent. Any new value reads the chart again.
        setConnects(n => n + 1);
      },
      onTemperature: message => {
        if (message.deviceId !== deviceId) return;
        pushedRef.current = message;
        show(message);
        // Kept to the chart's cap: older ones can never be drawn.
        // Stryker disable next-line MethodExpression: equivalent. buildChartSeries applies the same cap; this one only bounds memory.
        setPushed(previous => [...previous, message].slice(-MAX_PUSHED_ROWS));
      },
      onCookStopped: message => {
        if (message.payload.id !== cookId) return;
        stop();
        void reread(message.payload);
      },
      onCookChanged: message => {
        // Unmounting stops the connection first, and a stopped connection
        // calls nothing; a re-read answered after unmount is dropped.
        if (message.cookId === cookId) void reread(message.payload);
      },
    });

    return () => {
      mounted = false;
      stop();
    };
  }, [api, createHub, cookId, deviceId, active, reread]);

  useEffect(() => {
    if (cookStatus === undefined) return;
    let current = true;
    // A failed read again keeps the chart already drawn.
    const fail = (problem: ApiProblem) =>
      setStored(previous =>
        previous.status === 'loaded' ? previous : { status: 'error', problem }
      );
    void (async () => {
      try {
        const { data, error, response } = await api.GET('/cooks/{cookId}/chart', {
          params: { path: { cookId } },
        });
        if (!current) return;
        if (data !== undefined) setStored({ status: 'loaded', chart: data });
        else if (response.status === 404) setStored({ status: 'not-available' });
        else fail(problemFromResponse(error, response));
      } catch (err) {
        if (current) fail(problemFromError(err));
      }
    })();
    return () => {
      current = false;
    };
  }, [api, cookId, cookStatus, attempt, connects]);

  // Stryker disable ArrayDeclaration: equivalent. A constant dependency list keeps the callback as stable as an empty one.
  const retry = useCallback(() => {
    setStored({ status: 'loading' });
    // Stryker disable next-line ArithmeticOperator: equivalent. Any new value reads the chart again.
    setAttempt(n => n + 1);
  }, []);
  // Stryker restore ArrayDeclaration

  const chart = useMemo((): OpenCookChart => {
    switch (stored.status) {
      case 'loading':
      case 'not-available':
        return stored;
      case 'error':
        return { status: 'error', problem: stored.problem, retry };
      case 'loaded':
        return {
          status: 'loaded',
          seriesIn: unit => buildChartSeries(stored.chart, pushed, unit, loaded ?? {}),
        };
    }
  }, [stored, retry, pushed, loaded]);

  return { cook, latest, chart, connection, replaceCook };
}
