import type {
  Alarm,
  AlarmKind,
  Cut,
  FoodPort,
  TemperatureReading,
} from '@meatgeekv2/api-interfaces';

import { toDisplayUnit, unitSymbol, type TemperatureUnit } from './target-alerts';

/**
 * The Alarm rule and its kinds: Smoker out of Range (#296, spec #293) and
 * Food Probe Lost (#298). Device Silent (#297) adds a kind to it.
 *
 * ALARM. Belongs to an Active Cook and is kept on it as history: its kind,
 * `raisedAt`, and once they happen `acknowledgedAt` and `clearedAt`. At most
 * one Alarm of a kind is open (not cleared) at a time; for Food Probe Lost,
 * one per Food Port. Stopping the Cook clears every open Alarm
 * ({@link clearAlarmsOnStop}).
 *
 * SMOKER OUT OF RANGE. Checked only on Readings from the one that made Smoker
 * Ready ready for the current Smoker Target on (./smoker-rule.ts, `readyAt`),
 * so warming up never raises one, even in the batch that made it ready.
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
 * pending again then, so nothing is counted until it is ready. Setting the
 * current Smoker Target again is no change and clears nothing. The Smoker
 * paths look only at Smoker out of Range Alarms; an open Alarm of another kind
 * neither blocks nor is cleared by them.
 *
 * As in the Smoker Ready rule, time for Readings is the Reading's own
 * timestamp, Readings are applied oldest first, a Reading without a Smoker
 * Probe temperature neither counts nor breaks a run, and a Reading no newer
 * than the newest one seen (`stored.seen`) is skipped.
 *
 * FOOD PROBE LOST. A Food Port that has a Cut sends no temperature (the
 * Reading has no finite value for it: unplugged or open circuit; the Device
 * sends both as an absent field) on every Reading for
 * {@link FOOD_PROBE_LOST_MS}: the Alarm is raised on the Reading that makes
 * it 30 seconds since the first one without, with that Reading's time, the
 * Food Port and the Cut on it. A Reading with a temperature for the Port
 * starts the count over. As above, it is raised on a Reading, never by the
 * clock alone. It clears when the Port reads again on two Readings in a row,
 * at the second one's time. A Food Port with no Cut never raises one; when
 * the Cut on a Port with an open Alarm leaves it (removed, or moved to
 * another Port), the next Reading clears the Alarm and the Port is counted
 * for its new Cut, if any, from that Reading. A probe that fell out of its
 * Cut still reads, so it is not a Food Probe Lost (spec #293). Readings are
 * applied oldest first. A Reading no newer than `stored.foodSeen` or
 * `stored.seen` is skipped (so a batch goes through this rule before the
 * Smoker's). `foodSeen` is written with a change to the counts or the
 * Alarms, and with every Reading applied while a Food Port is counted or has
 * an open Alarm, so a late Reading cannot restart or end a count; Readings
 * that change nothing while nothing is counted write nothing.
 * The Smoker paths neither clear nor block it, nor this one them.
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

/** How long a Food Port that has a Cut must send no temperature. */
export const FOOD_PROBE_LOST_MS = 30 * 1000;

/** How often an unacknowledged Alarm's Notification repeats. */
export const ALARM_REPEAT_MS = 2 * 60 * 1000;

/** The notification category of an Alarm: the iPhone app's Acknowledge action. */
export const ALARM_CATEGORY = 'ALARM_RAISED';

export type { Alarm, AlarmKind };

/** Stored only. */
export interface AlarmRuleStored {
  /** The first Reading of the current excursion while no Alarm is open. */
  readonly outSince?: string;
  /** The first Reading back inside while an Alarm is open. */
  readonly insideSince?: string;
  /** The newest Reading time looked at. */
  readonly seen?: string;
  /** Food Port → the first Reading without a temperature, while no Alarm is open for it. */
  readonly foodLostSince?: Readonly<Partial<Record<FoodPortKey, string>>>;
  /** Food Port → the first Reading back with a temperature, while an Alarm is open for it. */
  readonly foodBackSince?: Readonly<Partial<Record<FoodPortKey, string>>>;
  /** The newest Reading time the Food Probe Lost rule looked at. */
  readonly foodSeen?: string;
  /** Alarm id → when its last Notification was sent (server clock). */
  readonly notifiedAt?: Readonly<Record<string, string>>;
}

/** A Food Port as a stored record key. */
export type FoodPortKey = `${FoodPort}`;

/** What the Food Probe Lost rule needs of a Cut. */
export type FoodPortCut = Pick<Cut, 'id' | 'foodPort'>;

const FOOD_PORTS: readonly FoodPort[] = [1, 2, 3, 4];

export interface AlarmRuleState {
  readonly alarms: readonly Alarm[];
  readonly stored: AlarmRuleStored;
}

/**
 * What the rule needs of the Cook's Smoker (./smoker-rule.ts), taken after
 * `applySmokerReadings` has seen the same Readings.
 */
export interface SmokerWatch {
  /** °F, or `undefined` when the Cook has no Smoker Target. */
  readonly target: number | undefined;
  /** ±°F. */
  readonly range: number;
  /**
   * The Reading time Smoker Ready became ready for `target`, or `undefined`
   * while it is pending. Readings before it are warm-up and never count, even
   * in the batch that made it ready.
   */
  readonly readyAt: string | undefined;
}

export function noAlarms(): AlarmRuleState {
  return { alarms: [], stored: {} };
}

/** The open Alarm of `kind`, or of any kind when `kind` is not given. */
export function openAlarm(state: AlarmRuleState, kind?: AlarmKind): Alarm | undefined {
  return state.alarms.find(
    a => a.clearedAt === undefined && (kind === undefined || a.kind === kind)
  );
}

function isNewer(timestamp: string, than: string | undefined): boolean {
  return than === undefined || Date.parse(timestamp) > Date.parse(than);
}

function withStored(stored: AlarmRuleStored): AlarmRuleStored {
  const out: { -readonly [K in keyof AlarmRuleStored]: AlarmRuleStored[K] } = {};
  if (stored.outSince !== undefined) out.outSince = stored.outSince;
  if (stored.insideSince !== undefined) out.insideSince = stored.insideSince;
  if (stored.seen !== undefined) out.seen = stored.seen;
  if (stored.foodLostSince !== undefined && Object.keys(stored.foodLostSince).length > 0) {
    out.foodLostSince = stored.foodLostSince;
  }
  if (stored.foodBackSince !== undefined && Object.keys(stored.foodBackSince).length > 0) {
    out.foodBackSince = stored.foodBackSince;
  }
  if (stored.foodSeen !== undefined) out.foodSeen = stored.foodSeen;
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
    if (
      smoker.target === undefined ||
      smoker.readyAt === undefined ||
      Date.parse(reading.timestamp) < Date.parse(smoker.readyAt)
    ) {
      outSince = undefined;
      continue;
    }
    const outside = Math.abs(value - smoker.target) > smoker.range;
    const open = alarms.find(a => a.clearedAt === undefined && a.kind === 'smokerOutOfRange');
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

function foodTemp(reading: TemperatureReading, port: FoodPort): number | undefined {
  const value = reading[`food${port}Temp`];
  // Stryker disable next-line ConditionalExpression: Number.isFinite is false for every non-number, so `typeof` only narrows the type
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** The state after `readings`, for a Cook whose Cuts are `cuts` (see FOOD PROBE LOST above). */
export function applyFoodProbeAlarmReadings(
  state: AlarmRuleState,
  cuts: readonly FoodPortCut[],
  readings: readonly TemperatureReading[]
): AlarmRuleState {
  let alarms = state.alarms;
  const lostSince: Partial<Record<FoodPortKey, string>> = { ...state.stored.foodLostSince };
  const backSince: Partial<Record<FoodPortKey, string>> = { ...state.stored.foodBackSince };
  const smokerSeen = state.stored.seen;
  let newest = state.stored.foodSeen;
  const ordered = [...readings].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  for (const reading of ordered) {
    if (!isNewer(reading.timestamp, newest) || !isNewer(reading.timestamp, smokerSeen)) continue;
    newest = reading.timestamp;
    const at = reading.timestamp;
    for (const port of FOOD_PORTS) {
      const key: FoodPortKey = `${port}`;
      const cut = cuts.find(c => c.foodPort === port);
      const present = foodTemp(reading, port) !== undefined;
      // Stryker disable next-line ConditionalExpression: only a foodProbeLost Alarm has a foodPort, so the kind test never changes the match
      let open = alarms.find(
        a => a.clearedAt === undefined && a.kind === 'foodProbeLost' && a.foodPort === port
      );
      if (open !== undefined && open.cutId !== cut?.id) {
        const leaving = open;
        alarms = alarms.map(a => (a === leaving ? { ...a, clearedAt: at } : a));
        delete backSince[key];
        open = undefined;
      }
      if (cut === undefined) {
        delete lostSince[key];
        continue;
      }
      if (open !== undefined) {
        if (!present) {
          delete backSince[key];
        } else if (backSince[key] === undefined) {
          backSince[key] = at;
        } else {
          const clearing = open;
          alarms = alarms.map(a => (a === clearing ? { ...a, clearedAt: at } : a));
          delete backSince[key];
        }
        continue;
      }
      const since = lostSince[key];
      if (present) {
        delete lostSince[key];
      } else if (since === undefined) {
        lostSince[key] = at;
      } else if (Date.parse(at) - Date.parse(since) >= FOOD_PROBE_LOST_MS) {
        alarms = [
          ...alarms,
          {
            id: `foodProbeLost:${port}:${at}`,
            kind: 'foodProbeLost',
            raisedAt: at,
            foodPort: port,
            cutId: cut.id,
          },
        ];
        delete lostSince[key];
      }
    }
  }
  type Counts = Readonly<Partial<Record<FoodPortKey, string>>>;
  const same = (a: Counts | undefined, b: Counts): boolean =>
    FOOD_PORTS.every(port => a?.[`${port}`] === b[`${port}`]);
  const unchanged =
    alarms === state.alarms &&
    same(state.stored.foodLostSince, lostSince) &&
    same(state.stored.foodBackSince, backSince);
  // While a Food Port is counted or has an open Alarm, `foodSeen` moves with
  // every Reading applied, so a late Reading cannot restart or end that count.
  const inFlight =
    state.stored.foodLostSince !== undefined ||
    state.stored.foodBackSince !== undefined ||
    state.alarms.some(a => a.clearedAt === undefined && a.kind === 'foodProbeLost');
  if (newest === state.stored.foodSeen || (unchanged && !inFlight)) {
    return state;
  }
  return {
    alarms,
    stored: withStored({
      ...state.stored,
      foodLostSince: lostSince,
      foodBackSince: backSince,
      foodSeen: newest,
    }),
  };
}

/**
 * Clears at `at` the open Alarms `which` selects, and drops any half-counted
 * Smoker run, and with `food` any half-counted Food Port.
 */
function clearOpen(
  state: AlarmRuleState,
  at: string,
  which: (alarm: Alarm) => boolean,
  food = false
): AlarmRuleState {
  const s = state.stored;
  const clears = (a: Alarm): boolean => a.clearedAt === undefined && which(a);
  const foodCounts = food && (s.foodLostSince !== undefined || s.foodBackSince !== undefined);
  if (
    !state.alarms.some(clears) &&
    s.outSince === undefined &&
    s.insideSince === undefined &&
    !foodCounts
  ) {
    return state;
  }
  return {
    alarms: state.alarms.map(a => (clears(a) ? { ...a, clearedAt: at } : a)),
    stored: withStored({
      ...s,
      outSince: undefined,
      insideSince: undefined,
      ...(food ? { foodLostSince: undefined, foodBackSince: undefined } : {}),
    }),
  };
}

/**
 * The state after the Owner changes the Smoker Target from `from` to `to` at
 * `at` (server clock); `undefined` is no Smoker Target. Clears the open Smoker
 * out of Range Alarm only: other kinds do not depend on the Smoker Target.
 * Setting the value already current is no change (as in `changeSmokerTarget`,
 * Smoker Ready stays ready), so the Alarm stays open.
 */
export function clearAlarmsOnSmokerTargetChange(
  state: AlarmRuleState,
  change: { readonly from: number | undefined; readonly to: number | undefined },
  at: string
): AlarmRuleState {
  if (change.from === change.to) return state;
  return clearOpen(state, at, a => a.kind === 'smokerOutOfRange');
}

/** The state after the Cook stops at `at` (server clock): no Alarm of any kind is left open. */
export function clearAlarmsOnStop(state: AlarmRuleState, at: string): AlarmRuleState {
  return clearOpen(state, at, () => true, true);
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
  readonly alarm: Alarm & { readonly temperature: number };
  readonly cookName: string;
  readonly target: number;
  readonly unit: TemperatureUnit;
}): string {
  const symbol = unitSymbol(input.unit);
  const reading = `${toDisplayUnit(input.alarm.temperature, input.unit)} ${symbol}`;
  const target = `${toDisplayUnit(input.target, input.unit)} ${symbol}`;
  return `${input.cookName}: Smoker out of Range at ${reading} (target ${target})`;
}

/**
 * "Sunday cook: Food Probe Lost for Pork butt on Food Port 2", or without
 * the Cut once it is gone from the Cook.
 */
export function foodProbeLostText(input: {
  readonly alarm: Alarm;
  readonly cookName: string;
  readonly cuts: readonly Pick<Cut, 'id' | 'name'>[];
}): string {
  const port = `Food Port ${input.alarm.foodPort}`;
  const cut = input.cuts.find(c => c.id === input.alarm.cutId);
  return cut === undefined
    ? `${input.cookName}: Food Probe Lost on ${port}`
    : `${input.cookName}: Food Probe Lost for ${cut.name} on ${port}`;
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
