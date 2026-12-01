import type { SmokerReady, TemperatureReading } from '@meatgeekv2/api-interfaces';

import type { StoredCookDocument } from '../../shared/cosmos/cooks-repository';
import { alarmsOnSmokerTargetChange } from './cook-alarms';
import { milestonesAlertedOf, nonEmpty } from './cook-milestones';
import {
  applySmokerReadings,
  changeSmokerTarget,
  DEFAULT_SMOKER_RANGE,
  type SmokerRuleState,
} from './smoker-rule';
import { smokerReadyAlertedOf } from './target-alerts';

/**
 * #368 — the Smoker Target, Smoker Range and Smoker Ready (./smoker-rule.ts)
 * as stored on a cook document. {@link toCook} returns `smokerStateOf`'s
 * history, range and Smoker Ready (#369), and the current `smokerTarget` from
 * `targetTemps.grill`, which every write that changes the Smoker Target keeps
 * equal to the last value of `smokerTargets` (absent while cleared).
 *
 * A cook stored before #368 has none of the fields: its history is its
 * `targetTemps.grill` set at its start, its range ±{@link DEFAULT_SMOKER_RANGE}
 * °F and Smoker Ready pending, or ready when #237's rule had already reached
 * that target (`targetsReached.grill`), so the Smoker Ready Notification does
 * not repeat #237's "Smoker reached" alert. They are written with its first
 * change, which drops #237's keys ({@link smokerReachDropped}).
 *
 * Clearing the Smoker Target (PUT /cooks/{cookId}/targets without one) leaves
 * the history as it was. While the Cook has none, Readings only advance the
 * rule's newest-seen Reading time, and setting a Smoker Target again, even the
 * last value, adds it to the history and makes Smoker Ready pending.
 */

/** #237's reach of the current Smoker Target, as Smoker Ready. Its
 *  temperature is the target: #237 did not keep the Reading's. */
function legacySmokerReady(cook: StoredCookDocument): SmokerReady {
  const reachedAt = cook.targetsReached?.grill?.reachedAt;
  const grill = cook.targetTemps?.grill;
  return reachedAt !== undefined && typeof grill === 'number'
    ? { state: 'ready', readyAt: reachedAt, temperature: grill }
    : { state: 'pending' };
}

/** The cook's Smoker Target, Smoker Range and Smoker Ready. */
export function smokerStateOf(cook: StoredCookDocument): SmokerRuleState {
  const grill = cook.targetTemps?.grill;
  return {
    smokerTargets:
      cook.smokerTargets ??
      (typeof grill === 'number' ? [{ temperature: grill, setAt: cook.startTime }] : []),
    smokerRange: cook.smokerRange ?? DEFAULT_SMOKER_RANGE,
    smokerReady: cook.smokerReady ?? legacySmokerReady(cook),
    stored: cook.smokerReadyStored ?? {},
  };
}

/** Whether the cook has a Smoker Target now. */
export function hasSmokerTarget(cook: StoredCookDocument): boolean {
  return typeof cook.targetTemps?.grill === 'number';
}

/** The stored fields for `state`. An empty Smoker Ready record is stored as absent. */
export function smokerFields(
  state: SmokerRuleState
): Pick<
  StoredCookDocument,
  'smokerTargets' | 'smokerRange' | 'smokerReady' | 'smokerReadyStored'
> {
  const stored = state.stored;
  return {
    smokerTargets: [...state.smokerTargets],
    smokerRange: state.smokerRange,
    smokerReady: state.smokerReady,
    smokerReadyStored:
      stored.pending === undefined && stored.seen === undefined ? undefined : stored,
  };
}

/**
 * The fields to write when the Owner sets the Smoker Target to `temperature`
 * at `at` (an edit of the targets, or an acknowledged Milestone carrying one),
 * or `undefined` when it is already the current one.
 */
export function smokerTargetChange(
  cook: StoredCookDocument,
  temperature: number,
  at: string
): Partial<StoredCookDocument> | undefined {
  const before = smokerStateOf(cook);
  let after = changeSmokerTarget(before, temperature, at);
  if (!hasSmokerTarget(cook)) {
    // Cleared: the history's last value is not current, so it is set anew.
    const set = changeSmokerTarget({ ...before, smokerTargets: [] }, temperature, at);
    after = { ...set, smokerTargets: [...before.smokerTargets, ...set.smokerTargets] };
  }
  if (after === before && cook.targetTemps?.grill === temperature) return undefined;
  return {
    targetTemps: { ...cook.targetTemps, grill: temperature },
    ...smokerFields(after),
    // #296: a new Smoker Target clears the open Alarm; Smoker Ready is pending again.
    ...alarmsOnSmokerTargetChange(cook, temperature, at),
  };
}

/**
 * The state after `readings`, from `before` (the cook's {@link smokerStateOf}).
 * While the Cook has no Smoker Target only the newest-seen Reading time moves,
 * so a late Reading from that time never counts for the next Smoker Target.
 * `before` itself when nothing changed.
 */
export function smokerAfterReadings(
  cook: StoredCookDocument,
  before: SmokerRuleState,
  readings: readonly TemperatureReading[]
): SmokerRuleState {
  if (hasSmokerTarget(cook)) return applySmokerReadings(before, readings);
  const advanced = applySmokerReadings({ ...before, smokerTargets: [] }, readings);
  return advanced.stored === before.stored ? before : { ...before, stored: advanced.stored };
}

/**
 * The fields that drop #237's smoker reach (`targetsPending`, `targetsSeen`,
 * `targetsAlerted`) from a cook, carrying what is still needed: its smoker
 * alert into `smokerReadyAlerted` and, on a cook without Cuts, its probes'
 * alerts into `milestonesAlerted`. Every write of the rules includes them.
 */
export function smokerReachDropped(cook: StoredCookDocument): Partial<StoredCookDocument> {
  return {
    ...(cook.cuts === undefined ? { milestonesAlerted: nonEmpty(milestonesAlertedOf(cook)) } : {}),
    smokerReadyAlerted: smokerReadyAlertedOf(cook),
    targetsPending: undefined,
    targetsSeen: undefined,
    targetsAlerted: undefined,
  };
}
