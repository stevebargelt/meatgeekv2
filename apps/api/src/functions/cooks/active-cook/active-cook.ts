import type { Alarm, Cook, Cut, TemperatureReading } from '@meatgeekv2/api-interfaces';

import {
  projectCook,
  type StoredCookDocument,
  type StoredCookRules,
} from '../../../shared/cosmos/cooks-repository';
import {
  alarmFields,
  alarmsAfterReadings,
  alarmsOnSmokerTargetChange,
  alarmsOnStop,
  alarmStateOf,
} from './cook-alarms';
import {
  cutNamesOf,
  milestoneFields,
  milestoneStateOf,
  nextPendingTargets,
  probesReachedOf,
  type Probe,
} from './cook-milestones';
import {
  hasSmokerTarget,
  smokerAfterReadings,
  smokerFields,
  smokerReachDropped,
  smokerStateOf,
  smokerTargetChange,
} from './cook-smoker';
import {
  acknowledgeAlarm,
  dueAlarmNotifications,
  openAlarm,
  recordAlarmNotified,
} from './alarm-rule';
import {
  acknowledgeMilestone,
  applyMilestoneReadings,
  editCuts,
  type CutInput,
} from './milestone-rule';
import { changeSmokerRange, startSmoker } from './smoker-rule';

/**
 * #669: the module's public surface. Everything else in this folder (the
 * pure rules, their stored adapters and the stored-only types) is private:
 * the api's ESLint `no-restricted-imports` rule fails an import of it from
 * outside the folder.
 */
export type { ActiveCookStoredFields } from './stored-types';
export {
  ALARM_CATEGORY,
  alarmPayload,
  alarmText,
  foodProbeLostText,
  type Alarm,
} from './alarm-rule';
export { invalidCuts, type CutInput, type MilestoneInput } from './milestone-rule';
export { DEFAULT_SMOKER_RANGE, invalidSmokerRange, invalidSmokerTarget } from './smoker-rule';
import type { DueAlert } from '../target-alerts';
import { dueAlerts, recordAlerted } from './alerts-due';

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
 * It handles Readings arrived (#666), the Owner's commands on an Active
 * Cook (#668): Smoker Target set, Smoker Range set, Cuts edited, Milestone
 * acknowledged and Alarm acknowledged, and the bookkeeping of what was sent
 * (#667): Alerts notified, Alarm notified, Activity updated and Activity
 * restarted. The bookkeeping events write only what they record: no legacy
 * cleanup, as before. Stop's fields come from {@link storedCookRules}, which
 * the repository asks instead of importing a rule (#667). Device Silent,
 * Start's initial fields and the Live Activity's content stay where they are.
 */

/** Readings from a Device reached the API for the Cook its lock names (#586). */
export interface ReadingsArrived {
  readonly kind: 'readingsArrived';
  readonly deviceId: string;
  readonly readings: readonly TemperatureReading[];
}

/**
 * #369: the Owner sets the Smoker Target at `at` (server clock). It joins the
 * Smoker Target history, Smoker Ready is pending again and the open Alarms
 * clear (#296). The Smoker Target already current: no write.
 */
export interface SmokerTargetSet {
  readonly kind: 'smokerTargetSet';
  readonly smokerTarget: number;
  readonly at: string;
}

/**
 * #369: the Owner sets the Smoker Range. Smoker Ready, the history and the
 * Alarms are kept. The range already set: no write.
 */
export interface SmokerRangeSet {
  readonly kind: 'smokerRangeSet';
  readonly smokerRange: number;
}

/**
 * #240, #294: the Owner saves the Cook's whole set of Cuts and its Smoker
 * Target at `at` (PUT /cooks/{cookId}/targets). An edited Milestone is pending
 * again (../milestone-rule.ts `editCuts`). A changed Smoker Target is set as
 * {@link SmokerTargetSet}; `smokerTarget` left out clears it: the history,
 * Smoker Range and Smoker Ready are kept and its open Alarms clear. A save
 * that changes nothing: no write.
 */
export interface CutsEdited {
  readonly kind: 'cutsEdited';
  readonly cuts: readonly CutInput[];
  readonly smokerTarget: number | undefined;
  readonly at: string;
}

/**
 * #294, #362: the Owner acknowledges a reached Milestone at `at`. One that
 * carries a Smoker Target applies it as {@link SmokerTargetSet} does (#368). A
 * Milestone pending, already acknowledged or unknown: no write.
 */
export interface MilestoneAcknowledged {
  readonly kind: 'milestoneAcknowledged';
  readonly milestoneId: string;
  readonly at: string;
}

/**
 * #296: the Owner acknowledges an Alarm at `at`, which stops its Notification
 * repeating. An Alarm already acknowledged, cleared or unknown: no write.
 */
export interface AlarmAcknowledged {
  readonly kind: 'alarmAcknowledged';
  readonly alarmId: string;
  readonly at: string;
}

/**
 * #244, #368: the Smoker Ready and Milestone alerts in `sent` were answered
 * by every phone. Each is recorded only while the Cook still holds the
 * `reachedAt` it was sent for. Nothing new to record: no write.
 */
export interface AlertsNotified {
  readonly kind: 'alertsNotified';
  readonly sent: readonly DueAlert[];
}

/**
 * #296: the Notifications of the Alarms `alarmIds` were sent at `at` (server
 * clock), so each repeats only after the interval. An Alarm cleared since is
 * not recorded; none still open: no write.
 */
export interface AlarmNotified {
  readonly kind: 'alarmNotified';
  readonly alarmIds: readonly string[];
  readonly at: Date;
}

/** The Live Activity fields an update or a restart stores (#250, #252). */
export type ActivityFields = Pick<
  StoredCookDocument,
  | 'liveActivityChannelId'
  | 'activityStartedAt'
  | 'activityUpdatedAt'
  | 'activityState'
  | 'activityResubscribe'
>;

/**
 * #250: the Live Activity update sent on `channelId` (the channel the Cook
 * held when it was read) is recorded as `fields`. Another channel stored
 * since: no write, so the newer channel is kept.
 */
export interface ActivityUpdated {
  readonly kind: 'activityUpdated';
  readonly channelId: string | undefined;
  readonly fields: ActivityFields;
}

/**
 * #252: the Live Activity restarted from `channelId` (the channel the Cook
 * held when it was read) is recorded as `fields`. Another channel stored
 * since: no write.
 */
export interface ActivityRestarted {
  readonly kind: 'activityRestarted';
  readonly channelId: string | undefined;
  readonly fields: ActivityFields;
}

export type ActiveCookEvent =
  | ReadingsArrived
  | SmokerTargetSet
  | SmokerRangeSet
  | CutsEdited
  | MilestoneAcknowledged
  | AlarmAcknowledged
  | AlertsNotified
  | AlarmNotified
  | ActivityUpdated
  | ActivityRestarted;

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
  return {
    ...milestoneFields(milestonesAfter),
    ...smokerFields(smokerAfter),
    ...alarmFields(alarmsAfter),
  };
}

/**
 * The fields that set the Smoker Target to `smokerTarget` at `at`, or clear it
 * when `undefined`, or `undefined` when it is already the current one.
 * Clearing keeps the history, Smoker Range and Smoker Ready; setting is
 * ../cook-smoker.ts `smokerTargetChange`. Either way a change of the Smoker
 * Target clears its open Alarms (#296).
 */
function smokerTargetTo(
  cook: StoredCookDocument,
  smokerTarget: number | undefined,
  at: string
): Partial<StoredCookDocument> | undefined {
  if (smokerTarget !== undefined) return smokerTargetChange(cook, smokerTarget, at);
  return {
    ...smokerFields(smokerStateOf(cook)),
    ...alarmsOnSmokerTargetChange(cook, undefined, at),
  };
}

function afterSmokerRangeSet(
  cook: StoredCookDocument,
  event: SmokerRangeSet
): Partial<StoredCookDocument> | undefined {
  const before = smokerStateOf(cook);
  const after = changeSmokerRange(before, event.smokerRange);
  return after === before ? undefined : smokerFields(after);
}

function afterCutsEdited(
  cook: StoredCookDocument,
  event: CutsEdited
): Partial<StoredCookDocument> | undefined {
  const milestonesBefore = milestoneStateOf(cook);
  const milestonesAfter = editCuts(milestonesBefore, event.cuts);
  if (cook.targetTemps?.grill === event.smokerTarget && milestonesAfter === milestonesBefore) {
    return undefined;
  }
  return {
    ...smokerTargetTo(cook, event.smokerTarget, event.at),
    // The save's Smoker Target is the whole of targetTemps: a pre-Cuts
    // cook's probe targets live on as its Cuts.
    targetTemps: event.smokerTarget === undefined ? undefined : { grill: event.smokerTarget },
    ...milestoneFields(milestonesAfter),
  };
}

function afterMilestoneAcknowledged(
  cook: StoredCookDocument,
  event: MilestoneAcknowledged
): Partial<StoredCookDocument> | undefined {
  const acknowledged = acknowledgeMilestone(milestoneStateOf(cook), event.milestoneId, event.at);
  if (acknowledged === undefined) return undefined;
  return {
    ...(acknowledged.smokerTarget === undefined
      ? undefined
      : smokerTargetChange(cook, acknowledged.smokerTarget, event.at)),
    ...milestoneFields(acknowledged.state),
  };
}

function afterAlarmAcknowledged(
  cook: StoredCookDocument,
  event: AlarmAcknowledged
): Partial<StoredCookDocument> | undefined {
  const before = alarmStateOf(cook);
  const after = acknowledgeAlarm(before, event.alarmId, event.at);
  return after === undefined || after === before ? undefined : alarmFields(after);
}

function afterAlertsNotified(
  cook: StoredCookDocument,
  event: AlertsNotified
): Partial<StoredCookDocument> | undefined {
  const next = recordAlerted(cook, event.sent);
  return next.smokerReadyAlerted === cook.smokerReadyAlerted &&
    JSON.stringify(next.milestonesAlerted) === JSON.stringify(cook.milestonesAlerted)
    ? undefined
    : next;
}

function afterAlarmNotified(
  cook: StoredCookDocument,
  event: AlarmNotified
): Partial<StoredCookDocument> | undefined {
  const before = alarmStateOf(cook);
  let state = before;
  for (const alarmId of event.alarmIds) state = recordAlarmNotified(state, alarmId, event.at);
  return state === before ? undefined : alarmFields(state);
}

function fieldsOn(
  cook: StoredCookDocument,
  event: ActiveCookEvent
): Partial<StoredCookDocument> | undefined {
  switch (event.kind) {
    case 'readingsArrived':
      return afterReadings(cook, event);
    case 'smokerTargetSet':
      return smokerTargetChange(cook, event.smokerTarget, event.at);
    case 'smokerRangeSet':
      return afterSmokerRangeSet(cook, event);
    case 'cutsEdited':
      return afterCutsEdited(cook, event);
    case 'milestoneAcknowledged':
      return afterMilestoneAcknowledged(cook, event);
    case 'alarmAcknowledged':
      return afterAlarmAcknowledged(cook, event);
    case 'alertsNotified':
      return afterAlertsNotified(cook, event);
    case 'alarmNotified':
      return afterAlarmNotified(cook, event);
    case 'activityUpdated':
    case 'activityRestarted':
      // Only onto the channel the update or restart used.
      return cook.liveActivityChannelId === event.channelId ? event.fields : undefined;
  }
}

/** The bookkeeping events: they write only what they record (no legacy cleanup). */
function isBookkeeping(event: ActiveCookEvent): boolean {
  return (
    event.kind === 'alertsNotified' ||
    event.kind === 'alarmNotified' ||
    event.kind === 'activityUpdated' ||
    event.kind === 'activityRestarted'
  );
}
/**
 * The change `event` makes to an Active Cook, for `updateActiveCook`. Every
 * write of a rule event drops #237's smoker reach (Smoker Ready replaced it);
 * a bookkeeping event writes only what it records.
 */
export function changeOn(event: ActiveCookEvent): ActiveCookChange {
  return cook => {
    const fields = fieldsOn(cook, event);
    if (fields === undefined || isBookkeeping(event)) return fields;
    return { ...fields, ...smokerReachDropped(cook) };
  };
}

/**
 * #369, #355: the fields a returned Cook derives from its stored document.
 * The Smoker Target history, Smoker Range and Smoker Ready, always: a cook
 * stored before #368 has none of them stored, so its history is its start's
 * Smoker Target, its range the default and Smoker Ready as #237's reach left
 * it (../cook-smoker.ts `smokerStateOf`). A cook stored before Cuts has probe
 * targets instead: it returns the Cuts the Milestone rule runs on for it
 * (../cook-milestones.ts `milestoneStateOf`, the #355 bridge), so its
 * Milestones can be seen and acknowledged.
 */
function returnedFields(document: StoredCookDocument): Partial<Cook> {
  const smoker = smokerStateOf(document);
  const fields: Partial<Cook> = {
    smokerTargets: smoker.smokerTargets.map(change => ({ ...change })),
    smokerRange: smoker.smokerRange,
    smokerReady: { ...smoker.smokerReady },
  };
  if (document.cuts !== undefined) return fields;
  const bridged = milestoneStateOf(document).cuts;
  return bridged.length > 0 ? { ...fields, cuts: [...bridged] } : fields;
}

/**
 * #296: Stopped at `endTime` clears the open Alarms, so nothing is sent for
 * them again. A cook that never had an Alarm: nothing.
 */
function stoppedFields(
  document: StoredCookDocument,
  endTime: string
): Partial<StoredCookDocument> | undefined {
  return document.alarms === undefined ? undefined : alarmsOnStop(document, endTime);
}

/** What the cooks repository asks about a stored cook (#667). */
export const storedCookRules: StoredCookRules = { returnedFields, stopped: stoppedFields };

/** A stored cook as the api-interfaces {@link Cook} a caller gets. */
export function toCook(document: Cook): Cook {
  return projectCook(document, storedCookRules);
}

/** The Cook's Cuts, with a pre-Cuts cook's bridged from its probe targets (#355). */
export function cutsOf(cook: StoredCookDocument): readonly Cut[] {
  return milestoneStateOf(cook).cuts;
}

/**
 * #362, #368: the fields a Cook starts with at `at`: its Smoker Target as
 * `targetTemps.grill`, the Smoker Target history starting with it, the Smoker
 * Range (the Owner's default, else ±25 °F), Smoker Ready pending, and its
 * Cuts with every Milestone pending. Assumes the values passed validation.
 */
export function startedFields(input: {
  readonly smokerTarget?: number;
  readonly cuts?: readonly CutInput[];
  readonly ownerDefaultRange?: number;
  readonly at: string;
}): Partial<StoredCookDocument> {
  const fields: Partial<StoredCookDocument> = smokerFields(
    startSmoker({
      smokerTarget: input.smokerTarget,
      ownerDefaultRange: input.ownerDefaultRange,
      at: input.at,
    })
  );
  if (input.smokerTarget !== undefined) fields.targetTemps = { grill: input.smokerTarget };
  if (input.cuts !== undefined) {
    fields.cuts = [...editCuts({ cuts: [], pending: {}, seen: {} }, input.cuts).cuts];
  }
  return fields;
}

/**
 * What the Live Activity shows of a Cook's Cuts (#355, #380): per Food Port,
 * the next pending Milestone (its reached one when none is pending), the
 * `reachedAt` of its reached, unacknowledged Milestone and its Cut's name.
 */
export function activityCutsOf(cook: StoredCookDocument): {
  readonly targets: Partial<Record<Probe, number>>;
  readonly reached: Partial<Record<Probe, { reachedAt: string }>>;
  readonly names: Partial<Record<Probe, string>>;
} {
  const { cuts } = milestoneStateOf(cook);
  return {
    targets: nextPendingTargets(cuts),
    reached: probesReachedOf(cuts),
    names: cutNamesOf(cuts),
  };
}

/** The Cook's Smoker Range, ±°F (the default on a cook stored before #368). */
export function smokerRangeOf(cook: StoredCookDocument): number {
  return smokerStateOf(cook).smokerRange;
}

/** The Cook's open Smoker out of Range Alarm, if any (#296). */
export function openSmokerAlarm(cook: StoredCookDocument): Alarm | undefined {
  return openAlarm(alarmStateOf(cook), 'smokerOutOfRange');
}

/** Whether the Cook has the Alarm `alarmId`, open or not. */
export function hasAlarm(cook: StoredCookDocument, alarmId: string): boolean {
  return alarmStateOf(cook).alarms.some(a => a.id === alarmId);
}

/** Whether one of the Cook's Cuts has the Milestone `milestoneId`, in any state. */
export function hasMilestone(cook: StoredCookDocument, milestoneId: string): boolean {
  return milestoneStateOf(cook).cuts.some(cut => cut.milestones.some(m => m.id === milestoneId));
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
