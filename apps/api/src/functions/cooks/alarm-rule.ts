import type { TemperatureReading } from '@meatgeekv2/api-interfaces';

import { toDisplayUnit, unitSymbol, type TemperatureUnit } from './target-alerts';

/**
 * The Alarm rule, and its first kind: Smoker out of Range (#296, spec #293).
 * Food Probe lost and Device silent (slices 4 and 5) add kinds to it.
 *
 * ALARM. Belongs to an Active Cook and is kept on it as history: its kind,
 * `raisedAt`, and once they happen `acknowledgedAt` and `clearedAt`. At most
 * one Alarm of a kind is open (not cleared) at a time. Stopping the Cook
 * clears the open Alarm ({@link clearAlarmsOnStop}).
 *
 * SMOKER OUT OF RANGE. Checked only while Smoker Ready is ready for the
 * current Smoker Target (./smoker-rule.ts), so warming up never raises one.
 * The Smoker Probe reads outside Smoker Target ± Smoker Range (edges are
 * inside) on every Reading for {@link OUT_OF_RANGE_MS}: the Alarm is raised on
 * the Reading that makes it 2 minutes since the first one outside, with that
 * Reading's time and Smoker Probe temperature. A Reading inside starts the
 * count over. It is raised on a Reading, never by the clock alone: without a
 * Reading nothing shows the Smoker is still out (silence is its own Alarm).
 * It clears when the Smoker Probe is back inside on two Readings in a row,
 * at the second one's time. Leaving again counts a new excursion and raises a
 * new Alarm. A Smoker Target change clears it and drops a half-counted
 * excursion ({@link clearAlarmsOnSmokerTargetChange}); Smoker Ready is
 * pending again then, so nothing is counted until it is ready.
 *
 * As in the Smoker Ready rule, time for Readings is the Reading's own
 * timestamp, Readings are applied oldest first, a Reading without a Smoker
 * Probe temperature neither counts nor breaks a run, and a Reading no newer
 * than the newest one seen (`stored.seen`) is skipped.
 *
 * NOTIFICATIONS. An open, unacknowledged Alarm is due as soon as it is raised
 * and again {@link ALARM_REPEAT_MS} after each Notification sent for it
 * (`stored.notifiedAt`, server clock), quiet hours included. The repeat runs
 * on the clock ({@link dueAlarmNotifications} takes `now`), so it goes out
 * without a new Reading. Acknowledging stops the repeats; the Alarm stays open
 * until the Smoker is back in Range. The push is time-sensitive, with category
 * {@link ALARM_CATEGORY} and the `alarmId` for the app's Acknowledge action.
 *
 * Every function returns the same object when nothing changed, so the caller
 * can skip the write. None mutates its arguments.
 */

/** How long the Smoker Probe must stay out of the Smoker Range. */
export const OUT_OF_RANGE_MS = 2 * 60 * 1000;

/** How often an unacknowledged Alarm's Notification repeats. */
export const ALARM_REPEAT_MS = 2 * 60 * 1000;

/** The notification category of an Alarm: the iPhone app's Acknowledge action. */
export const ALARM_CATEGORY = 'ALARM_RAISED';

export type AlarmKind = 'smokerOutOfRange';

export interface Alarm {
  /** `<kind>:<raisedAt>`: one Alarm of a kind is raised at a time. */
  readonly id: string;
  readonly kind: AlarmKind;
  /** The Reading that raised it (device clock). */
  readonly raisedAt: string;
  /** °F: the Smoker Probe on that Reading. */
  readonly temperature: number;
  /** Server clock. */
  readonly acknowledgedAt?: string;
  /** Reading time, or server clock for a Smoker Target change or a stop. */
  readonly clearedAt?: string;
}

/** Stored only. */
export interface AlarmRuleStored {
  /** The first Reading of the current excursion while no Alarm is open. */
  readonly outSince?: string;
  /** The first Reading back inside while an Alarm is open. */
  readonly insideSince?: string;
  /** The newest Reading time looked at. */
  readonly seen?: string;
  /** Alarm id → when its last Notification was sent (server clock). */
  readonly notifiedAt?: Readonly<Record<string, string>>;
}

export interface AlarmRuleState {
  readonly alarms: readonly Alarm[];
  readonly stored: AlarmRuleStored;
}

/** What the rule needs of the Cook's Smoker (./smoker-rule.ts). */
export interface SmokerWatch {
  /** °F, or `undefined` when the Cook has no Smoker Target. */
  readonly target: number | undefined;
  /** ±°F. */
  readonly range: number;
  /** Whether Smoker Ready is ready for `target`. */
  readonly ready: boolean;
}

export function noAlarms(): AlarmRuleState {
  return { alarms: [], stored: {} };
}

/** The open Alarm, if any. */
export function openAlarm(state: AlarmRuleState): Alarm | undefined {
  return state.alarms.find(a => a.clearedAt === undefined);
}

function isNewer(timestamp: string, than: string | undefined): boolean {
  return than === undefined || Date.parse(timestamp) > Date.parse(than);
}

function withStored(stored: AlarmRuleStored): AlarmRuleStored {
  const out: { -readonly [K in keyof AlarmRuleStored]: AlarmRuleStored[K] } = {};
  if (stored.outSince !== undefined) out.outSince = stored.outSince;
  if (stored.insideSince !== undefined) out.insideSince = stored.insideSince;
  if (stored.seen !== undefined) out.seen = stored.seen;
  if (stored.notifiedAt !== undefined && Object.keys(stored.notifiedAt).length > 0) {
    out.notifiedAt = stored.notifiedAt;
  }
  return out;
}

/** The state after `readings` (see the rule above). */
export function applySmokerAlarmReadings(
  state: AlarmRuleState,
  smoker: SmokerWatch,
  readings: readonly TemperatureReading[]
): AlarmRuleState {
  let alarms = state.alarms;
  let { outSince, insideSince, seen } = state.stored;
  const ordered = [...readings].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  for (const reading of ordered) {
    const value = reading.smokerTemp;
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    if (!isNewer(reading.timestamp, seen)) continue;
    seen = reading.timestamp;
    if (smoker.target === undefined || !smoker.ready) {
      outSince = undefined;
      continue;
    }
    const outside = Math.abs(value - smoker.target) > smoker.range;
    const open = alarms.find(a => a.clearedAt === undefined);
    if (open !== undefined) {
      if (outside) {
        insideSince = undefined;
      } else if (insideSince === undefined) {
        insideSince = reading.timestamp;
      } else {
        const clearedAt = reading.timestamp;
        alarms = alarms.map(a => (a === open ? { ...a, clearedAt } : a));
        insideSince = undefined;
      }
      continue;
    }
    if (!outside) {
      outSince = undefined;
    } else if (outSince === undefined) {
      outSince = reading.timestamp;
    } else if (Date.parse(reading.timestamp) - Date.parse(outSince) >= OUT_OF_RANGE_MS) {
      alarms = [
        ...alarms,
        {
          id: `smokerOutOfRange:${reading.timestamp}`,
          kind: 'smokerOutOfRange',
          raisedAt: reading.timestamp,
          temperature: value,
        },
      ];
      outSince = undefined;
      insideSince = undefined;
    }
  }

  const s = state.stored;
  if (
    alarms === state.alarms &&
    outSince === s.outSince &&
    insideSince === s.insideSince &&
    seen === s.seen
  ) {
    return state;
  }
  return { alarms, stored: withStored({ ...s, outSince, insideSince, seen }) };
}

/** Clears the open Alarm at `at` and drops any half-counted run. */
function clearOpen(state: AlarmRuleState, at: string): AlarmRuleState {
  const open = openAlarm(state);
  const s = state.stored;
  if (open === undefined && s.outSince === undefined && s.insideSince === undefined) {
    return state;
  }
  return {
    alarms: state.alarms.map(a => (a === open ? { ...a, clearedAt: at } : a)),
    stored: withStored({ ...s, outSince: undefined, insideSince: undefined }),
  };
}

/** The state after the Owner changes, clears or sets again the Smoker Target at `at` (server clock). */
export function clearAlarmsOnSmokerTargetChange(state: AlarmRuleState, at: string): AlarmRuleState {
  return clearOpen(state, at);
}

/** The state after the Cook stops at `at` (server clock): no Alarm is left open. */
export function clearAlarmsOnStop(state: AlarmRuleState, at: string): AlarmRuleState {
  return clearOpen(state, at);
}

/**
 * The state after the Owner acknowledges `alarmId` at `at` (server clock), or
 * `undefined` when the Cook has no such Alarm. An Alarm already acknowledged
 * or cleared is left as it is.
 */
export function acknowledgeAlarm(
  state: AlarmRuleState,
  alarmId: string,
  at: string
): AlarmRuleState | undefined {
  const alarm = state.alarms.find(a => a.id === alarmId);
  if (alarm === undefined) return undefined;
  if (alarm.acknowledgedAt !== undefined || alarm.clearedAt !== undefined) return state;
  return {
    ...state,
    alarms: state.alarms.map(a => (a === alarm ? { ...a, acknowledgedAt: at } : a)),
  };
}

/** The open, unacknowledged Alarms whose Notification is due at `now`. */
export function dueAlarmNotifications(state: AlarmRuleState, now: Date): Alarm[] {
  const notified = state.stored.notifiedAt ?? {};
  return state.alarms.filter(a => {
    if (a.clearedAt !== undefined || a.acknowledgedAt !== undefined) return false;
    const last = notified[a.id];
    return last === undefined || now.getTime() - Date.parse(last) >= ALARM_REPEAT_MS;
  });
}

/**
 * The state after a Notification for `alarmId` went out at `at`. Records of
 * Alarms no longer open are dropped.
 */
export function recordAlarmNotified(
  state: AlarmRuleState,
  alarmId: string,
  at: Date
): AlarmRuleState {
  const open = new Set(state.alarms.filter(a => a.clearedAt === undefined).map(a => a.id));
  if (!open.has(alarmId)) return state;
  const notifiedAt: Record<string, string> = {};
  for (const [id, sent] of Object.entries(state.stored.notifiedAt ?? {})) {
    if (open.has(id)) notifiedAt[id] = sent;
  }
  notifiedAt[alarmId] = at.toISOString();
  return { ...state, stored: withStored({ ...state.stored, notifiedAt }) };
}

/** "Sunday brisket: Smoker out of Range at 300 °F (target 225 °F)", in the device's unit. */
export function alarmText(input: {
  readonly alarm: Alarm;
  readonly cookName: string;
  readonly target: number;
  readonly unit: TemperatureUnit;
}): string {
  const symbol = unitSymbol(input.unit);
  const reading = `${toDisplayUnit(input.alarm.temperature, input.unit)} ${symbol}`;
  const target = `${toDisplayUnit(input.target, input.unit)} ${symbol}`;
  return `${input.cookName}: Smoker out of Range at ${reading} (target ${target})`;
}

/** The APNs payload of an Alarm's Notification. No token, no user id. */
export function alarmPayload(
  cookId: string,
  alarm: Alarm,
  title: string
): { aps: Record<string, unknown>; [key: string]: unknown } {
  return {
    aps: {
      alert: { title },
      sound: 'default',
      'interruption-level': 'time-sensitive',
      'thread-id': cookId,
      category: ALARM_CATEGORY,
    },
    cookId,
    alarmId: alarm.id,
  };
}
