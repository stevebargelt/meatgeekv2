import { useEffect, useRef, useState } from 'react';
import type { components } from '@meatgeekv2/api-specs/types';
import { useApi } from '../api/api-context';
import type { Cook, Device } from '../api/client';
import { currentTimeMs, formatDateTime, useNow } from '../cooks/time';
import { connectionText } from '../devices/connection';
import { READING_TO_SCREEN_METRIC, readingToScreenMs, trackMetric } from '../telemetry/telemetry';
import { deviceUnit, formatDuration, formatTemperature } from './format';
import type { CookChangedMessage, CookStoppedMessage, TemperatureMessage } from './hub';
import { useHubFactory } from './hub-context';
import { openLiveConnection, type ConnectionStatus } from './live-connection';

type TemperatureReading = components['schemas']['TemperatureReading'];

/** A device with no `pollingInterval` is polled every 30 s (the API's default). */
const DEFAULT_POLLING_INTERVAL_S = 30;
/**
 * The latest Reading is Live while it is at most this many polling intervals
 * old: the API's rule (apps/api/src/functions/devices/device-state.ts).
 */
const LIVE_AFTER_INTERVALS = 3;
/** While the Device is not Live, its state is read again this often (ms). */
const REREAD_DEVICE_MS = 30_000;

const CHANNELS = [
  { key: 'smokerTemp', channel: 'smoker', label: 'Smoker' },
  { key: 'food1Temp', channel: 'food1', label: 'Food 1' },
  { key: 'food2Temp', channel: 'food2', label: 'Food 2' },
  { key: 'food3Temp', channel: 'food3', label: 'Food 3' },
  { key: 'food4Temp', channel: 'food4', label: 'Food 4' },
] as const;

/**
 * #297: `live`, `online` and `offline` are the Device's states (GLOSSARY.md);
 * `unknown` is "Status unknown". `connecting`, `reconnecting` and
 * `signed-out` are the app's own connection to SignalR, not the Device's.
 */
export type PanelState =
  | 'connecting'
  | 'reconnecting'
  | 'signed-out'
  | 'live'
  | 'online'
  | 'offline'
  | 'unknown';

/**
 * The live readings of an active cook's device, pushed over SignalR.
 *
 * Opens one hub connection on mount and stops it on unmount. Shows
 * `temperature` messages for the cook's device, and after every start and
 * reconnect backfills with GET /temperatures/current. Each `temperature`
 * message it accepts (the cook's device only) is also passed to `onReading`,
 * so the page can use this one connection for other views (the chart). On
 * `cook_stopped` for this cook it stops the connection and calls
 * `onCookStopped`. On `cook_changed` for this cook (#734: a Milestone was
 * reached or acknowledged) it calls `onCookChanged` and stays connected.
 */
export function LivePanel({
  cook,
  onCookStopped,
  onCookChanged,
  onReading,
}: {
  cook: Cook;
  onCookStopped: (message: CookStoppedMessage) => void;
  onCookChanged: (message: CookChangedMessage) => void;
  onReading?: (message: TemperatureMessage) => void;
}) {
  const api = useApi();
  const createHub = useHubFactory();
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [reading, setReading] = useState<TemperatureReading | undefined>(undefined);
  const now = useNow(true);
  const [deviceRead, setDeviceRead] = useState<{ at: number; live: boolean }>({
    at: now,
    // Stryker disable next-line BooleanLiteral: equivalent. With `true`, the first effect takes the "just stopped being Live" branch and sets `at` to the same `now`, so useDevice does not read again.
    live: false,
  });
  const onCookStoppedRef = useRef(onCookStopped);
  onCookStoppedRef.current = onCookStopped;
  const onCookChangedRef = useRef(onCookChanged);
  onCookChangedRef.current = onCookChanged;
  const onReadingRef = useRef(onReading);
  onReadingRef.current = onReading;
  // The last pushed message, until it is on screen or a newer push replaces it.
  const pushedRef = useRef<TemperatureMessage | undefined>(undefined);

  // Runs after the commit that put `reading` on screen. Only a push is
  // measured: a backfill's age is how long the Device has been quiet, not
  // how long delivery took.
  useEffect(() => {
    if (reading === undefined || reading !== pushedRef.current) return;
    pushedRef.current = undefined;
    const latencyMs = readingToScreenMs(reading.timestamp, currentTimeMs());
    if (latencyMs !== undefined) {
      trackMetric(READING_TO_SCREEN_METRIC, latencyMs, { deviceId: reading.deviceId });
    }
  }, [reading]);

  useEffect(() => {
    let mounted = true;
    const { id: cookId, deviceId } = cook;

    // Keep whichever reading is newer: a backfill can race a push.
    const show = (next: TemperatureReading) => {
      if (!mounted) return;
      setReading(previous =>
        previous && Date.parse(next.timestamp) < Date.parse(previous.timestamp) ? previous : next
      );
    };

    const backfill = async () => {
      try {
        const { data } = await api.GET('/temperatures/current/{deviceId}', {
          params: { path: { deviceId } },
        });
        // 404 is "no reading yet"; any other failure leaves the screen as it is.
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
      onStatus: next => {
        if (mounted) setStatus(next);
      },
      onConnected: () => void backfill(),
      onTemperature: message => {
        if (message.deviceId !== deviceId) return;
        pushedRef.current = message;
        show(message);
        if (mounted) onReadingRef.current?.(message);
      },
      onCookStopped: message => {
        if (message.payload.id !== cookId) return;
        stop();
        if (mounted) onCookStoppedRef.current(message);
      },
      onCookChanged: message => {
        // Unmounting stops the connection first, and a stopped connection
        // calls nothing, so no `mounted` check is needed here.
        if (message.cookId === cookId) onCookChangedRef.current(message);
      },
    });

    return () => {
      mounted = false;
      stop();
    };
  }, [api, createHub, cook.id, cook.deviceId]);

  // While the Device is not Live, GET /devices/{id} again every 30 s for
  // what IoT Hub says (Online or Offline); while Live, never.
  const device = useDevice(cook.deviceId, deviceRead.at);
  // No temperature shows until the Device's unit is known (#649).
  const loaded = device.status === 'loaded' ? device.device : undefined;
  const unit = loaded === undefined ? undefined : deviceUnit(loaded);
  const pollingS = loaded?.configuration?.pollingInterval ?? DEFAULT_POLLING_INTERVAL_S;
  const liveWindowMs = LIVE_AFTER_INTERVALS * pollingS * 1000;
  const ageMs = reading ? Math.max(0, now - Date.parse(reading.timestamp)) : undefined;
  const live = ageMs !== undefined && ageMs <= liveWindowMs;
  const { state, badge } = panelState(status, live, loaded, reading?.timestamp, now);

  useEffect(() => {
    setDeviceRead(previous => {
      if (live) return previous.live ? previous : { at: previous.at, live: true };
      // Just stopped being Live: read the Device's state now; then every 30 s.
      if (previous.live || now - previous.at >= REREAD_DEVICE_MS) return { at: now, live: false };
      return previous;
    });
  }, [live, now]);

  return (
    <section
      className="card live-panel"
      data-testid="cook-live-panel"
      data-state={state}
      aria-label="Live readings"
    >
      <h2>
        Live readings{' '}
        <span className={`badge badge-${state}`} data-testid="live-badge">
          {badge}
        </span>
      </h2>
      {status === 'signed-out' && (
        <p className="problem">Your sign-in has expired. Sign out and sign in again.</p>
      )}
      {device.status === 'failed' && (
        <p className="problem">
          Readings are not shown: this cook&apos;s Device could not be read.
        </p>
      )}
      {status === 'connected' && reading === undefined && (
        <p className="muted">
          Waiting for the first reading… After a quiet period the first one can take up to about 20
          s.
        </p>
      )}
      <dl className="live-readings">
        {CHANNELS.map(({ key, channel, label }) => (
          <div key={key} data-channel={channel}>
            <dt>{label}</dt>
            <dd>{formatTemperature(reading?.[key], unit)}</dd>
          </div>
        ))}
      </dl>
      <p className="muted" data-testid="live-reading-time">
        {reading && ageMs !== undefined
          ? `Reading at ${formatDateTime(reading.timestamp)} (${formatDuration(ageMs)} ago)`
          : 'No reading yet'}
      </p>
    </section>
  );
}

/**
 * #297: the panel's state and badge. Connected, the Device is Live when the
 * Reading on screen is at most 3 polling intervals old; otherwise it is what
 * GET /devices/{id} last said IoT Hub reports (Online or Offline), and
 * "Status unknown" when that is not known. The badge adds the Reading's age:
 * "Online · last Reading 2 min 0 s ago" (the Devices list's words).
 */
function panelState(
  status: ConnectionStatus,
  live: boolean,
  device: Device | undefined,
  latestReadingAt: string | undefined,
  now: number
): { state: PanelState; badge: string } {
  switch (status) {
    case 'connecting':
      return { state: 'connecting', badge: 'Connecting…' };
    case 'reconnecting':
      return { state: 'reconnecting', badge: 'Reconnecting…' };
    case 'signed-out':
      return { state: 'signed-out', badge: 'Sign in again' };
  }
  const hub = device?.liveness?.state;
  const deviceState = live ? 'live' : hub === 'online' || hub === 'offline' ? hub : undefined;
  return {
    state: deviceState ?? 'unknown',
    badge: connectionText({ state: deviceState, latestReadingAt: latestReadingAt ?? null }, now),
  };
}

type DeviceRead =
  | { status: 'loading' }
  | { status: 'loaded'; device: Device }
  | { status: 'failed' };

/**
 * GET /devices/{id}, for the unit, the polling interval and the Device's
 * state; read again whenever `readAt` changes. A read again keeps the Device
 * it has until the answer comes, and keeps it when that read fails.
 */
function useDevice(deviceId: string, readAt: number): DeviceRead {
  const api = useApi();
  const [device, setDevice] = useState<DeviceRead & { deviceId: string }>({
    status: 'loading',
    deviceId,
  });
  useEffect(() => {
    let current = true;
    // A new deviceId reads as loading until it answers: the return below
    // hides a Device read for another id.
    const failed = () =>
      setDevice(previous =>
        previous.deviceId === deviceId && previous.status === 'loaded'
          ? previous
          : { status: 'failed', deviceId }
      );
    api
      .GET('/devices/{id}', { params: { path: { id: deviceId } } })
      .then(({ data }) => {
        if (!current) return;
        if (data) setDevice({ status: 'loaded', device: data, deviceId });
        else failed();
      })
      .catch(() => {
        if (current) failed();
      });
    return () => {
      current = false;
    };
  }, [api, deviceId, readAt]);
  return device.deviceId === deviceId ? device : { status: 'loading' };
}
