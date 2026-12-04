import type { FoodPort, TemperatureChannel } from '@meatgeekv2/api-interfaces';

/**
 * #669 — the rules' own state, stored on a Cook and never returned. Only the
 * Active Cook module reads or writes it; the cooks repository's
 * `StoredCookDocument` carries it as {@link ActiveCookStoredFields}. It moved
 * here from @meatgeekv2/api-interfaces: no client ever sees it.
 */

/** Per channel, the timestamp of a first reading at or above its target, waiting for a second one. */
export type TargetsPending = { [C in TemperatureChannel]?: string };

/**
 * Per channel, the `reachedAt` of the reach whose alert Apple accepted for
 * every phone (#244). A channel whose `targetsReached` time differs is still
 * to be alerted.
 */
export type TargetsAlerted = { [C in TemperatureChannel]?: string };

/**
 * Keyed by Milestone id: the timestamp of a first Reading at or above a
 * pending Milestone, waiting for a second one.
 */
export type MilestonesPending = Record<string, string>;

/**
 * Keyed by Milestone id: for a Milestone made pending again by an edit, the
 * newest Reading time counted before the edit. A Reading no newer than it does
 * not count again.
 */
export type MilestonesSeen = Record<string, string>;

/**
 * #295: the timestamp of a first Reading inside the Smoker Range, waiting for
 * a second one, and the newest Reading time the Smoker Ready rule has looked
 * at, inside the range or not. A Reading no newer than `seen` is skipped, so a
 * redelivered or late Reading never counts, for the current Smoker Target or a
 * new one.
 */
export interface SmokerReadyStored {
  pending?: string;
  seen?: string;
}

/** #296: the Alarm rule's excursion, clear-run, newest-seen and Notification times (./alarm-rule.ts). */
export interface AlarmRuleStored {
  /** The first Reading of the current excursion while no Alarm is open. */
  readonly outSince?: string;
  /** The first Reading back inside while an Alarm is open. */
  readonly insideSince?: string;
  /** The newest Reading time looked at. */
  readonly seen?: string;
  /** Food Port → the first Reading without a temperature, while no Alarm is open for it. */
  readonly foodLostSince?: Readonly<Partial<Record<`${FoodPort}`, string>>>;
  /** Food Port → the first Reading back with a temperature, while an Alarm is open for it. */
  readonly foodBackSince?: Readonly<Partial<Record<`${FoodPort}`, string>>>;
  /** The newest Reading time the Food Probe Lost rule looked at. */
  readonly foodSeen?: string;
  /** Alarm id → when its last Notification was sent (server clock). */
  readonly notifiedAt?: Readonly<Record<string, string>>;
  /** #297: when a Reading of the Cook last arrived (server clock), for Device Silent. */
  readonly deviceHeardAt?: string;
}

/** The rules' stored-only fields of a cook document. */
export interface ActiveCookStoredFields {
  /** #237, on cooks stored before Cuts and #368. */
  targetsPending?: TargetsPending;
  targetsSeen?: TargetsPending;
  targetsAlerted?: TargetsAlerted;
  /** #355: the Milestone rule's pending and newest-seen Reading times. */
  milestonesPending?: MilestonesPending;
  milestonesSeen?: MilestonesSeen;
  /** #368: the Smoker Ready rule's pending and newest-seen Reading times. */
  smokerReadyStored?: SmokerReadyStored;
  /** #296: the Alarm rule's excursion, clear-run, newest-seen and Notification times. */
  alarmsStored?: AlarmRuleStored;
}
