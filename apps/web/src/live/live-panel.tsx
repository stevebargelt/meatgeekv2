import { useEffect, useState } from 'react';
import { LIVE_WINDOW_INTERVALS } from '@meatgeekv2/api-specs';
import type { components } from '@meatgeekv2/api-specs/types';
import { useApi } from '../api/api-context';
import { callApi } from '../api/outcome';
import type { Device } from '../api/client';
import { PROBE_LINES } from '../cooks/chart-series';
import { formatDateTime, useNow } from '../cooks/time';
import { deviceUnit, formatDuration, formatTemperature } from './format';
import type { ConnectionStatus } from './live-connection';
import { type DeviceRead, livePanel } from './live-panel-model';

type TemperatureReading = components['schemas']['TemperatureReading'];

/**
 * A view of the open Cook's latest Reading (useOpenCook) and its connection:
 * the Reading in the Device's unit, its age, and the Live / Online / Offline
 * line. Reads the Cook's Device itself, for its unit, polling interval and
 * state.
 */
export function LivePanel({
  deviceId,
  reading,
  status,
}: {
  deviceId: string;
  /** The latest Reading (°F), or none yet. */
  reading: TemperatureReading | undefined;
  status: ConnectionStatus;
}) {
  const now = useNow(true);
  const [deviceRead, setDeviceRead] = useState<DeviceRead>({
    at: now,
    // Stryker disable next-line BooleanLiteral: equivalent. With `true`, the first render takes the "just stopped being Live" branch and reads at the same `now`, so useDevice does not read again.
    live: false,
  });

  // While the Device is not Live, GET /devices/{id} again every 30 s for
  // what IoT Hub says (Online or Offline); while Live, never. The model
  // judges both the badge and when to read (live-panel-model.ts).
  const device = useDevice(deviceId, deviceRead.at);
  // No temperature shows until the Device's unit is known (#649).
  const loaded = device.status === 'loaded' ? device.device : undefined;
  const unit = loaded === undefined ? undefined : deviceUnit(loaded);
  const {
    state,
    badge,
    readingAgeMs: ageMs,
    deviceRead: nextRead,
  } = livePanel({
    connection: status,
    latestReadingAt: reading?.timestamp,
    readingIntervalS: loaded?.configuration?.pollingInterval,
    reportedState: loaded?.liveness?.state,
    liveWindowIntervals: LIVE_WINDOW_INTERVALS,
    now,
    deviceRead,
  });

  useEffect(() => {
    setDeviceRead(nextRead);
  }, [nextRead]);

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
        {PROBE_LINES.map(({ line, reading: key, label }) => (
          <div key={line} data-channel={line}>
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

type DeviceAnswer =
  | { status: 'loading' }
  | { status: 'loaded'; device: Device }
  | { status: 'failed' };

/**
 * GET /devices/{id}, for the unit, the polling interval and the Device's
 * state; read again whenever `readAt` changes. A read again keeps the Device
 * it has until the answer comes, and keeps it when that read fails.
 */
function useDevice(deviceId: string, readAt: number): DeviceAnswer {
  const api = useApi();
  const [device, setDevice] = useState<DeviceAnswer & { deviceId: string }>({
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
    // callApi never rejects: a throw comes back as a Problem, which the panel
    // shows as the Device not being read.
    void callApi(() => api.GET('/devices/{id}', { params: { path: { id: deviceId } } })).then(
      outcome => {
        if (!current) return;
        if (outcome.ok) setDevice({ status: 'loaded', device: outcome.data, deviceId });
        else failed();
      }
    );
    return () => {
      current = false;
    };
  }, [api, deviceId, readAt]);
  return device.deviceId === deviceId ? device : { status: 'loading' };
}
