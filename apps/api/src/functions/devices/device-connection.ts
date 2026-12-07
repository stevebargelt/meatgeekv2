import type { Device, DeviceConnection } from '@meatgeekv2/api-interfaces';

import {
  DeviceTwinError,
  type DeviceTwin,
  type DeviceTwinPort,
} from '../../shared/iothub/device-twin';

/**
 * HAR-143 (goal HAR-130) — whether each device is connected and when IoT Hub
 * last heard from it, read live from the device's twin (see
 * {@link connectionFromTwin} for which twin times count). `GET /devices` and
 * `GET /devices/{id}` attach it as `connection`; it is never stored.
 *
 * One twin GET per device (never an IoT Hub query, which needs a role the API
 * is not granted), at most {@link CONNECTION_READ_CONCURRENCY} at a time. A
 * device whose twin cannot be read (no twin, a failure, the client's timeout)
 * is `unknown`; a twin read never fails the request.
 *
 * #806: the reads, taken together, get {@link CONNECTION_LOOKUP_BUDGET_MS}.
 * The client's own timeout is 10 s per call, and a slow hub held the Devices
 * page and every web Cook page for that long; past the budget a device is
 * `unknown` and the request answers. Each failed or timed-out read is one log
 * line with the device id and a fixed code (`DeviceTwinError.code` or
 * `timeout`), never the error's text; the summary line stays counts.
 */

/** How many twin GETs one request runs at once. */
export const CONNECTION_READ_CONCURRENCY = 8;

/** #806: how long one request waits for all its twin reads together. */
export const CONNECTION_LOOKUP_BUDGET_MS = 3_000;

/** What a device whose twin could not be read reports. */
const UNKNOWN_CONNECTION: DeviceConnection = Object.freeze({
  state: 'unknown',
  lastActivityAt: null,
}) as DeviceConnection;

/**
 * The twin's connection fields as a {@link DeviceConnection}.
 *
 * `lastActivityAt` is the later of two times the twin carries, both set only
 * by something the device itself did:
 *   - the top-level `lastActivityTime`, IoT Hub's own record of the device's
 *     last message. On this hub it does not move when an MQTT device connects
 *     and syncs its twin, and after telemetry it lags by minutes (HAR-143,
 *     Deploy Dev App run 45146229868: still unset 10 min after a fresh device's
 *     twin sync);
 *   - `properties.reported.$metadata.$lastUpdated`, when the device last
 *     wrote its reported properties. Only the device can write them, IoT Hub
 *     stamps the time as it accepts the write, and a direct twin GET returns it
 *     at once. The device reports on every connect (its claim code) and after
 *     each desired-property change.
 */
export function connectionFromTwin(
  twin: Partial<Pick<DeviceTwin, 'connectionState' | 'lastActivityTime' | 'reported'>>
): DeviceConnection {
  return {
    state:
      twin.connectionState === 'Connected'
        ? 'connected'
        : twin.connectionState === 'Disconnected'
          ? 'disconnected'
          : 'unknown',
    lastActivityAt: latest(
      hubTime(twin.lastActivityTime),
      hubTime(reportedLastUpdated(twin.reported))
    ),
  };
}

/** `properties.reported.$metadata.$lastUpdated`, when it is a string. */
function reportedLastUpdated(
  reported: Readonly<Record<string, unknown>> | undefined
): string | undefined {
  const metadata = reported?.['$metadata'];
  if (metadata === null || typeof metadata !== 'object') return undefined;
  const at = (metadata as Record<string, unknown>)['$lastUpdated'];
  return typeof at === 'string' ? at : undefined;
}

/**
 * A twin time as millisecond ISO-8601 UTC. IoT Hub sends
 * `0001-01-01T00:00:00Z` for "never"; that, a missing value and anything
 * unparseable are `null`.
 */
function hubTime(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return null;
  const date = new Date(ms);
  return date.getUTCFullYear() <= 1 ? null : date.toISOString();
}

/** The later of two ISO-8601 UTC times, either of which may be `null`. */
function latest(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/** How one device's twin read went; logged as counts. */
type ConnectionReadOutcome = 'connected' | 'disconnected' | 'unknown' | 'no_twin' | 'failed';

export type ConnectionReadCounts = Record<ConnectionReadOutcome, number>;

/**
 * One device's read. A `failed` read carries `code`: the
 * {@link DeviceTwinError} code, `timeout` when the budget ran out first, or
 * `unexpected_error` for anything else. Never the error's own text.
 */
interface ConnectionRead {
  readonly connection: DeviceConnection;
  readonly outcome: ConnectionReadOutcome;
  readonly code?: string;
}

/** What a device whose read had not answered when the budget ran out reports. */
const TIMED_OUT: ConnectionRead = Object.freeze({
  connection: UNKNOWN_CONNECTION,
  outcome: 'failed',
  code: 'timeout',
});

/** A fixed, loggable name for why a read failed. */
function failureCode(error: unknown): string {
  return error instanceof DeviceTwinError ? error.code : 'unexpected_error';
}

async function readOne(twins: DeviceTwinPort, deviceId: string): Promise<ConnectionRead> {
  try {
    const connection = connectionFromTwin(await twins.getTwin(deviceId));
    return { connection, outcome: connection.state };
  } catch (error) {
    if (error instanceof DeviceTwinError && error.isNotFound) {
      return { connection: UNKNOWN_CONNECTION, outcome: 'no_twin' };
    }
    return { connection: UNKNOWN_CONNECTION, outcome: 'failed', code: failureCode(error) };
  }
}

/**
 * Runs `task` over `items` with at most `limit` running at once, keeping the
 * input order in the result. `task` must not reject.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Each device id's read, in input order. `getTwins` is called once; if it
 * throws every device is `failed`. #806: the reads, taken together, get
 * `budgetMs`. When it runs out, a read still open (or not yet started) is
 * `failed` with code `timeout`, no further read starts, and this returns
 * without waiting for the open ones. Never rejects.
 */
async function readConnections(
  deviceIds: readonly string[],
  getTwins: () => DeviceTwinPort,
  limit: number,
  budgetMs: number
): Promise<ConnectionRead[]> {
  let twins: DeviceTwinPort;
  try {
    twins = getTwins();
  } catch (error) {
    const code = failureCode(error);
    return deviceIds.map(() => ({ connection: UNKNOWN_CONNECTION, outcome: 'failed', code }));
  }
  const reads = new Array<ConnectionRead | undefined>(deviceIds.length);
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      expired = true;
      resolve();
    }, budgetMs);
  });
  const all = mapWithConcurrency(
    deviceIds.map((_, index) => index),
    limit,
    async index => {
      if (expired) return;
      const read = await readOne(twins, deviceIds[index]);
      if (!expired) reads[index] = read;
    }
  );
  try {
    await Promise.race([all, budget]);
  } finally {
    clearTimeout(timer);
  }
  return deviceIds.map((_, index) => reads[index] ?? TIMED_OUT);
}

/** How {@link withConnections} reads and reports. */
export interface ConnectionReadOptions {
  /**
   * #806: receives one line per failed or timed-out read, naming the device
   * id and the failure's code. A twin 404 (`no_twin`) is not a failure.
   */
  readonly log: (line: string) => void;
  /** The route's name, the first word of each line, e.g. `getDevices`. */
  readonly label: string;
  readonly limit?: number;
  /** All the reads together; defaults to {@link CONNECTION_LOOKUP_BUDGET_MS}. */
  readonly budgetMs?: number;
}

/**
 * Each device with its `connection`, read from its twin. `getTwins` is called
 * once; if it throws (the hub hostname is not configured) every device is
 * `unknown`. A read that has not answered within the budget makes its device
 * `unknown` and is not waited for. Never rejects.
 */
export async function withConnections(
  devices: readonly Device[],
  getTwins: () => DeviceTwinPort,
  options: ConnectionReadOptions
): Promise<{ devices: Device[]; counts: ConnectionReadCounts }> {
  const counts: ConnectionReadCounts = {
    connected: 0,
    disconnected: 0,
    unknown: 0,
    no_twin: 0,
    failed: 0,
  };
  const reads = await readConnections(
    devices.map(device => device.id),
    getTwins,
    options.limit ?? CONNECTION_READ_CONCURRENCY,
    options.budgetMs ?? CONNECTION_LOOKUP_BUDGET_MS
  );
  reads.forEach((read, i) => {
    counts[read.outcome] += 1;
    if (read.code !== undefined) {
      options.log(
        `${options.label} connection lookup failed device=${devices[i].id} code=${read.code}`
      );
    }
  });
  return {
    devices: devices.map((device, i) => ({ ...device, connection: { ...reads[i].connection } })),
    counts,
  };
}

/** The counts as one log fragment, e.g. `connected=1 disconnected=0 …`. */
export function formatConnectionCounts(counts: ConnectionReadCounts): string {
  return (Object.keys(counts) as ConnectionReadOutcome[])
    .map(outcome => `${outcome}=${counts[outcome]}`)
    .join(' ');
}
