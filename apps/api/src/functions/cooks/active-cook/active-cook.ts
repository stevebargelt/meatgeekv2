import type { Alarm, TemperatureReading } from '@meatgeekv2/api-interfaces';

import type { StoredCookDocument } from '../../../shared/cosmos/cooks-repository';
import { alarmFields, alarmsAfterReadings, alarmStateOf } from '../cook-alarms';
import { milestoneFields, milestoneStateOf } from '../cook-milestones';
import {
  hasSmokerTarget,
  smokerAfterReadings,
  smokerFields,
  smokerReachDropped,
  smokerStateOf,
} from '../cook-smoker';
import { dueAlarmNotifications } from '../alarm-rule';
import { applyMilestoneReadings } from '../milestone-rule';
import { dueAlerts, type DueAlert } from '../target-alerts';

/**
 * #666 — the Active Cook module: the one place that decides what an Active
 * Cook's stored document becomes when something happens to it, and answers the
 * timer functions' questions about a stored Cook. It does no I/O.
 *
 * EVENTS IN, WRITE OUT. {@link changeOn} takes a domain event and returns the
 * `change` that `CooksRepository.updateActiveCook` applies, so the repository
 * keeps storage, the ETag retry and the start and stop batches (ADR-0012). The
 * change answers `undefined` when the event leaves the Cook as it was: no write.
 *
 * WHAT IT OWNS. The order of the rules (the Smoker, then the Milestones, then
 * the Alarms, which are judged against the Smoker and Cuts after the event) and
 * the legacy cleanup on every write it produces: #237's smoker reach keys are
 * dropped and the pre-Cuts bridge carries its alerts over
 * (../cook-smoker.ts `smokerReachDropped`). The rules themselves
 * (../smoker-rule.ts, ../milestone-rule.ts, ../alarm-rule.ts) sit behind it.
 *
 * Today it handles Readings arrived; Device Silent, Start's initial fields and
 * the Live Activity's content stay where they are.
 */

/** Readings from a Device reached the API for the Cook its lock names (#586). */
export interface ReadingsArrived {
  readonly kind: 'readingsArrived';
  readonly deviceId: string;
  readonly readings: readonly TemperatureReading[];
}

export type ActiveCookEvent = ReadingsArrived;

/** What `updateActiveCook` applies: the fields to write, or `undefined` for no write. */
export type ActiveCookChange = (
  cook: StoredCookDocument
) => Partial<StoredCookDocument> | undefined;

/**
 * #586: the Readings of a Cook's Device that belong to the Cook, by time:
 * taken at or after its `startTime` and, once it has stopped, before its
 * `endTime` (GLOSSARY.md, Reading). The Device's `cookId` tag plays no part.
 */
export function readingsOfCook(
  cook: Pick<StoredCookDocument, 'startTime' | 'endTime'>,
  readings: readonly TemperatureReading[]
): TemperatureReading[] {
  const start = Date.parse(cook.startTime);
  const end = cook.endTime === undefined ? Infinity : Date.parse(cook.endTime);
  return readings.filter(r => {
    const taken = Date.parse(r.timestamp);
    return taken >= start && taken < end;
  });
}

function afterReadings(
  cook: StoredCookDocument,
  event: ReadingsArrived
): Partial<StoredCookDocument> | undefined {
  // A Cook on another Device counts none of these Readings.
  if (cook.deviceId !== event.deviceId) return undefined;
  const counted = readingsOfCook(cook, event.readings);
  const smokerBefore = smokerStateOf(cook);
  const smokerAfter = smokerAfterReadings(cook, smokerBefore, counted);
  const milestonesBefore = milestoneStateOf(cook);
  const milestonesAfter = applyMilestoneReadings(milestonesBefore, counted);
  // #296: Smoker out of Range, judged against the Smoker after these
  // Readings; #298: Food Probe Lost, for the Food Ports that have a Cut.
  const alarmsBefore = alarmStateOf(cook);
  const alarmsAfter = alarmsAfterReadings(
    alarmsBefore,
    smokerAfter,
    hasSmokerTarget(cook),
    milestonesAfter.cuts,
    counted
  );
  // Unchanged means no write. A cook stored before #355 has no Cuts yet:
  // they are written with its first change.
  if (
    smokerAfter === smokerBefore &&
    milestonesAfter === milestonesBefore &&
    alarmsAfter === alarmsBefore
  ) {
    return undefined;
  }
  return withLegacyCleanup(cook, {
    ...milestoneFields(milestonesAfter),
    ...smokerFields(smokerAfter),
    ...alarmFields(alarmsAfter),
  });
}

/** Every write this module produces drops #237's smoker reach (Smoker Ready replaced it). */
function withLegacyCleanup(
  cook: StoredCookDocument,
  fields: Partial<StoredCookDocument>
): Partial<StoredCookDocument> {
  return { ...fields, ...smokerReachDropped(cook) };
}

/** The change `event` makes to an Active Cook, for `updateActiveCook`. */
export function changeOn(event: ActiveCookEvent): ActiveCookChange {
  return cook => afterReadings(cook, event);
}

/** The Cook's alerts not yet sent: Smoker Ready first, then the reached Milestones in Cut order. */
export function alertsDue(cook: StoredCookDocument): DueAlert[] {
  return dueAlerts(cook);
}

/** The Cook's open, unacknowledged Alarms whose Notification is due again at `now`. None once it stopped. */
export function alarmsDueToRepeat(cook: StoredCookDocument, now: Date): Alarm[] {
  if (cook.status !== 'active') return [];
  return dueAlarmNotifications(alarmStateOf(cook), now);
}

/**
 * Whether the Cook's Live Activity needs a restart at `now`: when it is
 * `afterMs` old (from its last restart, else the Cook's start), or at once
 * when the Cook holds a channel no activity subscribed to
 * (`activityResubscribe`: the Cook had no channel when it started, or Apple
 * dropped it and an update made another), since an activity takes its channel
 * only when it starts. Never for a Cook that stopped.
 */
export function activityRestartDue(
  cook: Pick<
    StoredCookDocument,
    'status' | 'activityStartedAt' | 'startTime' | 'activityResubscribe'
  >,
  now: Date,
  afterMs: number
): boolean {
  if (cook.status !== 'active') {
    return false;
  }
  if (cook.activityResubscribe === true) {
    return true;
  }
  const started = Date.parse(cook.activityStartedAt ?? cook.startTime);
  return Number.isFinite(started) && now.getTime() - started >= afterMs;
}
