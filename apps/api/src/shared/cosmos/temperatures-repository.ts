import type { Container } from '@azure/cosmos';
import type { SqlParameter } from '@azure/cosmos';
import type { TemperatureReading } from '@meatgeekv2/api-interfaces';

import { getCosmosAdapter } from './cosmos-adapter';
import { requestChargeOfError } from './request-charge';

/**
 * HAR-28 (MG-79 part 1) — reads telemetry from the `temperatures` container.
 *
 * WHO WRITES IT. Nothing in this app. IoT Hub's `cosmos-storage` routing endpoint
 * (apps/infrastructure/modules/iot-hub/main.tf) writes every device message
 * straight into the container. The container is partitioned on `/deviceId`, and
 * the endpoint stamps that top-level `deviceId` from the authenticated device id
 * (`partition_key_template = "{deviceid}"`).
 *
 * WHAT IS STORED. The IoT Hub envelope, not a TemperatureReading (a real one is
 * in docs/infrastructure/evidence/mg73-observed-routed-document.json):
 *
 *   { id, deviceId, iothub_name, Body, Properties, SystemProperties, _rid, _ts, ... }
 *
 * `Body` is the device payload in the data-pusher wire shape
 * (apps/data-pusher/internal/wire/types.go). `SystemProperties` is stamped by the
 * hub, and holds the authenticated `iothub-connection-device-id` and the
 * `iothub-enqueuedtime`.
 *
 * TRUST RULE (MG-73). A reading's device is `SystemProperties
 * ["iothub-connection-device-id"]`, never `Body.deviceId`: `Body` is whatever the
 * device chose to send. {@link toTemperatureReading} is the one place a stored
 * document becomes a reading, and it applies that rule.
 */

/** Hub-stamped system property names. Source-fixed text. */
const CONNECTION_DEVICE_ID = 'iothub-connection-device-id';
const ENQUEUED_TIME = 'iothub-enqueuedtime';

/** The temperature fields copied from `Body` when they are finite numbers. */
const TEMPERATURE_FIELDS = [
  'smokerTemp',
  'food1Temp',
  'food2Temp',
  'food3Temp',
  'food4Temp',
] as const satisfies readonly (keyof TemperatureReading)[];

/**
 * How many of the newest documents the current-reading query looks at. The
 * newest document that maps wins; unmappable ones (another device's identity in
 * this partition, a non-JSON body) are skipped. Ten bounds the RU when the head
 * of the partition is junk.
 */
export const LATEST_READING_CANDIDATES = 10;

/**
 * #505 — every ORDER BY on the enqueued time leads with `c.deviceId`, so the
 * temperatures container's (`/deviceId`, `iothub-enqueuedtime`) composite index
 * serves it (apps/infrastructure/modules/cosmos-db/main.tf). Ordered by the
 * enqueued time alone, Cosmos walks the single-property range index, which
 * holds every device's readings, so a page cost grew with the readings other
 * devices sent in the time it covers. Cosmos refuses a two-property ORDER BY
 * with no composite index to serve it.
 */
const ORDER_BY_ENQUEUED_TIME = (direction: 'ASC' | 'DESC') =>
  `ORDER BY c.deviceId ${direction}, c.SystemProperties["${ENQUEUED_TIME}"] ${direction}`;

/** The newest-first query over one device's partition. */
export const LATEST_READING_QUERY =
  `SELECT TOP ${LATEST_READING_CANDIDATES} * FROM c WHERE c.deviceId = @deviceId ` +
  ORDER_BY_ENQUEUED_TIME('DESC');

/**
 * HAR-136 — {@link LATEST_READING_QUERY} bounded below by `@notBefore`
 * (inclusive) on the hub-stamped `iothub-enqueuedtime`, the field the history
 * window uses. The bound is inside the query, so `TOP` counts only documents
 * at or after it.
 */
export const LATEST_READING_NOT_BEFORE_QUERY =
  `SELECT TOP ${LATEST_READING_CANDIDATES} * FROM c WHERE c.deviceId = @deviceId ` +
  `AND c.SystemProperties["${ENQUEUED_TIME}"] >= @notBefore ` +
  ORDER_BY_ENQUEUED_TIME('DESC');

/** HAR-136 — how the current-reading query is bounded. */
export interface LatestReadingOptions {
  /**
   * Inclusive lower bound on `iothub-enqueuedtime`, normalised with
   * `new Date(x).toISOString()`: the owner's `claimedAt`. Absent: no bound.
   */
  readonly notBefore?: string;
}

/**
 * HAR-35 (MG-79 part 2) — what a history page is filtered on. `startTime` and
 * `endTime` must already be normalised with `new Date(x).toISOString()` (UTC,
 * millisecond precision), the form IoT Hub stamps `iothub-enqueuedtime` in, so
 * the string comparison in the query is a time comparison.
 */
export interface TemperatureHistoryFilter {
  readonly deviceId: string;
  /** Strict tag match on `Body.cookId`; not a time window. */
  readonly cookId?: string;
  /** Inclusive lower bound on `iothub-enqueuedtime`. */
  readonly startTime?: string;
  /** Exclusive upper bound on `iothub-enqueuedtime`. */
  readonly endTime?: string;
}

/**
 * The WHERE clause of the history page query. It carries everything SQL can
 * express of {@link toTemperatureReading}'s exclusion rules: the hub identity
 * must be the partition's device, and `Body` must be a JSON object. The window
 * is on the hub-stamped enqueued time, never the device-supplied
 * `Body.timestamp`.
 */
export function historyPredicate(filter: TemperatureHistoryFilter): {
  readonly where: string;
  readonly parameters: SqlParameter[];
} {
  const clauses = [
    'c.deviceId = @deviceId',
    `c.SystemProperties["${CONNECTION_DEVICE_ID}"] = @deviceId`,
    'IS_OBJECT(c.Body)',
  ];
  const parameters: SqlParameter[] = [{ name: '@deviceId', value: filter.deviceId }];
  if (filter.cookId !== undefined) {
    clauses.push('c.Body.cookId = @cookId');
    parameters.push({ name: '@cookId', value: filter.cookId });
  }
  if (filter.startTime !== undefined) {
    clauses.push(`c.SystemProperties["${ENQUEUED_TIME}"] >= @startTime`);
    parameters.push({ name: '@startTime', value: filter.startTime });
  }
  if (filter.endTime !== undefined) {
    clauses.push(`c.SystemProperties["${ENQUEUED_TIME}"] < @endTime`);
    parameters.push({ name: '@endTime', value: filter.endTime });
  }
  return { where: clauses.join(' AND '), parameters };
}

/**
 * HAR-75 — the history query, oldest enqueued time first. There is no `OFFSET`
 * and no `LIMIT`: the page size is the SDK's `maxItemCount` and the position
 * is the SDK continuation token, so a deep page costs what the first one does.
 * The ORDER BY is {@link ORDER_BY_ENQUEUED_TIME}'s.
 */
export function historyPageQuery(filter: TemperatureHistoryFilter) {
  const { where, parameters } = historyPredicate(filter);
  return {
    query: `SELECT * FROM c WHERE ${where} ${ORDER_BY_ENQUEUED_TIME('ASC')}`,
    parameters,
  };
}

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isDateString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value));
}

/**
 * Projects one stored IoT Hub document onto a {@link TemperatureReading}, or
 * `null` when it cannot be one for `partitionDeviceId`:
 *
 *   - `null` if `SystemProperties["iothub-connection-device-id"]` is missing or
 *     differs from `partitionDeviceId`, if `Body` is not a JSON object (IoT Hub
 *     stores a non-JSON payload as a base64 string), or if no timestamp can be
 *     found (see below);
 *   - `deviceId` is the `SystemProperties` id. `Body.deviceId` is ignored;
 *   - `timestamp` is `Body.timestamp` when it is a string that parses as a date,
 *     else `SystemProperties["iothub-enqueuedtime"]` (which must parse too);
 *   - `cookId` is `Body.cookId` when it is a non-empty string;
 *   - `smokerTemp`, `food1Temp`…`food4Temp` are copied when finite numbers and
 *     omitted otherwise.
 *
 * Nothing else is copied: no `_` key, no `SystemProperties`, `Properties`,
 * `iothub_name`, `id`, or unmodelled `Body` field.
 */
export function toTemperatureReading(
  document: unknown,
  partitionDeviceId: string
): TemperatureReading | null {
  if (!isJsonObject(document)) {
    return null;
  }
  const system = document['SystemProperties'];
  if (!isJsonObject(system)) {
    return null;
  }
  const deviceId = system[CONNECTION_DEVICE_ID];
  if (typeof deviceId !== 'string' || deviceId.length === 0 || deviceId !== partitionDeviceId) {
    return null;
  }
  const body = document['Body'];
  if (!isJsonObject(body)) {
    return null;
  }

  const timestamp = isDateString(body['timestamp'])
    ? body['timestamp']
    : isDateString(system[ENQUEUED_TIME])
      ? system[ENQUEUED_TIME]
      : undefined;
  if (timestamp === undefined) {
    return null;
  }

  const reading: TemperatureReading = { deviceId, timestamp };
  const cookId = body['cookId'];
  if (typeof cookId === 'string' && cookId.length > 0) {
    reading.cookId = cookId;
  }
  for (const field of TEMPERATURE_FIELDS) {
    const value = body[field];
    if (typeof value === 'number' && Number.isFinite(value)) {
      reading[field] = value;
    }
  }
  return reading;
}

/** The newest reading for a device, with the RU the query cost. */
export type LatestReading =
  | {
      readonly status: 'found';
      readonly reading: TemperatureReading;
      readonly requestCharge: number;
    }
  | { readonly status: 'none'; readonly requestCharge: number };

/** One page of history readings, with the RU the page query cost. */
export interface HistoryPage {
  readonly readings: TemperatureReading[];
  /** Opaque token for the next page; `undefined` when the query is drained. */
  readonly continuationToken?: string;
  readonly requestCharge: number;
}

/** How a history page is addressed: a page size and, after the first page,
 *  the token the previous page returned. */
export interface HistoryPageOptions {
  readonly limit: number;
  readonly continuationToken?: string;
}

/**
 * HAR-75 — the caller sent a continuation token Cosmos would not resume from
 * (garbled, truncated, or from another query). The handler answers 400.
 * Carries only the RU the refused call reported, never the SDK's error text.
 */
export class InvalidContinuationTokenError extends Error {
  constructor(readonly requestCharge: number | undefined) {
    super('invalid continuation token');
    this.name = 'InvalidContinuationTokenError';
  }
}

/** The numeric status on a thrown error, read without its text. */
function statusCodeOf(error: unknown): number | undefined {
  const reported = error as { code?: unknown; statusCode?: unknown } | null | undefined;
  for (const value of [reported?.statusCode, reported?.code]) {
    if (typeof value === 'number') {
      return value;
    }
  }
  return undefined;
}

/**
 * HAR-75 — whether a failure on a tokened history page means Cosmos refused
 * the token. A 400 from the engine, or a client-side parse failure, which has
 * no status and no string `code` (a `SyntaxError`, a plain `Error`). A
 * connection-level SDK failure carries a string `code` (`ECONNREFUSED`,
 * `ECONNRESET`, `ETIMEDOUT`, `TimeoutError`) and is the dependency's fault,
 * not the caller's: it propagates and the handler answers 500.
 */
function isRefusedToken(error: unknown): boolean {
  const status = statusCodeOf(error);
  if (status !== undefined) {
    return status === 400;
  }
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code !== 'string';
}

export class TemperaturesRepository {
  /**
   * @param container the temperatures container from the shared adapter
   *   (`adapter.getTemperaturesContainer()`). Injected so unit tests run against
   *   a fake with no Azure and no credentials.
   */
  constructor(private readonly container: Container) {}

  /**
   * The newest document in `deviceId`'s partition that maps to a reading. One
   * single-partition query ({@link LATEST_READING_QUERY}, `partitionKey:
   * deviceId`), newest `iothub-enqueuedtime` first; never cross-partition.
   *
   * HAR-136: with `notBefore`, only documents enqueued at or after it count
   * ({@link LATEST_READING_NOT_BEFORE_QUERY}); none there is `none`.
   *
   * Callers must have checked that the caller owns `deviceId` first.
   */
  async getLatestReading(
    deviceId: string,
    options: LatestReadingOptions = {}
  ): Promise<LatestReading> {
    const parameters: SqlParameter[] = [{ name: '@deviceId', value: deviceId }];
    if (options.notBefore !== undefined) {
      parameters.push({ name: '@notBefore', value: options.notBefore });
    }
    const response = await this.container.items
      .query<JsonObject>(
        {
          query:
            options.notBefore === undefined
              ? LATEST_READING_QUERY
              : LATEST_READING_NOT_BEFORE_QUERY,
          parameters,
        },
        { partitionKey: deviceId, maxItemCount: LATEST_READING_CANDIDATES }
      )
      .fetchAll();
    const requestCharge = response.requestCharge;
    for (const document of response.resources) {
      const reading = toTemperatureReading(document, deviceId);
      if (reading) {
        return { status: 'found', reading, requestCharge };
      }
    }
    return { status: 'none', requestCharge };
  }

  /**
   * HAR-75 — one page of the history query ({@link historyPageQuery}), oldest
   * enqueued time first, each document through {@link toTemperatureReading}.
   * A document that still maps to `null` is dropped, so a page can hold fewer
   * than `limit` readings while there are more. One single-partition query
   * (`partitionKey: deviceId`), one `fetchNext`: `maxItemCount` is the page
   * size and the SDK continuation token is the position. No COUNT is issued.
   *
   * A token Cosmos refuses ({@link isRefusedToken}: a 400, or a client-side
   * parse failure with no status and no string `code`) throws
   * {@link InvalidContinuationTokenError}. A network failure (string `code`),
   * any other status, and every failure without a token propagate as they are.
   *
   * Callers must have checked that the caller owns the device first.
   */
  async getReadingsPage(
    filter: TemperatureHistoryFilter,
    options: HistoryPageOptions
  ): Promise<HistoryPage> {
    let response;
    try {
      response = await this.container.items
        .query<JsonObject>(historyPageQuery(filter), {
          partitionKey: filter.deviceId,
          maxItemCount: options.limit,
          continuationToken: options.continuationToken,
        })
        .fetchNext();
    } catch (error) {
      if (options.continuationToken !== undefined && isRefusedToken(error)) {
        throw new InvalidContinuationTokenError(requestChargeOfError(error));
      }
      throw error;
    }
    const readings: TemperatureReading[] = [];
    for (const document of response.resources) {
      const reading = toTemperatureReading(document, filter.deviceId);
      if (reading) {
        readings.push(reading);
      }
    }
    return {
      readings,
      continuationToken: response.hasMoreResults ? response.continuationToken : undefined,
      requestCharge: response.requestCharge,
    };
  }
}

/** The repository wired to the shared adapter's temperatures container. */
export function getTemperaturesRepository(): TemperaturesRepository {
  return new TemperaturesRepository(getCosmosAdapter().getTemperaturesContainer());
}
