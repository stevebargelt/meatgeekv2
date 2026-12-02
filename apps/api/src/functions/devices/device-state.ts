import type { DeviceConnectionState } from '@meatgeekv2/api-interfaces';

import { DEFAULT_DEVICE_CONFIGURATION } from '../../shared/cosmos/devices-repository';

/**
 * #297 — a Device's state (GLOSSARY.md): **Live**, **Online** or **Offline**.
 *
 * LIVE: the Device's latest Reading is at most {@link LIVE_AFTER_INTERVALS}
 * reading intervals old at `now`: 90 s at the API's default 30 s interval,
 * 15 s at a 5 s interval. The web live panel uses the same 3 × interval
 * (apps/web/src/live/live-panel.tsx `STALE_AFTER_INTERVALS`).
 * Live outranks Online, and it is judged on the Reading alone: a recent
 * Reading is Live even when IoT Hub's twin could not be read.
 * ONLINE: not Live, and IoT Hub says the Device is connected.
 * OFFLINE: not Live, and IoT Hub says it is not connected.
 *
 * When neither a recent Reading nor IoT Hub answers (the twin could not be
 * read), MeatGeek does not know: that is `undefined`, shown as "Status
 * unknown", and is not a Device state.
 *
 * The Reading's age is the server's `now` less the Reading's own timestamp
 * (device clock). A Reading stamped ahead of the server's clock is age 0. IoT
 * Hub's `lastActivityTime` is never used here: it lags by minutes
 * (./device-connection.ts).
 */

export type DeviceState = 'live' | 'online' | 'offline';

/**
 * The reading interval a Device has before its Owner sets one (seconds): the
 * API's `DEFAULT_DEVICE_CONFIGURATION.pollingInterval`.
 */
export const DEFAULT_READING_INTERVAL_S = DEFAULT_DEVICE_CONFIGURATION.pollingInterval;

/** How many reading intervals the latest Reading may be old and still Live. */
export const LIVE_AFTER_INTERVALS = 3;

/** How old the latest Reading may be, in ms, for a Device to be Live. */
export function liveWindowMs(readingIntervalS: number = DEFAULT_READING_INTERVAL_S): number {
  const interval =
    Number.isFinite(readingIntervalS) && readingIntervalS > 0
      ? readingIntervalS
      : DEFAULT_READING_INTERVAL_S;
  return LIVE_AFTER_INTERVALS * interval * 1000;
}

export interface DeviceStateInput {
  /** What IoT Hub says (./device-connection.ts). */
  readonly connection: DeviceConnectionState;
  /** The latest Reading's timestamp, or `undefined` when there is none. */
  readonly latestReadingAt: string | undefined;
  /** Seconds; the Device's `configuration.pollingInterval`. */
  readonly readingIntervalS?: number;
  readonly now: Date;
}

/** The Device's state at `now`, or `undefined` when MeatGeek could not ask IoT Hub. */
export function deviceState(input: DeviceStateInput): DeviceState | undefined {
  if (input.latestReadingAt !== undefined) {
    const at = Date.parse(input.latestReadingAt);
    if (
      !Number.isNaN(at) &&
      Math.max(0, input.now.getTime() - at) <= liveWindowMs(input.readingIntervalS)
    ) {
      return 'live';
    }
  }
  switch (input.connection) {
    case 'connected':
      return 'online';
    case 'disconnected':
      return 'offline';
    default:
      return undefined;
  }
}
