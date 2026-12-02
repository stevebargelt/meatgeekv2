import type {
  Cut,
  FoodPort,
  Milestone,
  TargetsReached,
  TargetTemperatures,
} from '@meatgeekv2/api-interfaces';

import type { StoredCookDocument } from '../../../shared/cosmos/cooks-repository';
import { editCuts, type CutInput, type MilestoneRuleState } from './milestone-rule';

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

export const FOOD_PORTS: readonly FoodPort[] = [1, 2, 3, 4];

export type Probe = 'probe1' | 'probe2' | 'probe3' | 'probe4';

export function probeOf(port: FoodPort): Probe {
  return `probe${port}`;
}

/** The action label of a Milestone made from a probe target. */
export const BRIDGE_ACTION = 'Target reached';

/** One Cut per probe target: Food Port N, named "Food N", one Milestone with id `probeN`. */
export function cutsForTargets(
  targets: TargetTemperatures | undefined,
  meatType: string | undefined
): CutInput[] {
  const cuts: CutInput[] = [];
  for (const port of FOOD_PORTS) {
    const temperature = targets?.[probeOf(port)];
    if (typeof temperature !== 'number') continue;
    cuts.push({
      id: `food-port-${port}`,
      name: `Food ${port}`,
      meatType: meatType !== undefined && meatType.trim() !== '' ? meatType : 'meat',
      foodPort: port,
      milestones: [{ id: probeOf(port), temperature, action: BRIDGE_ACTION }],
    });
  }
  return cuts;
}

const EMPTY: MilestoneRuleState = { cuts: [], pending: {}, seen: {} };

/** The Milestone rule's state of a stored cook (built from its targets when it has no Cuts). */
export function milestoneStateOf(cook: StoredCookDocument): MilestoneRuleState {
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
    if (at !== undefined && cut.milestones[0]?.state === 'pending') {
      pending[cut.milestones[0].id] = at;
    }
  }
  // #240's watermarks: a probe's counted reading time, kept whether or not it
  // still has a target, so a redelivered Reading never counts twice.
  const seen: Record<string, string> = {};
  for (const port of FOOD_PORTS) {
    const at = cook.targetsSeen?.[probeOf(port)];
    if (at !== undefined) seen[probeOf(port)] = at;
  }
  return { cuts, pending, seen };
}

function latest(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/**
 * `editCuts` for the probe targets `targets` (the bridge). A probe whose target
 * is cleared keeps its counted reading time in `seen` under its Milestone id,
 * and a target set again on that probe starts from it, as #240's retarget did:
 * a Reading counted before the clear never counts for the new target.
 */
export function editProbeTargets(
  state: MilestoneRuleState,
  targets: TargetTemperatures | undefined,
  meatType: string | undefined
): MilestoneRuleState {
  const after = editCuts(state, cutsForTargets(targets, meatType));
  if (after === state) return state;
  const kept = new Set(after.cuts.flatMap(cut => cut.milestones.map(m => m.id)));
  const seen: Record<string, string> = { ...after.seen };
  const carry = (id: string, at: string | undefined) => {
    const watermark = latest(seen[id], at);
    if (watermark !== undefined) seen[id] = watermark;
  };
  const before = new Set<string>();
  for (const cut of state.cuts) {
    for (const m of cut.milestones) {
      before.add(m.id);
      // Still on its Cut: editCuts already kept or moved its watermark.
      if (kept.has(m.id)) continue;
      carry(m.id, latest(state.seen[m.id], latest(m.reachedAt, state.pending[m.id])));
    }
  }
  // A cleared probe's watermark: kept, and taken up by a target set again.
  for (const [id, at] of Object.entries(state.seen)) {
    if (!before.has(id)) carry(id, at);
  }
  return { ...after, seen };
}

/** Per Milestone id, the `reachedAt` whose alert is recorded (#244). */
export function milestonesAlertedOf(cook: StoredCookDocument): Record<string, string> {
  if (cook.milestonesAlerted !== undefined || cook.cuts !== undefined) {
    return cook.milestonesAlerted ?? {};
  }
  const alerted: Record<string, string> = {};
  for (const port of FOOD_PORTS) {
    const at = cook.targetsAlerted?.[probeOf(port)];
    if (at !== undefined) alerted[probeOf(port)] = at;
  }
  return alerted;
}

function cutOn(cuts: readonly Cut[], port: FoodPort): Cut | undefined {
  return cuts.find(cut => cut.foodPort === port);
}

/** Per Food Port, the name of its Cut (#380): the lock screen's label in place of "Food N". */
export function cutNamesOf(cuts: readonly Cut[]): Partial<Record<Probe, string>> {
  const names: Partial<Record<Probe, string>> = {};
  for (const port of FOOD_PORTS) {
    const name = cutOn(cuts, port)?.name;
    if (name !== undefined) names[probeOf(port)] = name;
  }
  return names;
}

/** Per Food Port, the `reachedAt` of its Cut's reached, unacknowledged Milestone (the newest). */
export function probesReachedOf(cuts: readonly Cut[]): TargetsReached {
  const reached: TargetsReached = {};
  for (const port of FOOD_PORTS) {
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
export function nextPendingTargets(cuts: readonly Cut[]): Partial<Record<Probe, number>> {
  const targets: Partial<Record<Probe, number>> = {};
  for (const port of FOOD_PORTS) {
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
export function nonEmpty<T extends object>(map: T | undefined): T | undefined {
  return map !== undefined && Object.keys(map).length > 0 ? map : undefined;
}

/**
 * The stored fields for `state`, with `targetsReached` rebuilt from its
 * probes. #237's smoker reach (`grill`) is dropped: Smoker Ready replaced it
 * (#368, ./cook-smoker.ts).
 */
export function milestoneFields(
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
