/**
 * #297 — the Device Silent Alarm rule (GLOSSARY.md: an Alarm for a Device
 * that is not Live during an Active Cook), with an injected clock. Pure: no
 * store, no timer. ./active-cook.ts stores it on the cook document (its
 * Alarms join the Cook's `alarms`, `heardAt` is `alarmsStored.deviceHeardAt`),
 * hears Readings arrived and checks it on ../device-silent-alarms.ts's timer;
 * ../alarm-notifications.ts sends its Notifications as for any Alarm.
 *
 * HEARD. `heardAt` is the server's clock when a Reading for the Cook last
 * arrived ({@link deviceSilentReadingArrived}). Arrival time, not the
 * Reading's own timestamp, because a Device back from a drop sends the
 * Readings it buffered: they arrive now but are stamped in the past, and they
 * must clear the Alarm without raising it again on the next check. This is a
 * different clock from ../../devices/device-state.ts, which ages the latest
 * Reading by its own timestamp to show how old the data is. So just after a
 * reconnect the Alarm can be cleared while `deviceState` still says Online or
 * Offline. Keep the two apart.
 *
 * NOT LIVE SINCE. The Device stops being Live one Live window after it was
 * last heard (../../devices/device-state.ts `liveWindowMs`: 3 reading intervals,
 * 90 s at the default 30 s), or at
 * the Cook's start when it was not heard during the Cook's first Live
 * window. Whichever is later.
 *
 * RAISED on the clock ({@link checkDeviceSilent}, given `now`): during an
 * Active Cook, when the Device has not been Live for {@link DEVICE_SILENT_MS}.
 * At 1:59 nothing; at 2:00 the Alarm is raised with `raisedAt` = `now`
 * (server clock: there is no Reading to stamp it). At most one Device Silent
 * Alarm is open at a time.
 *
 * CLEARED when a Reading arrives, at its arrival time. The count starts over
 * from that arrival, so a Device that falls silent again raises a new Alarm
 * 2 minutes after its next Live window ends.
 *
 * Every function returns the same object when nothing changed, so the caller
 * can skip the write. None mutates its arguments.
 */

/** How long a Device may be not Live during an Active Cook before the Alarm. */
export const DEVICE_SILENT_MS = 2 * 60 * 1000;

export interface DeviceSilentAlarm {
  /** `deviceSilent:<raisedAt>`. */
  readonly id: string;
  readonly kind: 'deviceSilent';
  /** Server clock. */
  readonly raisedAt: string;
  /** Server clock. */
  readonly acknowledgedAt?: string;
  /** Server clock: when a Reading arrived. */
  readonly clearedAt?: string;
}

export interface DeviceSilentState {
  readonly alarms: readonly DeviceSilentAlarm[];
  /** Server clock: when a Reading last arrived. */
  readonly heardAt?: string;
}

export interface DeviceSilentWatch {
  /** When the Cook started (server clock). */
  readonly startedAt: string;
  /** How long a Device stays Live after a Reading (`liveWindowMs`). */
  readonly liveWindowMs: number;
}

export function noDeviceSilence(): DeviceSilentState {
  return { alarms: [] };
}

export function openDeviceSilentAlarm(state: DeviceSilentState): DeviceSilentAlarm | undefined {
  return state.alarms.find(a => a.clearedAt === undefined);
}

/** When the Device stopped being Live, in ms since the epoch. */
export function notLiveSince(state: DeviceSilentState, watch: DeviceSilentWatch): number {
  const started = Date.parse(watch.startedAt);
  if (state.heardAt === undefined) return started;
  return Math.max(started, Date.parse(state.heardAt) + watch.liveWindowMs);
}

/** The state at `now` during an Active Cook: raises the Alarm once it is due. */
export function checkDeviceSilent(
  state: DeviceSilentState,
  watch: DeviceSilentWatch,
  now: Date
): DeviceSilentState {
  if (openDeviceSilentAlarm(state) !== undefined) return state;
  if (now.getTime() - notLiveSince(state, watch) < DEVICE_SILENT_MS) return state;
  const raisedAt = now.toISOString();
  return {
    ...state,
    alarms: [...state.alarms, { id: `deviceSilent:${raisedAt}`, kind: 'deviceSilent', raisedAt }],
  };
}

/**
 * The state after a Reading arrives at `at` (server clock), whatever its own
 * timestamp: records it as heard and clears the open Alarm. An arrival no
 * later than the one recorded changes nothing.
 */
export function deviceSilentReadingArrived(state: DeviceSilentState, at: Date): DeviceSilentState {
  if (state.heardAt !== undefined && at.getTime() <= Date.parse(state.heardAt)) return state;
  const heardAt = at.toISOString();
  return {
    alarms: state.alarms.map(a => (a.clearedAt === undefined ? { ...a, clearedAt: heardAt } : a)),
    heardAt,
  };
}
