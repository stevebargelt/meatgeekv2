import type { Device } from '../api/client';
import { formatDuration } from '../live/format';

/** #297: a Device's state and latest Reading time, as GET /devices reports it. */
export type DeviceLiveness = NonNullable<Device['liveness']>;

/** The words a device row states its Device's state in (GLOSSARY.md). */
export const CONNECTION_TEXT = {
  live: 'Live',
  online: 'Online',
  offline: 'Offline',
  unknown: 'Status unknown',
  noReadings: 'no Readings yet',
} as const;

/** "last Reading 3 min 4 s ago", in the live panel's duration style. */
export function lastReading(latestReadingAt: string, now: number): string {
  return `last Reading ${formatDuration(now - Date.parse(latestReadingAt))} ago`;
}

/**
 * #297: what a device row says about its Device, relative to `now` (epoch ms,
 * from the page's injected clock): the state, then the latest Reading's age.
 *   - "Live · last Reading <age> ago", "Online · …", "Offline · …";
 *   - "Online · no Readings yet" and "Offline · no Readings yet";
 *   - "Status unknown", plus " · last Reading <age> ago" when there is one
 *     (MeatGeek could not ask IoT Hub; it is not a Device state).
 * The age is the latest Reading's, never IoT Hub's `lastActivityAt`, which
 * lags by minutes.
 */
export function connectionText(liveness: DeviceLiveness | undefined, now: number): string {
  const at = liveness?.latestReadingAt ?? null;
  const age = at !== null && !Number.isNaN(Date.parse(at)) ? lastReading(at, now) : null;
  const state = liveness?.state;
  if (state === undefined) {
    return age === null ? CONNECTION_TEXT.unknown : `${CONNECTION_TEXT.unknown} · ${age}`;
  }
  return `${CONNECTION_TEXT[state]} · ${age ?? CONNECTION_TEXT.noReadings}`;
}
