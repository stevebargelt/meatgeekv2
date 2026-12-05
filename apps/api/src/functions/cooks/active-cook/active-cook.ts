import { isDeepStrictEqual } from 'node:util';

import type {
  Cook,
  Cut,
  FoodPort,
  Milestone,
  SmokerReady,
  TargetsReached,
  TargetTemperatures,
  TemperatureReading,
} from '@meatgeekv2/api-interfaces';

import {
  projectCook,
  type StoredCookDocument,
  type StoredCookRules,
} from '../../../shared/cosmos/cooks-repository';
import {
  acknowledgeAlarm,
  applyFoodProbeAlarmReadings,
  applySmokerAlarmReadings,
  clearAlarmsOnSmokerTargetChange,
  clearAlarmsOnStop,
  dueAlarmNotifications,
  foodPorts,
  openAlarm,
  recordAlarmNotified,
  type Alarm,
  type AlarmRuleState,
  type FoodPortCut,
} from './alarm-rule';
import {
  checkDeviceSilent,
  deviceSilentReadingArrived,
  type DeviceSilentAlarm,
  type DeviceSilentState,
} from './device-silent-rule';
import {
  acknowledgeMilestone,
  applyMilestoneReadings,
  editCuts,
  type CutInput,
  type MilestoneRuleState,
} from './milestone-rule';
import {
  applySmokerReadings,
  changeSmokerRange,
  changeSmokerTarget,
  currentSmokerTarget,
  DEFAULT_SMOKER_RANGE,
  startSmoker,
  type SmokerRuleState,
} from './smoker-rule';

/**
 * #669: the module's public surface. Everything else in this folder (the
 * pure rules, their stored adapters and the stored-only types) is private:
 * the api's ESLint `no-restricted-imports` rule fails an import of it from
 * outside the folder.
 */
export type { ActiveCookStoredFields } from './stored-types';
export type { Alarm } from './alarm-rule';
export { DEVICE_SILENT_MS } from './device-silent-rule';
export { invalidCuts, type CutInput, type MilestoneInput } from './milestone-rule';
export { DEFAULT_SMOKER_RANGE, invalidSmokerRange, invalidSmokerTarget } from './smoker-rule';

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
 * ({@link smokerReachDropped}). The rules themselves (./smoker-rule.ts,
 * ./milestone-rule.ts, ./alarm-rule.ts) sit behind it; their stored adapters,
 * which read and write each rule's state on the cook document, are the
 * private functions at the end of this file (#669).
 *
 * It handles Readings arrived (#666), the Owner's commands on an Active
 * Cook (#668): Smoker Target set, Smoker Range set, Cuts edited, Milestone
 * acknowledged and Alarm acknowledged, and the bookkeeping of what was sent
 * (#667, #705): Notifications sent, Activity updated and Activity restarted. The bookkeeping events write only what they record: no legacy
 * cleanup, as before. Stop's fields come from {@link storedCookRules}, which
 * the repository asks instead of importing a rule (#667). #297: Device Silent
 * (./device-silent-rule.ts) is heard on Readings arrived and raised on
 * {@link DeviceSilenceChecked}. Start's initial fields and the Live
 * Activity's content stay where they are.
 */

/** Readings from a Device reached the API for the Cook its lock names (#586). */
interface ReadingsArrived {
  readonly kind: 'readingsArrived';
  readonly deviceId: string;
  readonly readings: readonly TemperatureReading[];
  /**
   * #297: when the batch reached the API (server clock). A batch with a
   * Reading of the Cook clears its Device Silent Alarm, buffered ones
   * included, and starts the count over from here.
   */
  readonly arrivedAt: Date;
}

/**
 * #297: the timer looks at the Cook at `at` (server clock). The Device has
 * not been Live (`liveWindowMs` after the last Reading arrived, or since the
 * Cook's start) for 2 minutes: the Device Silent Alarm is raised. Already open,
 * or not yet due: no write.
 *
 * A Cook with no arrival stored (one running when #297 deployed, before its
 * next batch) counts from `latestReadingAt` instead, the Device's newest
 * Reading's own timestamp, so the deploy raises no Alarm on a Device that is
 * sending. Neither: from the Cook's start.
 */
interface DeviceSilenceChecked {
  readonly kind: 'deviceSilenceChecked';
  readonly at: Date;
  readonly liveWindowMs: number;
  readonly latestReadingAt: string | undefined;
}

/**
 * #369: the Owner sets the Smoker Target at `at` (server clock). It joins the
 * Smoker Target history, Smoker Ready is pending again and the open Alarms
 * clear (#296). The Smoker Target already current: no write.
 */
interface SmokerTargetSet {
  readonly kind: 'smokerTargetSet';
  readonly smokerTarget: number;
  readonly at: string;
}

/**
 * #369: the Owner sets the Smoker Range. Smoker Ready, the history and the
 * Alarms are kept. The range already set: no write.
 */
interface SmokerRangeSet {
  readonly kind: 'smokerRangeSet';
  readonly smokerRange: number;
}

/**
 * #240, #294: the Owner saves the Cook's whole set of Cuts and its Smoker
 * Target at `at` (PUT /cooks/{cookId}/targets). An edited Milestone is pending
 * again (./milestone-rule.ts `editCuts`). A changed Smoker Target is set as
 * {@link SmokerTargetSet}; `smokerTarget` left out clears it: the history,
 * Smoker Range and Smoker Ready are kept and its open Alarms clear. A save
 * that changes nothing: no write.
 */
interface CutsEdited {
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
interface MilestoneAcknowledged {
  readonly kind: 'milestoneAcknowledged';
  readonly milestoneId: string;
  readonly at: string;
}

/**
 * #296: the Owner acknowledges an Alarm at `at`, which stops its Notification
 * repeating. An Alarm already acknowledged, cleared or unknown: no write.
 */
interface AlarmAcknowledged {
  readonly kind: 'alarmAcknowledged';
  readonly alarmId: string;
  readonly at: string;
}

/**
 * #705 — a Notification the Cook owes its Owner: Smoker Ready, a Milestone's
 * reach, or an Alarm's. Each carries everything its wording needs, so the
 * Notifications module (../notifications/) reads nothing else of the Cook.
 * All temperatures are °F.
 *
 * Smoker Ready: `reachedAt` is its `readyAt`, `temperature` the Smoker Probe on
 * that Reading. A Smoker out of Range Alarm's `smokerTarget` is the current
 * Smoker Target: a Smoker Target change clears the Alarm, so it is the one it
 * was raised against.
 */
export type DueNotification =
  | {
      readonly kind: 'smokerReady';
      readonly reachedAt: string;
      readonly temperature: number;
    }
  | {
      readonly kind: 'milestone';
      readonly milestoneId: string;
      readonly cutName: string;
      readonly action: string;
      readonly reachedAt: string;
      readonly temperature: number;
    }
  | {
      readonly kind: 'smokerOutOfRange';
      readonly alarmId: string;
      readonly temperature?: number;
      readonly smokerTarget?: number;
    }
  | {
      readonly kind: 'foodProbeLost';
      readonly alarmId: string;
      readonly foodPort?: FoodPort;
      /** The Cut on the Food Port, while it is still on the Cook. */
      readonly cutName?: string;
    }
  | { readonly kind: 'deviceSilent'; readonly alarmId: string };

/** Smoker Ready or a Milestone's reach: the Notifications the Readings handler sends. */
type ReachNotification = Extract<DueNotification, { readonly kind: 'smokerReady' | 'milestone' }>;

/**
 * #244, #296, #368, #705: the Notifications in `sent` were answered by every
 * phone at `at` (server clock). Smoker Ready and each Milestone are recorded
 * by their `reachedAt`, only while the Cook still holds it; each Alarm by
 * `at`, so it repeats only after the interval, and only while it is open.
 * Nothing new to record: no write.
 */
interface NotificationsSent {
  readonly kind: 'notificationsSent';
  readonly sent: readonly DueNotification[];
  readonly at: Date;
}

/** The Live Activity fields an update or a restart stores (#250, #252). */
type ActivityFields = Pick<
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
interface ActivityUpdated {
  readonly kind: 'activityUpdated';
  readonly channelId: string | undefined;
  readonly fields: ActivityFields;
}

/**
 * #252: the Live Activity restarted from `channelId` (the channel the Cook
 * held when it was read) is recorded as `fields`. Another channel stored
 * since: no write.
 */
interface ActivityRestarted {
  readonly kind: 'activityRestarted';
  readonly channelId: string | undefined;
  readonly fields: ActivityFields;
}

export type ActiveCookEvent =
  | ReadingsArrived
  | DeviceSilenceChecked
  | SmokerTargetSet
  | SmokerRangeSet
  | CutsEdited
  | MilestoneAcknowledged
  | AlarmAcknowledged
  | NotificationsSent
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
  const alarmsAfterRules = alarmsAfterReadings(
    alarmsBefore,
    smokerAfter,
    hasSmokerTarget(cook),
    milestonesAfter.cuts,
    counted
  );
  // #297: a Reading of the Cook arrived, so the Device was heard.
  const alarmsAfter =
    counted.length === 0
      ? alarmsAfterRules
      : withDeviceSilence(alarmsAfterRules, silence =>
          deviceSilentReadingArrived(silence, event.arrivedAt)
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
 * {@link smokerTargetChange}. Either way a change of the Smoker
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

function afterDeviceSilenceChecked(
  cook: StoredCookDocument,
  event: DeviceSilenceChecked
): Partial<StoredCookDocument> | undefined {
  const before = alarmStateOf(cook);
  const after = withDeviceSilence(before, silence => {
    const heard =
      silence.heardAt === undefined ? { ...silence, heardAt: event.latestReadingAt } : silence;
    const checked = checkDeviceSilent(
      heard,
      { startedAt: cook.startTime, liveWindowMs: event.liveWindowMs },
      event.at
    );
    // Not raised: nothing to write, the stand-in arrival included.
    return checked === heard ? silence : checked;
  });
  return after === before ? undefined : alarmFields(after);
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

function afterNotificationsSent(
  cook: StoredCookDocument,
  event: NotificationsSent
): Partial<StoredCookDocument> | undefined {
  const fields: Partial<StoredCookDocument> = {};
  if (event.sent.some(n => n.kind === 'smokerReady' || n.kind === 'milestone')) {
    const next = recordAlerted(cook, event.sent);
    if (
      next.smokerReadyAlerted !== cook.smokerReadyAlerted ||
      JSON.stringify(next.milestonesAlerted) !== JSON.stringify(cook.milestonesAlerted)
    ) {
      Object.assign(fields, next);
    }
  }
  const before = alarmStateOf(cook);
  let state = before;
  for (const n of event.sent) {
    if ('alarmId' in n) state = recordAlarmNotified(state, n.alarmId, event.at);
  }
  if (state !== before) Object.assign(fields, alarmFields(state));
  return Object.keys(fields).length === 0 ? undefined : fields;
}

function fieldsOn(
  cook: StoredCookDocument,
  event: ActiveCookEvent
): Partial<StoredCookDocument> | undefined {
  switch (event.kind) {
    case 'readingsArrived':
      return afterReadings(cook, event);
    case 'deviceSilenceChecked':
      return afterDeviceSilenceChecked(cook, event);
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
    case 'notificationsSent':
      return afterNotificationsSent(cook, event);
    case 'activityUpdated':
    case 'activityRestarted':
      // Only onto the channel the update or restart used.
      return cook.liveActivityChannelId === event.channelId ? event.fields : undefined;
  }
}

/** The bookkeeping events: they write only what they record (no legacy cleanup). */
function isBookkeeping(event: ActiveCookEvent): boolean {
  return (
    event.kind === 'notificationsSent' ||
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
 * it ({@link smokerStateOf}). A cook stored before Cuts has probe
 * targets instead: it returns the Cuts the Milestone rule runs on for it
 * ({@link milestoneStateOf}, the #355 bridge), so its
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
function hasAlarm(cook: StoredCookDocument, alarmId: string): boolean {
  return alarmStateOf(cook).alarms.some(a => a.id === alarmId);
}

/** Whether one of the Cook's Cuts has the Milestone `milestoneId`, in any state. */
function hasMilestone(cook: StoredCookDocument, milestoneId: string): boolean {
  return milestoneStateOf(cook).cuts.some(cut => cut.milestones.some(m => m.id === milestoneId));
}

/**
 * #760: the public Cook fields the Owner does not see. A Live Activity write
 * changes the channel, which only the phone's lock screen uses.
 */
const FIELDS_THE_OWNER_DOES_NOT_SEE = ['liveActivityChannelId'] as const;

/**
 * #760: whether the Owner sees a change from `before` to `after`: the public
 * Cook ({@link toCook}) of each, minus {@link FIELDS_THE_OWNER_DOES_NOT_SEE},
 * differ. Stored-only fields (the rules' state, what was notified) never count;
 * a new public field counts by default, except that #784: an empty top-level
 * list shows the Owner what no list does (both clients read a missing list as
 * `[]`), so every empty list is dropped before comparing, and a first write
 * that stores `[]` where there was no field (`cuts` on a Cook started with no
 * Cuts) is no change.
 */
export function ownerSeesChange(before: StoredCookDocument, after: StoredCookDocument): boolean {
  const seen = (document: StoredCookDocument): unknown => {
    const cook: Record<string, unknown> = { ...toCook(document) };
    for (const field of FIELDS_THE_OWNER_DOES_NOT_SEE) delete cook[field];
    for (const [field, value] of Object.entries(cook)) {
      if (Array.isArray(value) && value.length === 0) delete cook[field];
    }
    // As the Owner gets it, JSON: a field set to `undefined` is no field.
    return JSON.parse(JSON.stringify(cook));
  };
  // Field order differs once a derived field is first stored: compare values.
  return !isDeepStrictEqual(seen(before), seen(after));
}

/**
 * #760: whether `event` names a Milestone or an Alarm the Cook does not have.
 * Every other event has no target and is never unknown.
 */
export function namesUnknownTarget(cook: StoredCookDocument, event: ActiveCookEvent): boolean {
  if (event.kind === 'milestoneAcknowledged') return !hasMilestone(cook, event.milestoneId);
  if (event.kind === 'alarmAcknowledged') return !hasAlarm(cook, event.alarmId);
  return false;
}

/**
 * The Cook's Smoker Ready and Milestone Notifications not yet sent: Smoker
 * Ready first, then the reached Milestones in Cut order. The Readings handler
 * asks; the Alarm timer asks {@link alarmsDue}, so the two never send the same
 * Notification at once.
 */
export function smokerReadyAndMilestonesDue(cook: StoredCookDocument): ReachNotification[] {
  return dueSmokerReadyAndMilestones(cook);
}

/** The Notifications of the Cook's open, unacknowledged Alarms due at `now`. None once it stopped. */
export function alarmsDue(cook: StoredCookDocument, now: Date): DueNotification[] {
  if (cook.status !== 'active') return [];
  const grill = cook.targetTemps?.grill;
  const smokerTarget = typeof grill === 'number' ? grill : undefined;
  const cuts = cutsOf(cook);
  return dueAlarmNotifications(alarmStateOf(cook), now).map((alarm): DueNotification => {
    switch (alarm.kind) {
      case 'smokerOutOfRange':
        return {
          kind: alarm.kind,
          alarmId: alarm.id,
          temperature: alarm.temperature,
          smokerTarget,
        };
      case 'foodProbeLost':
        return {
          kind: alarm.kind,
          alarmId: alarm.id,
          foodPort: alarm.foodPort,
          cutName: cuts.find(c => c.id === alarm.cutId)?.name,
        };
      case 'deviceSilent':
        return { kind: alarm.kind, alarmId: alarm.id };
    }
  });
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

// ---------------------------------------------------------------------------
// The stored adapters: each rule's state as stored on a cook document (#669:
// private to this file, tested through the events and questions above).
// ---------------------------------------------------------------------------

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
function smokerStateOf(cook: StoredCookDocument): SmokerRuleState {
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
function hasSmokerTarget(cook: StoredCookDocument): boolean {
  return typeof cook.targetTemps?.grill === 'number';
}

/** The stored fields for `state`. An empty Smoker Ready record is stored as absent. */
function smokerFields(
  state: SmokerRuleState
): Pick<StoredCookDocument, 'smokerTargets' | 'smokerRange' | 'smokerReady' | 'smokerReadyStored'> {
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
function smokerTargetChange(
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
function smokerAfterReadings(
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
 * alerts into `milestonesAlerted` (a cook with Cuts writes back its own, as
 * {@link milestonesAlertedOf} reads it). Every write of the rules includes them.
 */
function smokerReachDropped(cook: StoredCookDocument): Partial<StoredCookDocument> {
  return {
    milestonesAlerted: nonEmpty(milestonesAlertedOf(cook)),
    smokerReadyAlerted: smokerReadyAlertedOf(cook),
    targetsPending: undefined,
    targetsSeen: undefined,
    targetsAlerted: undefined,
  };
}

/**
 * #355 — a Cook's Cuts and Milestones on the stored cook document, while the
 * contract still speaks in per-probe targets (part A of #294; the contract and
 * routes move to Cuts in #362).
 *
 * STORED ONLY. `cuts`, `milestonesPending`, `milestonesSeen` and
 * `milestonesAlerted` live on the cook document and are never returned
 * (`toCook` does not list them).
 *
 * THE BRIDGE. Until the routes take Cuts, a probe target in `targetTemps`
 * stands for one Cut on that Food Port with one Milestone at the target
 * ({@link cutsForTargets}). A cook stored before this change has no `cuts`;
 * {@link milestoneStateOf} builds them from its targets, carrying over a probe
 * already reached and its alert, so a running cook neither loses a reach nor
 * alerts it twice.
 *
 * THE CONTRACT'S VIEW. `targetsReached.probeN` is the `reachedAt` of a
 * reached, unacknowledged Milestone of the Cut on Food Port N
 * ({@link probesReachedOf}); the lock screen's `targetTemps.probeN` is the
 * next pending Milestone of that Cut, or its reached one when none is pending
 * ({@link nextPendingTargets}).
 */

type Probe = 'probe1' | 'probe2' | 'probe3' | 'probe4';

function probeOf(port: FoodPort): Probe {
  return `probe${port}`;
}

/**
 * One Cut per probe target: Food Port N, named "Food N", one Milestone with
 * id `probeN` and the action "Target reached".
 */
function cutsForTargets(
  targets: TargetTemperatures | undefined,
  meatType: string | undefined
): CutInput[] {
  const cuts: CutInput[] = [];
  for (const port of foodPorts()) {
    const temperature = targets?.[probeOf(port)];
    if (typeof temperature !== 'number') continue;
    cuts.push({
      id: `food-port-${port}`,
      name: `Food ${port}`,
      meatType: meatType !== undefined && meatType.trim() !== '' ? meatType : 'meat',
      foodPort: port,
      milestones: [{ id: probeOf(port), temperature, action: 'Target reached' }],
    });
  }
  return cuts;
}

const EMPTY: MilestoneRuleState = { cuts: [], pending: {}, seen: {} };

/** The Milestone rule's state of a stored cook (built from its targets when it has no Cuts). */
function milestoneStateOf(cook: StoredCookDocument): MilestoneRuleState {
  if (cook.cuts !== undefined) {
    return {
      cuts: cook.cuts,
      pending: cook.milestonesPending ?? {},
      seen: cook.milestonesSeen ?? {},
    };
  }
  const built = editCuts(EMPTY, cutsForTargets(cook.targetTemps, cook.meatType));
  const cuts: Cut[] = built.cuts.map(cut => {
    const reachedAt = cook.targetsReached?.[probeOf(cut.foodPort)]?.reachedAt;
    if (reachedAt === undefined) return cut;
    return {
      ...cut,
      milestones: cut.milestones.map((m): Milestone => ({ ...m, state: 'reached', reachedAt })),
    };
  });
  const pending: Record<string, string> = {};
  for (const cut of cuts) {
    const at = cook.targetsPending?.[probeOf(cut.foodPort)];
    // A bridged Cut has its one Milestone.
    if (at !== undefined && cut.milestones[0].state === 'pending') {
      pending[cut.milestones[0].id] = at;
    }
  }
  // #240's watermarks: a probe's counted reading time, kept whether or not it
  // still has a target, so a redelivered Reading never counts twice.
  const seen: Record<string, string> = {};
  for (const port of foodPorts()) {
    const at = cook.targetsSeen?.[probeOf(port)];
    if (at !== undefined) seen[probeOf(port)] = at;
  }
  return { cuts, pending, seen };
}

/** Per Milestone id, the `reachedAt` whose alert is recorded (#244). */
function milestonesAlertedOf(cook: StoredCookDocument): Record<string, string> {
  if (cook.milestonesAlerted !== undefined || cook.cuts !== undefined) {
    return cook.milestonesAlerted ?? {};
  }
  const alerted: Record<string, string> = {};
  for (const port of foodPorts()) {
    const at = cook.targetsAlerted?.[probeOf(port)];
    if (at !== undefined) alerted[probeOf(port)] = at;
  }
  return alerted;
}

function cutOn(cuts: readonly Cut[], port: FoodPort): Cut | undefined {
  return cuts.find(cut => cut.foodPort === port);
}

/** Per Food Port, the name of its Cut (#380): the lock screen's label in place of "Food N". */
function cutNamesOf(cuts: readonly Cut[]): Partial<Record<Probe, string>> {
  const names: Partial<Record<Probe, string>> = {};
  for (const port of foodPorts()) {
    const name = cutOn(cuts, port)?.name;
    if (name !== undefined) names[probeOf(port)] = name;
  }
  return names;
}

/** Per Food Port, the `reachedAt` of its Cut's reached, unacknowledged Milestone (the newest). */
function probesReachedOf(cuts: readonly Cut[]): TargetsReached {
  const reached: TargetsReached = {};
  for (const port of foodPorts()) {
    let at: string | undefined;
    for (const m of cutOn(cuts, port)?.milestones ?? []) {
      if (m.state === 'reached' && m.reachedAt !== undefined) {
        if (at === undefined || Date.parse(m.reachedAt) > Date.parse(at)) at = m.reachedAt;
      }
    }
    if (at !== undefined) reached[probeOf(port)] = { reachedAt: at };
  }
  return reached;
}

/**
 * Per Food Port, the temperature of its Cut's next (lowest) pending Milestone.
 * A Cut with none pending shows its newest reached, unacknowledged Milestone
 * instead, so the lock screen (which marks a reach only next to a target) still
 * shows the ✓ of `targetsReached.probeN`.
 */
function nextPendingTargets(cuts: readonly Cut[]): Partial<Record<Probe, number>> {
  const targets: Partial<Record<Probe, number>> = {};
  for (const port of foodPorts()) {
    const milestones = cutOn(cuts, port)?.milestones ?? [];
    const pending = milestones.filter(m => m.state === 'pending');
    if (pending.length > 0) {
      targets[probeOf(port)] = Math.min(...pending.map(m => m.temperature));
      continue;
    }
    let newest: Milestone | undefined;
    for (const m of milestones) {
      if (m.state !== 'reached' || m.reachedAt === undefined) continue;
      if (
        newest?.reachedAt === undefined ||
        Date.parse(m.reachedAt) > Date.parse(newest.reachedAt)
      ) {
        newest = m;
      }
    }
    if (newest !== undefined) targets[probeOf(port)] = newest.temperature;
  }
  return targets;
}

/** `map`, or `undefined` when it is empty: empty state is stored as absent. */
function nonEmpty<T extends object>(map: T | undefined): T | undefined {
  return map !== undefined && Object.keys(map).length > 0 ? map : undefined;
}

/**
 * The stored fields for `state`, with `targetsReached` rebuilt from its
 * probes. #237's smoker reach (`grill`) is dropped: Smoker Ready replaced it
 * (#368, {@link smokerReachDropped}).
 */
function milestoneFields(
  state: MilestoneRuleState
): Pick<StoredCookDocument, 'cuts' | 'milestonesPending' | 'milestonesSeen' | 'targetsReached'> {
  const reached: TargetsReached = { ...probesReachedOf(state.cuts) };
  return {
    cuts: [...state.cuts],
    milestonesPending: nonEmpty(state.pending),
    milestonesSeen: nonEmpty(state.seen),
    targetsReached: nonEmpty(reached),
  };
}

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

function alarmStateOf(cook: StoredCookDocument): AlarmRuleState {
  return { alarms: cook.alarms ?? [], stored: cook.alarmsStored ?? {} };
}

/**
 * #297: `state` after `apply` runs the Device Silent rule on its Device
 * Silent Alarms and `deviceHeardAt`. An Alarm it changed keeps its place in
 * the history, a new one goes last. `state` itself when the rule changed
 * nothing.
 */
function withDeviceSilence(
  state: AlarmRuleState,
  apply: (silence: DeviceSilentState) => DeviceSilentState
): AlarmRuleState {
  const before: DeviceSilentState = {
    alarms: state.alarms.filter((a): a is DeviceSilentAlarm => a.kind === 'deviceSilent'),
    heardAt: state.stored.deviceHeardAt,
  };
  const after = apply(before);
  if (after === before) return state;
  const changed = new Map<string, Alarm>(after.alarms.map(a => [a.id, a]));
  const kept = state.alarms.map(a => changed.get(a.id) ?? a);
  const added = after.alarms.filter(a => !state.alarms.some(b => b.id === a.id));
  return {
    alarms: [...kept, ...added],
    stored: { ...state.stored, deviceHeardAt: after.heardAt },
  };
}

/** The stored fields for `state`. An empty history or record is stored as absent. */
function alarmFields(state: AlarmRuleState): Pick<StoredCookDocument, 'alarms' | 'alarmsStored'> {
  return {
    alarms: state.alarms.length === 0 ? undefined : [...state.alarms],
    alarmsStored: Object.keys(state.stored).length === 0 ? undefined : state.stored,
  };
}

/**
 * The Alarms after `readings`, judged against the Smoker after them
 * (`smoker`, from {@link smokerAfterReadings}) and the cook's Cuts
 * (`cuts`, #298). A cook without a Smoker Target now (`hasTarget` false) has
 * nothing to be out of. `before` itself (the cook's {@link alarmStateOf})
 * when nothing changed.
 */
function alarmsAfterReadings(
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
      // Only a ready Smoker Ready has a readyAt: the Smoker rule and a legacy
      // cook's reach store a pending one without it.
      readyAt: smoker.smokerReady.readyAt,
    },
    readings
  );
}

/**
 * The fields to write when the Smoker Target changes (set, changed or
 * cleared) from the cook's current one to `to` at `at`. Setting the current
 * one again clears nothing.
 */
function alarmsOnSmokerTargetChange(
  cook: StoredCookDocument,
  to: number | undefined,
  at: string
): Pick<StoredCookDocument, 'alarms' | 'alarmsStored'> {
  // A stored value that is not a number (an old document's) is no Smoker Target.
  const grill = cook.targetTemps?.grill;
  const from = typeof grill === 'number' ? grill : undefined;
  return alarmFields(clearAlarmsOnSmokerTargetChange(alarmStateOf(cook), { from, to }, at));
}

/** The fields to write when the cook stops at `at`: no Alarm is left open. */
function alarmsOnStop(
  cook: StoredCookDocument,
  at: string
): Pick<StoredCookDocument, 'alarms' | 'alarmsStored'> {
  return alarmFields(clearAlarmsOnStop(alarmStateOf(cook), at));
}

/**
 * #244, #368 — which Smoker Ready and Milestone Notifications a stored Cook
 * still owes (../notifications/ sends them), and what it records once they are sent.
 */

/** Smoker Ready's `readyAt` and temperature, when the cook's Smoker is ready. */
function smokerReadyOf(cook: StoredCookDocument): { at: string; temperature: number } | undefined {
  const ready = cook.smokerReady;
  if (ready?.state !== 'ready' || ready.readyAt === undefined) return undefined;
  if (typeof ready.temperature !== 'number') return undefined;
  return { at: ready.readyAt, temperature: ready.temperature };
}

/** The `readyAt` whose Smoker Ready Notification is recorded; on a cook
 *  stored before #368, #237's smoker alert (`targetsAlerted.grill`). */
function smokerReadyAlertedOf(cook: StoredCookDocument): string | undefined {
  return cook.smokerReadyAlerted ?? cook.targetsAlerted?.grill;
}

/** The cook's Notifications not yet sent: Smoker Ready first, then the Milestones in Cut order. */
function dueSmokerReadyAndMilestones(cook: StoredCookDocument): ReachNotification[] {
  const due: ReachNotification[] = [];
  const ready = smokerReadyOf(cook);
  if (ready !== undefined && smokerReadyAlertedOf(cook) !== ready.at) {
    due.push({ kind: 'smokerReady', reachedAt: ready.at, temperature: ready.temperature });
  }
  const alerted = milestonesAlertedOf(cook);
  for (const cut of milestoneStateOf(cook).cuts) {
    for (const m of cut.milestones) {
      if (m.state !== 'reached' || m.reachedAt === undefined) continue;
      if (alerted[m.id] === m.reachedAt) continue;
      due.push({
        kind: 'milestone',
        milestoneId: m.id,
        cutName: cut.name,
        action: m.action,
        reachedAt: m.reachedAt,
        temperature: m.temperature,
      });
    }
  }
  return due;
}

/**
 * The alerted records with `done` recorded, keeping only what is still
 * current on `cook` (Smoker Ready at that same `readyAt`, a Milestone reached
 * or since acknowledged at that same time). A Smoker Target changed since
 * keeps the record: the next Smoker Ready has its own `readyAt`.
 */
function recordAlerted(
  cook: StoredCookDocument,
  done: readonly DueNotification[]
): { smokerReadyAlerted?: string; milestonesAlerted?: Record<string, string> } {
  const readyAt = smokerReadyOf(cook)?.at;
  // A sent alert's `reachedAt` is always a time, so none matches when the
  // Smoker is not ready (`readyAt` undefined).
  const smokerReadyAlerted = done.some(d => d.kind === 'smokerReady' && d.reachedAt === readyAt)
    ? readyAt
    : smokerReadyAlertedOf(cook);
  const before = milestonesAlertedOf(cook);
  const milestonesAlerted: Record<string, string> = {};
  for (const cut of milestoneStateOf(cook).cuts) {
    for (const m of cut.milestones) {
      if (m.reachedAt === undefined) continue;
      const sent = done.some(
        d => d.kind === 'milestone' && d.milestoneId === m.id && d.reachedAt === m.reachedAt
      );
      if (sent || before[m.id] === m.reachedAt) milestonesAlerted[m.id] = m.reachedAt;
    }
  }
  return {
    smokerReadyAlerted,
    milestonesAlerted: Object.keys(milestonesAlerted).length > 0 ? milestonesAlerted : undefined,
  };
}
