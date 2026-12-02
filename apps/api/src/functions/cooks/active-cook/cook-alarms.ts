import type { StoredCookDocument } from '../../../shared/cosmos/cooks-repository';
import {
  applyFoodProbeAlarmReadings,
  applySmokerAlarmReadings,
  clearAlarmsOnSmokerTargetChange,
  clearAlarmsOnStop,
  type AlarmRuleState,
  type FoodPortCut,
} from './alarm-rule';
import { currentSmokerTarget, type SmokerRuleState } from './smoker-rule';
import type { TemperatureReading } from '@meatgeekv2/api-interfaces';

/**
 * #296 — the Alarm rule (./alarm-rule.ts) as stored on a cook document:
 * `alarms` (the history, returned on the Cook) and `alarmsStored` (the rule's
 * own state, never returned).
 *
 * A cook stored before #296, and a cook running when it deploys, has neither
 * field: it has no Alarms, and its first excursion after Smoker Ready is
 * counted from the first Reading outside the Smoker Range that arrives after
 * the deploy. Both fields are written with the first change.
 */

export function alarmStateOf(cook: StoredCookDocument): AlarmRuleState {
  return { alarms: cook.alarms ?? [], stored: cook.alarmsStored ?? {} };
}

/** The stored fields for `state`. An empty history or record is stored as absent. */
export function alarmFields(
  state: AlarmRuleState
): Pick<StoredCookDocument, 'alarms' | 'alarmsStored'> {
  return {
    alarms: state.alarms.length === 0 ? undefined : [...state.alarms],
    alarmsStored: Object.keys(state.stored).length === 0 ? undefined : state.stored,
  };
}

/**
 * The Alarms after `readings`, judged against the Smoker after them
 * (`smoker`, from ./cook-smoker.ts `smokerAfterReadings`) and the cook's Cuts
 * (`cuts`, #298). A cook without a Smoker Target now (`hasTarget` false) has
 * nothing to be out of. `before` itself (the cook's {@link alarmStateOf})
 * when nothing changed.
 */
export function alarmsAfterReadings(
  before: AlarmRuleState,
  smoker: SmokerRuleState,
  hasTarget: boolean,
  cuts: readonly FoodPortCut[],
  readings: readonly TemperatureReading[]
): AlarmRuleState {
  // Food first: it skips Readings the Smoker rule had seen before this batch.
  const afterFood = applyFoodProbeAlarmReadings(before, cuts, readings);
  return applySmokerAlarmReadings(
    afterFood,
    {
      target: hasTarget ? currentSmokerTarget(smoker) : undefined,
      range: smoker.smokerRange,
      readyAt: smoker.smokerReady.state === 'ready' ? smoker.smokerReady.readyAt : undefined,
    },
    readings
  );
}

/**
 * The fields to write when the Smoker Target changes (set, changed or
 * cleared) from the cook's current one to `to` at `at`. Setting the current
 * one again clears nothing.
 */
export function alarmsOnSmokerTargetChange(
  cook: StoredCookDocument,
  to: number | undefined,
  at: string
): Pick<StoredCookDocument, 'alarms' | 'alarmsStored'> {
  // As ./cook-smoker.ts `hasSmokerTarget` (not imported: it imports this file).
  const grill = cook.targetTemps?.grill;
  const from = typeof grill === 'number' ? grill : undefined;
  return alarmFields(clearAlarmsOnSmokerTargetChange(alarmStateOf(cook), { from, to }, at));
}

/** The fields to write when the cook stops at `at`: no Alarm is left open. */
export function alarmsOnStop(
  cook: StoredCookDocument,
  at: string
): Pick<StoredCookDocument, 'alarms' | 'alarmsStored'> {
  return alarmFields(clearAlarmsOnStop(alarmStateOf(cook), at));
}
