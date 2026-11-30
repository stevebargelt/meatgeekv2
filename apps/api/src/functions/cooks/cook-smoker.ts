import type { StoredCookDocument } from '../../shared/cosmos/cooks-repository';
import {
  changeSmokerTarget,
  DEFAULT_SMOKER_RANGE,
  type SmokerRuleState,
} from './smoker-rule';

/**
 * #368 — the Smoker Target, Smoker Range and Smoker Ready (./smoker-rule.ts)
 * as stored on a cook document. Stored only: {@link toCook} returns none of
 * these fields yet; the contract's `smokerTarget` is still read from
 * `targetTemps.grill`, which every write that changes the Smoker Target keeps
 * equal to the last value of `smokerTargets`.
 *
 * A cook stored before #368 has none of the fields: its history is its
 * `targetTemps.grill` set at its start, its range ±{@link DEFAULT_SMOKER_RANGE}
 * °F and Smoker Ready pending. They are written with its first change.
 *
 * Clearing the Smoker Target (PUT /cooks/{cookId}/targets without one) leaves
 * the history as it was; while the Cook has none, Readings do not run the
 * rule (see {@link hasSmokerTarget}).
 */

/** The cook's Smoker Target, Smoker Range and Smoker Ready. */
export function smokerStateOf(cook: StoredCookDocument): SmokerRuleState {
  const grill = cook.targetTemps?.grill;
  return {
    smokerTargets:
      cook.smokerTargets ??
      (typeof grill === 'number' ? [{ temperature: grill, setAt: cook.startTime }] : []),
    smokerRange: cook.smokerRange ?? DEFAULT_SMOKER_RANGE,
    smokerReady: cook.smokerReady ?? { state: 'pending' },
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
  const after = changeSmokerTarget(before, temperature, at);
  if (after === before && cook.targetTemps?.grill === temperature) return undefined;
  return {
    targetTemps: { ...cook.targetTemps, grill: temperature },
    ...smokerFields(after),
  };
}
