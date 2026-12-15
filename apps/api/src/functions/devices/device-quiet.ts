import type { InvocationContext, Timer } from '@azure/functions';

import { getCooksRepository } from '../cooks/get-cooks-repository';
import {
  getTemperaturesRepository,
  type TemperaturesRepository,
} from '../../shared/cosmos/temperatures-repository';

/**
 * #231 — "a device went quiet during a cook", as a log line an operator alert
 * can read: GLOSSARY.md's Device Quiet, the 10-minute operator alert (#958).
 *
 * It is not the Device Silent Alarm the Owner gets (2 minutes, with the claim
 * bound; device-silent-alarms.ts). Here a device is quiet (`silent=` in the
 * line, the field the alert query reads) when it holds a cook whose status is
 * `active` and its newest Reading is at least {@link QUIET_AFTER_MS} old, or it
 * has none. The newest Reading comes from
 * {@link TemperaturesRepository.getLatestReading} (newest enqueued time first),
 * the query `GET /devices/{id}/temperatures/current` uses, but without that
 * route's claim-time bound: a Reading from before the device's current claim
 * counts here. Its age is measured from the Reading's own `timestamp` (the
 * device clock, or the hub's enqueued time when the body carries none). The
 * IoT Hub twin is not read: a device that stays connected while its collector
 * sends nothing is quiet, and a short network drop that leaves a recent
 * Reading is not. A device that is off between cooks holds no active cook, so
 * it is never read and never counted.
 *
 * Every {@link DEVICE_QUIET_SCHEDULE} this lists the active cooks' devices
 * (one cross-partition query), reads each device's newest Reading once (one
 * single-partition query per device), and logs one line of counts
 * ({@link formatDeviceQuiet}). The Device quiet during a Cook log search
 * alert (resource `device-silent-during-cook`, a name kept so the rename
 * replaces nothing) in apps/infrastructure/modules/monitoring/main.tf fires when a line in
 * FunctionAppLogs carries `silent=` above 0. #345: the line ends with the ids
 * of the quiet devices (`silentDevices=a,b`), so whoever reads the alert knows
 * which device to look at; it names no reporting device, and no cook or user
 * id. A device whose Readings could not be read counts as `unknown`, not
 * quiet.
 *
 * It never throws: a failed listing is logged as an error and the next run
 * tries again.
 */

/** How long a device with an active cook may go without a Reading. */
export const QUIET_AFTER_MS = 10 * 60 * 1000;

/** Every 5 minutes, on the minute (NCRONTAB: second first, six fields). */
export const DEVICE_QUIET_SCHEDULE = '0 */5 * * * *';

/** The first word of the line; the alert query matches it. Source-fixed. */
export const DEVICE_QUIET_MARKER = 'deviceQuiet';

export interface DeviceQuietCounts {
  /** Active cooks found (a device with two counts twice). */
  readonly activeCooks: number;
  /** Distinct devices that are quiet (`silent=`, the field the alert query reads). */
  readonly silent: number;
  /** Distinct devices whose newest Reading is recent. */
  readonly reporting: number;
  /** Distinct devices whose Readings could not be read. */
  readonly unknown: number;
  /** #345: the ids of the quiet devices ({@link formatDeviceQuiet} sorts them). */
  readonly silentDevices: readonly string[];
}

/** Injection seam: production reads Cosmos and the wall clock. */
export interface DeviceQuietDeps {
  listActiveCookDevices(): Promise<readonly string[]>;
  getTemperatures(): Pick<TemperaturesRepository, 'getLatestReading'>;
  now(): Date;
}

const defaultDeviceQuietDeps: DeviceQuietDeps = {
  listActiveCookDevices: async () => (await getCooksRepository().listActiveCookDevices()).deviceIds,
  getTemperatures: () => getTemperaturesRepository(),
  now: () => new Date(),
};

/**
 * Whether a device with an active cook counts as quiet at `now`, given its
 * newest Reading's timestamp (`null`: it has none).
 */
export function isQuiet(newestReadingAt: string | null, now: Date): boolean {
  if (newestReadingAt === null) {
    return true;
  }
  return now.getTime() - Date.parse(newestReadingAt) >= QUIET_AFTER_MS;
}

/** Counts the active cooks' devices by quiet. Rejects only if listing does. */
export async function checkDeviceQuiet(deps: DeviceQuietDeps): Promise<DeviceQuietCounts> {
  const cookDevices = await deps.listActiveCookDevices();
  const devices = [...new Set(cookDevices)];
  const now = deps.now();
  const silentDevices: string[] = [];
  let reporting = 0;
  let unknown = 0;
  for (const deviceId of devices) {
    let newestReadingAt: string | null;
    try {
      const latest = await deps.getTemperatures().getLatestReading(deviceId);
      newestReadingAt = latest.status === 'found' ? latest.reading.timestamp : null;
    } catch {
      unknown += 1;
      continue;
    }
    if (isQuiet(newestReadingAt, now)) {
      silentDevices.push(deviceId);
    } else {
      reporting += 1;
    }
  }
  return {
    activeCooks: cookDevices.length,
    silent: silentDevices.length,
    reporting,
    unknown,
    silentDevices,
  };
}

/**
 * The one line the check logs, e.g.
 * `deviceQuiet activeCooks=2 silent=1 reporting=1 unknown=0 silentDevices=pi-1`.
 * The ids come last and sorted; `silentDevices=` is empty when none is silent.
 */
export function formatDeviceQuiet(counts: DeviceQuietCounts): string {
  return (
    `${DEVICE_QUIET_MARKER} activeCooks=${counts.activeCooks} silent=${counts.silent}` +
    ` reporting=${counts.reporting} unknown=${counts.unknown}` +
    ` silentDevices=${[...counts.silentDevices].sort().join(',')}`
  );
}

export async function deviceQuietHandler(
  _timer: Timer,
  context: InvocationContext,
  deps: DeviceQuietDeps = defaultDeviceQuietDeps
): Promise<void> {
  let counts: DeviceQuietCounts;
  try {
    counts = await checkDeviceQuiet(deps);
  } catch {
    context.error(`${DEVICE_QUIET_MARKER} failed: active cooks not listed`);
    return;
  }
  context.log(formatDeviceQuiet(counts));
}
