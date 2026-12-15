import type { components } from '@meatgeekv2/api-specs/types';
import { connectionText } from '../devices/connection';
import type { ConnectionStatus } from './live-connection';

type DeviceState = components['schemas']['DeviceState'];

/** A device with no `pollingInterval` is polled every 30 s (the API's default). */
const DEFAULT_READING_INTERVAL_S = 30;
/** While the Device is not Live, its state is read again this often (ms). */
export const REREAD_DEVICE_MS = 30_000;

/**
 * #297: `live`, `online` and `offline` are the Device's states (GLOSSARY.md);
 * `unknown` is "Status unknown". `connecting`, `reconnecting` and
 * `signed-out` are the app's own connection to SignalR, not the Device's.
 */
type PanelState =
  | 'connecting'
  | 'reconnecting'
  | 'signed-out'
  | 'live'
  | 'online'
  | 'offline'
  | 'unknown';

/**
 * When the panel last read the Device (GET /devices/{id}, epoch ms) and
 * whether the Device was Live then. The panel keeps it between renders and
 * hands it back to the model each time.
 */
export interface DeviceRead {
  readonly at: number;
  readonly live: boolean;
}

export interface LivePanelInput {
  /** The app's connection to SignalR. */
  readonly connection: ConnectionStatus;
  /** The latest Reading's time (ISO), or none yet. */
  readonly latestReadingAt: string | undefined;
  /** The Device's reading interval in seconds (`configuration.pollingInterval`), when known. */
  readonly readingIntervalS: number | undefined;
  /**
   * What GET /devices/{id} last said of the Device's state, when it has
   * answered. Only `online` and `offline` count: Live is judged here, from
   * the Reading on screen.
   */
  readonly reportedState: DeviceState | undefined;
  /** The contract's Live window, in reading intervals (`LIVE_WINDOW_INTERVALS`). */
  readonly liveWindowIntervals: number;
  /** The current time, epoch ms. */
  readonly now: number;
  /** The panel's last read of the Device. */
  readonly deviceRead: DeviceRead;
}

interface LivePanelView {
  /** The badge's state, the panel's `data-state`. */
  readonly state: PanelState;
  /** The badge's text: "Live · last Reading 2 s ago", "Connecting…". */
  readonly badge: string;
  /** The latest Reading's age in ms (never below 0), or none without a Reading. */
  readonly readingAgeMs: number | undefined;
  /**
   * The Device read the panel should hold from now on. The same object it
   * was given while nothing changes; an `at` later than the given one means
   * "read the Device now". While Live it never reads again; once the Device
   * stops being Live it reads at once, then every 30 s while it is not Live.
   */
  readonly deviceRead: DeviceRead;
}

/**
 * #956: the web live panel's state, judged without rendering. Connected, the
 * Device is Live while the latest Reading is at most the contract's Live
 * window (LiveWindowIntervals reading intervals) old; otherwise it is what
 * GET /devices/{id} last said IoT Hub reports (Online or Offline), and
 * "Status unknown" when that is not known. The badge adds the Reading's age in
 * the Devices list's words: "Online · last Reading 2 min 0 s ago". The cases
 * it is held to: libs/api-specs/device-state/cases.json.
 */
export function livePanel(input: LivePanelInput): LivePanelView {
  const { now } = input;
  const readingAt =
    input.latestReadingAt === undefined ? Number.NaN : Date.parse(input.latestReadingAt);
  const readingAgeMs = Number.isNaN(readingAt) ? undefined : Math.max(0, now - readingAt);
  const intervalS = input.readingIntervalS ?? DEFAULT_READING_INTERVAL_S;
  const liveWindowMs = input.liveWindowIntervals * intervalS * 1000;
  const live = readingAgeMs !== undefined && readingAgeMs <= liveWindowMs;
  return {
    ...badge(input, live),
    readingAgeMs,
    deviceRead: nextDeviceRead(input.deviceRead, live, now),
  };
}

function badge(input: LivePanelInput, live: boolean): { state: PanelState; badge: string } {
  switch (input.connection) {
    case 'connecting':
      return { state: 'connecting', badge: 'Connecting…' };
    case 'reconnecting':
      return { state: 'reconnecting', badge: 'Reconnecting…' };
    case 'signed-out':
      return { state: 'signed-out', badge: 'Sign in again' };
    case 'connected':
      return deviceBadge(input, live);
  }
}

/** Connected: Live from the Reading on screen, else what GET /devices/{id} last said. */
function deviceBadge(input: LivePanelInput, live: boolean): { state: PanelState; badge: string } {
  const reported = input.reportedState;
  const state = live
    ? 'live'
    : reported === 'online' || reported === 'offline'
      ? reported
      : undefined;
  return {
    state: state ?? 'unknown',
    badge: connectionText({ state, latestReadingAt: input.latestReadingAt ?? null }, input.now),
  };
}

/** #297: while Live, never read the Device; once not Live, read it now, then every 30 s. */
function nextDeviceRead(previous: DeviceRead, live: boolean, now: number): DeviceRead {
  if (live) return previous.live ? previous : { at: previous.at, live: true };
  if (previous.live || now - previous.at >= REREAD_DEVICE_MS) return { at: now, live: false };
  return previous;
}
