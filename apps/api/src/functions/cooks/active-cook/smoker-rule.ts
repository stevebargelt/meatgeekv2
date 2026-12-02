import type {
  SmokerReady,
  SmokerTargetChange,
  TemperatureReading,
} from '@meatgeekv2/api-interfaces';

import { toDisplayUnit, unitSymbol, type TemperatureUnit } from '../target-alerts';
import type { SmokerReadyStored } from './stored-types';

/**
 * The Smoker Target, Smoker Range and Smoker Ready rule (#295, spec #293).
 *
 * SMOKER TARGET. A Cook has one at a time and it changes during the Cook. Its
 * history is kept: every value the Owner set, with when (server clock); the
 * last one is current. A Cook may start without one. Acknowledging a Milestone
 * that carries a Smoker Target (./milestone-rule.ts `acknowledgeMilestone`)
 * applies it here with `changeSmokerTarget`, so it joins the history too.
 *
 * SMOKER RANGE. ±°F around the current Smoker Target, per Cook, set at start
 * from the Owner's default (`UserPreferences.defaultSmokerRange`, else
 * {@link DEFAULT_SMOKER_RANGE}) and changeable during the Cook. It moves with
 * the Smoker Target.
 *
 * SMOKER READY. Pending until the Smoker Probe reads inside Smoker Target ±
 * Smoker Range (edges included) on two Readings in a row; a Reading outside
 * starts the count over, a Reading without a Smoker Probe temperature neither
 * counts nor breaks the run. Then it is ready, and stays ready for that
 * Smoker Target, whatever the Smoker does next: the Notification goes once per
 * Smoker Target. Changing the Smoker Target makes it pending again; changing
 * only the Smoker Range does not. Smoker out of Range (#296) is checked only
 * while it is ready, so warming up after a raise never raises an Alarm.
 *
 * As in the Milestone rule, time for Readings is the Reading's own timestamp
 * and Readings are applied oldest first. The newest Reading time the rule has
 * looked at, inside the Smoker Range or not, ready or not, is kept in
 * `stored.seen`, and a Reading no newer than it is skipped. So a Reading the
 * event hub redelivers, or one that arrives late, never counts: not for the
 * run of two, which a Reading outside the range has broken, and not for a new
 * Smoker Target after a change. As for Milestones, the caller passes only the
 * Readings that belong to the Cook by time (#586): from its Device, taken
 * within `[startTime, endTime)`, whatever cook id the Device stamped on them
 * (./active-cook/active-cook.ts `readingsOfCook`).
 *
 * Every function returns the same object when nothing changed, so the caller
 * can skip the write. None mutates its arguments.
 */

/** ±°F: the Smoker Range when the Owner has not set a default. */
export const DEFAULT_SMOKER_RANGE = 25;

export const SMOKER_TARGET_MAX = 1000;
export const SMOKER_RANGE_MAX = 200;

export interface SmokerRuleState {
  readonly smokerTargets: readonly SmokerTargetChange[];
  readonly smokerRange: number;
  readonly smokerReady: SmokerReady;
  /** Stored only. */
  readonly stored: SmokerReadyStored;
}

/** Why `value` cannot be a Smoker Target, or `undefined` when it can. */
export function invalidSmokerTarget(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 'The Smoker Target must be a number';
  }
  if (value <= 0 || value > SMOKER_TARGET_MAX) {
    return `The Smoker Target must be above 0 and at most ${SMOKER_TARGET_MAX} °F`;
  }
  return undefined;
}

/** Why `value` cannot be a Smoker Range, or `undefined` when it can. */
export function invalidSmokerRange(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 'The Smoker Range must be a number';
  }
  if (value <= 0 || value > SMOKER_RANGE_MAX) {
    return `The Smoker Range must be above 0 and at most ${SMOKER_RANGE_MAX} °F`;
  }
  return undefined;
}

/**
 * A Cook's state at start, at `at`. The Smoker Range is the one given for
 * the Cook, else the Owner's default, else {@link DEFAULT_SMOKER_RANGE}.
 * Assumes the values passed validation.
 */
export function startSmoker(input: {
  readonly smokerTarget?: number;
  readonly smokerRange?: number;
  readonly ownerDefaultRange?: number;
  readonly at: string;
}): SmokerRuleState {
  return {
    smokerTargets:
      input.smokerTarget === undefined
        ? []
        : [{ temperature: input.smokerTarget, setAt: input.at }],
    smokerRange: input.smokerRange ?? input.ownerDefaultRange ?? DEFAULT_SMOKER_RANGE,
    smokerReady: { state: 'pending' },
    stored: {},
  };
}

/** The current Smoker Target, °F, or `undefined` when the Cook has none. */
export function currentSmokerTarget(
  state: Pick<SmokerRuleState, 'smokerTargets'>
): number | undefined {
  return state.smokerTargets[state.smokerTargets.length - 1]?.temperature;
}

function isNewer(timestamp: string, than: string | undefined): boolean {
  return than === undefined || Date.parse(timestamp) > Date.parse(than);
}

/**
 * The state after the Owner sets the Smoker Target to `temperature` at `at`:
 * appended to the history, and Smoker Ready pending again. A half-counted
 * Reading is dropped; `stored.seen` is kept. Setting the value already current
 * changes nothing.
 */
export function changeSmokerTarget(
  state: SmokerRuleState,
  temperature: number,
  at: string
): SmokerRuleState {
  if (currentSmokerTarget(state) === temperature) return state;
  const seen = state.stored.seen;
  return {
    ...state,
    smokerTargets: [...state.smokerTargets, { temperature, setAt: at }],
    smokerReady: { state: 'pending' },
    stored: seen === undefined ? {} : { seen },
  };
}

/** The state after the Owner sets the Smoker Range to ±`range` °F. Smoker Ready is kept. */
export function changeSmokerRange(state: SmokerRuleState, range: number): SmokerRuleState {
  return state.smokerRange === range ? state : { ...state, smokerRange: range };
}

/** The state after `readings` (see the rule above). */
export function applySmokerReadings(
  state: SmokerRuleState,
  readings: readonly TemperatureReading[]
): SmokerRuleState {
  const target = currentSmokerTarget(state);
  let seen = state.stored.seen;
  let pending = state.stored.pending;
  let ready = state.smokerReady;
  const ordered = [...readings].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  for (const reading of ordered) {
    const value = reading.smokerTemp;
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    if (!isNewer(reading.timestamp, seen)) continue;
    seen = reading.timestamp;
    if (target === undefined || ready.state === 'ready') continue;
    if (Math.abs(value - target) > state.smokerRange) {
      pending = undefined;
    } else if (pending === undefined) {
      pending = reading.timestamp;
    } else {
      ready = { state: 'ready', readyAt: reading.timestamp, temperature: value };
      pending = undefined;
    }
  }

  if (
    seen === state.stored.seen &&
    pending === state.stored.pending &&
    ready === state.smokerReady
  ) {
    return state;
  }
  const stored: SmokerReadyStored = {
    ...(pending !== undefined ? { pending } : {}),
    ...(seen !== undefined ? { seen } : {}),
  };
  return { ...state, smokerReady: ready, stored };
}

/** The Smoker Ready Notification: "<Cook>: Smoker ready at <temp>", in the device's unit. */
export function smokerReadyText(input: {
  readonly cookName: string;
  readonly temperature: number;
  readonly unit: TemperatureUnit;
}): string {
  return `${input.cookName}: Smoker ready at ${toDisplayUnit(input.temperature, input.unit)} ${unitSymbol(input.unit)}`;
}
