import type { Device, DeviceLiveness } from '@meatgeekv2/api-interfaces';

import type { TemperaturesRepository } from '../../shared/cosmos/temperatures-repository';
import { boundedStartTime, claimedAtBound } from '../../shared/devices/readings-bound';
import { CONNECTION_READ_CONCURRENCY, mapWithConcurrency } from './device-connection';
import { deviceState } from './device-state';

/**
 * #297 — each Device's `liveness` on `GET /devices` and `GET /devices/{id}`:
 * its state (./device-state.ts: Live / Online / Offline, absent for "Status
 * unknown") and its latest Reading's own timestamp. Never stored.
 *
 * The latest Reading is the one `GET /devices/{id}/temperatures/current`
 * answers: the newest the hub enqueued, from the Device's `claimedAt` onward
 * (HAR-136), so a previous owner's Readings never show. One single-partition
 * query per Device, at most {@link CONNECTION_READ_CONCURRENCY} at once.
 *
 * `devices` must already carry `connection` (./device-connection.ts). A
 * Device whose Readings could not be read is `{ latestReadingAt: null }`,
 * with no state: without them MeatGeek cannot tell Live from
 * Online. A failed read never fails the request; what is logged is counts.
 */

/** Getting the repository runs inside the request: a missing setting throws there. */
export type LatestReadingPort = Pick<TemperaturesRepository, 'getLatestReading'>;

export type DeviceLivenessCounts = Record<'live' | 'online' | 'offline' | 'unknown', number>;

const UNKNOWN_LIVENESS: DeviceLiveness = Object.freeze({ latestReadingAt: null });

async function readOne(
  readings: LatestReadingPort,
  device: Device,
  now: Date
): Promise<{ liveness: DeviceLiveness; requestCharge: number }> {
  try {
    const notBefore = boundedStartTime(undefined, claimedAtBound(device));
    const latest = await readings.getLatestReading(
      device.id,
      // Stryker disable next-line ConditionalExpression: getLatestReading reads { notBefore: undefined } as no bound, the same as {}
      notBefore !== undefined ? { notBefore } : {}
    );
    const latestReadingAt = latest.status === 'found' ? latest.reading.timestamp : null;
    const state = deviceState({
      connection: device.connection?.state ?? 'unknown',
      latestReadingAt: latestReadingAt ?? undefined,
      readingIntervalS: device.configuration?.pollingInterval,
      now,
    });
    return {
      liveness: state === undefined ? { latestReadingAt } : { state, latestReadingAt },
      requestCharge: latest.requestCharge,
    };
  } catch (error) {
    // A failed query still reports what it cost.
    const reported =
      typeof error === 'object' && error !== null && 'requestCharge' in error
        ? error.requestCharge
        : undefined;
    return {
      liveness: { ...UNKNOWN_LIVENESS },
      requestCharge: typeof reported === 'number' ? reported : 0,
    };
  }
}

/**
 * Each Device with its `liveness` at `now`, in input order, with the RU the
 * Readings queries cost. `getTemperatures` is called once; if it throws every
 * Device is unknown. Never rejects.
 */
export async function withLiveness(
  devices: readonly Device[],
  getTemperatures: () => LatestReadingPort,
  now: Date,
  limit = CONNECTION_READ_CONCURRENCY
): Promise<{ devices: Device[]; requestCharge: number; counts: DeviceLivenessCounts }> {
  let readings: LatestReadingPort | undefined;
  try {
    readings = getTemperatures();
  } catch {
    // No repository: every Device is unknown (readings stays undefined).
  }
  const port = readings;
  const reads = await mapWithConcurrency(devices, limit, device =>
    port
      ? readOne(port, device, now)
      : Promise.resolve({ liveness: { ...UNKNOWN_LIVENESS }, requestCharge: 0 })
  );
  const counts: DeviceLivenessCounts = { live: 0, online: 0, offline: 0, unknown: 0 };
  let requestCharge = 0;
  for (const read of reads) {
    counts[read.liveness.state ?? 'unknown'] += 1;
    requestCharge += read.requestCharge;
  }
  return {
    devices: devices.map((device, i) => ({ ...device, liveness: reads[i].liveness })),
    requestCharge,
    counts,
  };
}

/** The counts as one log fragment, e.g. `live=1 online=0 offline=0 unknown=0`. */
export function formatLivenessCounts(counts: DeviceLivenessCounts): string {
  return `live=${counts.live} online=${counts.online} offline=${counts.offline} unknown=${counts.unknown}`;
}
