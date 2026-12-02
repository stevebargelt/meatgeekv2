import type { InvocationContext, Timer } from '@azure/functions';

import { getCooksRepository } from '../../shared/cosmos/cooks-repository';
import {
  getTemperaturesRepository,
  type TemperaturesRepository,
} from '../../shared/cosmos/temperatures-repository';

/**
 * #231 — "a device went silent during a cook", as a log line an alert can read.
 *
 * #427: SILENT is GLOSSARY.md's Device Silent: the device holds a cook whose
 * status is `active` and is not Live, that is, its newest Reading is at least
 * {@link SILENT_AFTER_MS} old, or it has none. The newest Reading comes from
 * {@link TemperaturesRepository.getLatestReading} (newest enqueued time first),
 * the query `GET /devices/{id}/temperatures/current` uses, but without that
 * route's claim-time bound: a Reading from before the device's current claim
 * counts here. Its age is measured from the Reading's own `timestamp` (the
 * device clock, or the hub's enqueued time when the body carries none). The
 * IoT Hub twin is not read: a device that stays connected while its collector
 * sends nothing is silent, and a short network drop that leaves a recent
 * Reading is not. A device that is off between cooks holds no active cook, so
 * it is never read and never counted.
 *
 * Every {@link DEVICE_SILENCE_SCHEDULE} this lists the active cooks' devices
 * (one cross-partition query), reads each device's newest Reading once (one
 * single-partition query per device), and logs one line of counts
 * ({@link formatDeviceSilence}). The `device-silent-during-cook` log search
 * alert in apps/infrastructure/modules/monitoring/main.tf fires when a line in
 * FunctionAppLogs carries `silent=` above 0. #345: the line ends with the ids
 * of the silent devices (`silentDevices=a,b`), so whoever reads the alert knows
 * which device to look at; it names no reporting device, and no cook or user
 * id. A device whose Readings could not be read counts as `unknown`, not
 * silent.
 *
 * It never throws: a failed listing is logged as an error and the next run
 * tries again.
 */

/** How long a device with an active cook may go without a Reading. */
export const SILENT_AFTER_MS = 10 * 60 * 1000;

/** Every 5 minutes, on the minute (NCRONTAB: second first, six fields). */
export const DEVICE_SILENCE_SCHEDULE = '0 */5 * * * *';

/** The first word of the line; the alert query matches it. Source-fixed. */
export const DEVICE_SILENCE_MARKER = 'deviceSilence';

export interface DeviceSilenceCounts {
  /** Active cooks found (a device with two counts twice). */
  readonly activeCooks: number;
  /** Distinct devices that are silent. */
  readonly silent: number;
  /** Distinct devices whose newest Reading is recent. */
  readonly reporting: number;
  /** Distinct devices whose Readings could not be read. */
  readonly unknown: number;
  /** #345: the ids of the silent devices ({@link formatDeviceSilence} sorts them). */
  readonly silentDevices: readonly string[];
}

/** Injection seam: production reads Cosmos and the wall clock. */
export interface DeviceSilenceDeps {
  listActiveCookDevices(): Promise<readonly string[]>;
  getTemperatures(): Pick<TemperaturesRepository, 'getLatestReading'>;
  now(): Date;
}

export const defaultDeviceSilenceDeps: DeviceSilenceDeps = {
  listActiveCookDevices: async () => (await getCooksRepository().listActiveCookDevices()).deviceIds,
  getTemperatures: () => getTemperaturesRepository(),
  now: () => new Date(),
};

/**
 * Whether a device with an active cook counts as silent at `now`, given its
 * newest Reading's timestamp (`null`: it has none).
 */
export function isSilent(newestReadingAt: string | null, now: Date): boolean {
  if (newestReadingAt === null) {
    return true;
  }
  return now.getTime() - Date.parse(newestReadingAt) >= SILENT_AFTER_MS;
}

/** Counts the active cooks' devices by silence. Rejects only if listing does. */
export async function checkDeviceSilence(deps: DeviceSilenceDeps): Promise<DeviceSilenceCounts> {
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
    if (isSilent(newestReadingAt, now)) {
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
 * `deviceSilence activeCooks=2 silent=1 reporting=1 unknown=0 silentDevices=pi-1`.
 * The ids come last and sorted; `silentDevices=` is empty when none is silent.
 */
export function formatDeviceSilence(counts: DeviceSilenceCounts): string {
  return (
    `${DEVICE_SILENCE_MARKER} activeCooks=${counts.activeCooks} silent=${counts.silent}` +
    ` reporting=${counts.reporting} unknown=${counts.unknown}` +
    ` silentDevices=${[...counts.silentDevices].sort().join(',')}`
  );
}

export async function deviceSilenceHandler(
  _timer: Timer,
  context: InvocationContext,
  deps: DeviceSilenceDeps = defaultDeviceSilenceDeps
): Promise<void> {
  let counts: DeviceSilenceCounts;
  try {
    counts = await checkDeviceSilence(deps);
  } catch {
    context.error(`${DEVICE_SILENCE_MARKER} failed: active cooks not listed`);
    return;
  }
  context.log(formatDeviceSilence(counts));
}
