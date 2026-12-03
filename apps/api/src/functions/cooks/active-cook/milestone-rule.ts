import type {
  Cut,
  FoodPort,
  Milestone,
  TemperatureReading,
} from '@meatgeekv2/api-interfaces';

import { invalidSmokerTarget } from './smoker-rule';
import type { MilestonesPending, MilestonesSeen } from './stored-types';

/**
 * The Milestone rule (#294): #237's target rule (the probes' half, now gone), rekeyed
 * from channel to Cut and Milestone.
 *
 * A pending Milestone is REACHED when its Cut's Food Port reads at or above the
 * Milestone's temperature on two Readings in a row. One Reading does not
 * count, so a single spike never does. A reached Milestone stays reached while
 * the Cut cools: moving the probe to another piece of meat is a reassignment
 * of the Food Port (an edit), which replaces #237's 15 °F re-arm. The Owner
 * then ACKNOWLEDGES it; a Milestone carrying a Smoker Target hands that target
 * back to apply to the Cook.
 *
 * EDITS. Editing a Milestone's temperature, or reassigning its Cut's Food
 * Port, makes it pending again. The newest Reading time it had counted is kept
 * in `seen`, so a Reading already counted before the edit (redelivered by the
 * event hub) does not count after it: a Milestone the Cut has already passed
 * is reached on the next two Readings. Editing only the action label or Smoker
 * Target keeps the state.
 *
 * Time is always a Reading's own timestamp (the device clock). Readings are
 * applied oldest first. A Reading no newer than a Milestone's pending, reached
 * or seen time is ignored, as in #237. Which Readings reach the rule is decided
 * by the caller, by time (#586): a Reading counts for a Cook when it comes from
 * the Cook's Device and was taken within `[startTime, endTime)`, whatever cook
 * id the Device stamped on it (./active-cook/active-cook.ts `readingsOfCook`).
 *
 * `editCuts` and `applyMilestoneReadings` return the same object when nothing
 * changed, so the caller can skip the write; `acknowledgeMilestone` returns
 * `undefined` then. None mutates its arguments.
 */

export interface MilestoneRuleState {
  readonly cuts: readonly Cut[];
  /** Stored only: per Milestone id, a first Reading at or above it. */
  readonly pending: MilestonesPending;
  /** Stored only: per Milestone id made pending by an edit, the newest Reading time counted before it. */
  readonly seen: MilestonesSeen;
}

/** A Milestone as the Owner writes it: its state is the rule's to set. */
export type MilestoneInput = Pick<Milestone, 'id' | 'temperature' | 'action' | 'smokerTarget'>;

/** A Cut as the Owner writes it, when starting a Cook or editing one. */
export type CutInput = Omit<Cut, 'milestones'> & { milestones: readonly MilestoneInput[] };

const FOOD_PORT_FIELD: Record<FoodPort, keyof TemperatureReading> = {
  1: 'food1Temp',
  2: 'food2Temp',
  3: 'food3Temp',
  4: 'food4Temp',
};

function isFoodPort(value: unknown): value is FoodPort {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 4;
}

function isNewer(timestamp: string, than: string | undefined): boolean {
  return than === undefined || Date.parse(timestamp) > Date.parse(than);
}

function latest(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/**
 * Why `cuts` cannot be saved, or `undefined` when they can: every Cut needs a
 * name, a kind of meat and a Food Port from 1 to 4 that no other Cut has, and
 * every Milestone a finite temperature and an action label. Ids are unique.
 */
export function invalidCuts(cuts: readonly CutInput[]): string | undefined {
  if (!Array.isArray(cuts)) {
    return 'Cuts must be a list';
  }
  const ports = new Set<number>();
  const cutIds = new Set<string>();
  const milestoneIds = new Set<string>();
  for (const cut of cuts) {
    if (typeof cut.id !== 'string' || cut.id.trim() === '' || cutIds.has(cut.id)) {
      return 'Each Cut needs a unique id';
    }
    cutIds.add(cut.id);
    if (typeof cut.name !== 'string' || cut.name.trim() === '') {
      return 'Each Cut needs a name';
    }
    if (typeof cut.meatType !== 'string' || cut.meatType.trim() === '') {
      return 'Each Cut needs a kind of meat';
    }
    if (cut.weight !== undefined && !(Number.isFinite(cut.weight) && cut.weight > 0)) {
      return 'A Cut weight must be a positive number';
    }
    if (!isFoodPort(cut.foodPort)) {
      return 'A Cut Food Port must be 1, 2, 3 or 4';
    }
    if (ports.has(cut.foodPort)) {
      return `Food Port ${cut.foodPort} has more than one Cut`;
    }
    ports.add(cut.foodPort);
    if (!Array.isArray(cut.milestones)) {
      return 'Each Cut needs a list of Milestones';
    }
    for (const m of cut.milestones) {
      if (typeof m.id !== 'string' || m.id.trim() === '' || milestoneIds.has(m.id)) {
        return 'Each Milestone needs a unique id';
      }
      milestoneIds.add(m.id);
      // Number.isFinite does not coerce: a string or null is not finite.
      if (!Number.isFinite(m.temperature)) {
        return 'Each Milestone needs a temperature';
      }
      if (typeof m.action !== 'string' || m.action.trim() === '') {
        return 'Each Milestone needs an action';
      }
      const smokerTargetError =
        m.smokerTarget === undefined ? undefined : invalidSmokerTarget(m.smokerTarget);
      if (smokerTargetError !== undefined) {
        // Stryker disable next-line Regex: every invalidSmokerTarget message starts with its only "The ", and replace changes the first match only, so an unanchored /The / changes the same text
        return smokerTargetError.replace(/^The /, 'A Milestone ');
      }
    }
  }
  return undefined;
}

/**
 * The state after the Owner saves `next` as the Cook's Cuts (also how a Cook
 * starts: from an empty state). Cuts and Milestones absent from `next` are
 * removed; new ones start pending. Assumes `invalidCuts(next)` passed.
 */
export function editCuts(state: MilestoneRuleState, next: readonly CutInput[]): MilestoneRuleState {
  const before = new Map<string, { milestone: Milestone; foodPort: FoodPort }>();
  for (const cut of state.cuts) {
    for (const milestone of cut.milestones) {
      before.set(milestone.id, { milestone, foodPort: cut.foodPort });
    }
  }
  const pending: MilestonesPending = {};
  const seen: MilestonesSeen = {};
  let changed = next.length !== state.cuts.length;

  const cuts: Cut[] = next.map(cut => ({
    id: cut.id,
    name: cut.name,
    meatType: cut.meatType,
    ...(cut.weight !== undefined ? { weight: cut.weight } : {}),
    foodPort: cut.foodPort,
    milestones: cut.milestones.map((input): Milestone => {
      const fields = {
        id: input.id,
        temperature: input.temperature,
        action: input.action,
        ...(input.smokerTarget !== undefined ? { smokerTarget: input.smokerTarget } : {}),
      };
      const old = before.get(input.id);
      if (old === undefined) {
        changed = true;
        return { ...fields, state: 'pending' };
      }
      const kept = old.milestone.temperature === input.temperature && old.foodPort === cut.foodPort;
      const oldPending = state.pending[input.id];
      const oldSeen = state.seen[input.id];
      if (kept) {
        if (
          old.milestone.action !== input.action ||
          old.milestone.smokerTarget !== input.smokerTarget
        ) {
          changed = true;
        }
        if (oldPending !== undefined) pending[input.id] = oldPending;
        if (oldSeen !== undefined) seen[input.id] = oldSeen;
        const { state: milestoneState, reachedAt, acknowledgedAt } = old.milestone;
        return {
          ...fields,
          state: milestoneState,
          ...(reachedAt !== undefined ? { reachedAt } : {}),
          ...(acknowledgedAt !== undefined ? { acknowledgedAt } : {}),
        };
      }
      changed = true;
      const watermark = latest(oldSeen, latest(old.milestone.reachedAt, oldPending));
      if (watermark !== undefined) seen[input.id] = watermark;
      return { ...fields, state: 'pending' };
    }),
  }));

  if (!changed) {
    changed = cuts.some((cut, i) => {
      const old = state.cuts[i];
      return (
        cut.id !== old.id ||
        cut.name !== old.name ||
        cut.meatType !== old.meatType ||
        cut.weight !== old.weight ||
        cut.foodPort !== old.foodPort ||
        cut.milestones.length !== old.milestones.length ||
        cut.milestones.some((m, j) => m.id !== old.milestones[j].id)
      );
    });
  }
  return changed ? { cuts, pending, seen } : state;
}

/** The state after `readings` (see the rule above). */
export function applyMilestoneReadings(
  state: MilestoneRuleState,
  readings: readonly TemperatureReading[]
): MilestoneRuleState {
  const pending: MilestonesPending = { ...state.pending };
  const seen: MilestonesSeen = { ...state.seen };
  const cuts: Cut[] = state.cuts.map(cut => ({ ...cut, milestones: [...cut.milestones] }));
  let changed = false;

  const ordered = [...readings].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  for (const reading of ordered) {
    const readingAt = reading.timestamp;
    for (const cut of cuts) {
      const value = reading[FOOD_PORT_FIELD[cut.foodPort]];
      if (typeof value !== 'number') continue;
      cut.milestones.forEach((milestone, index) => {
        if (milestone.state !== 'pending') return;
        const pendingAt = pending[milestone.id];
        if (!isNewer(readingAt, pendingAt) || !isNewer(readingAt, seen[milestone.id])) return;
        if (value >= milestone.temperature) {
          if (pendingAt === undefined) {
            pending[milestone.id] = readingAt;
          } else {
            cut.milestones[index] = { ...milestone, state: 'reached', reachedAt: readingAt };
            delete pending[milestone.id];
            delete seen[milestone.id];
          }
          changed = true;
        } else if (pendingAt !== undefined) {
          delete pending[milestone.id];
          changed = true;
        }
      });
    }
  }

  return changed ? { cuts, pending, seen } : state;
}

/**
 * The state after the Owner acknowledges a reached Milestone at `at`, and the
 * Smoker Target it carries (to apply to the Cook), or `undefined` when there is
 * no such reached Milestone (pending, already acknowledged or unknown).
 */
export function acknowledgeMilestone(
  state: MilestoneRuleState,
  milestoneId: string,
  at: string
): { state: MilestoneRuleState; smokerTarget?: number } | undefined {
  let found: Milestone | undefined;
  const cuts = state.cuts.map(cut => {
    const index = cut.milestones.findIndex(m => m.id === milestoneId && m.state === 'reached');
    if (index < 0) return cut;
    found = cut.milestones[index];
    const milestones = [...cut.milestones];
    milestones[index] = { ...found, state: 'acknowledged', acknowledgedAt: at };
    return { ...cut, milestones };
  });
  if (found === undefined) return undefined;
  return {
    state: { ...state, cuts },
    ...(found.smokerTarget !== undefined ? { smokerTarget: found.smokerTarget } : {}),
  };
}
