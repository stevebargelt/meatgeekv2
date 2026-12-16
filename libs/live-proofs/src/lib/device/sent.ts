/**
 * #966: what a send reported. simdevice prints one JSON line on stdout per
 * Reading it sent (`messageId`, `deviceId`, `timestamp`, `sentAt`); the twin
 * line and anything else is not a Reading.
 */

/** What a send sent: how many Readings, and the first and last Readings'
 *  timestamps (as simdevice stamped them), when there was one. */
export interface SentReport {
  readonly count: number;
  readonly first?: string;
  readonly last?: string;
}

/** The timestamp of a simdevice stdout value that is a Reading line. */
function readingTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const line: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  const { messageId, timestamp } = line;
  return typeof messageId === 'string' && typeof timestamp === 'string' ? timestamp : undefined;
}

/** The report of `values` (simdevice's parsed stdout lines), in order. */
export function reportOf(values: readonly unknown[]): SentReport {
  const stamps = values.map(readingTimestamp).filter((s): s is string => s !== undefined);
  if (stamps.length === 0) return { count: 0 };
  return { count: stamps.length, first: stamps[0], last: stamps[stamps.length - 1] };
}
