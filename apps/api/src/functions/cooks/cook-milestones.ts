import type {
  Cut,
  FoodPort,
  Milestone,
  TargetsReached,
  TargetTemperatures,
} from '@meatgeekv2/api-interfaces';

import type { StoredCookDocument } from '../../shared/cosmos/cooks-repository';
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
 * next pending Milestone of that Cut ({@link nextPendingTargets}).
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
  return { cuts, pending, seen: {} };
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

/** The Cut on `port`, if any. */
function cutOn(cuts: readonly Cut[], port: FoodPort): Cut | undefined {
  return cuts.find(cut => cut.foodPort === port);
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

/** Per Food Port, the temperature of its Cut's next (lowest) pending Milestone. */
export function nextPendingTargets(cuts: readonly Cut[]): Partial<Record<Probe, number>> {
  const targets: Partial<Record<Probe, number>> = {};
  for (const port of FOOD_PORTS) {
    const pending = (cutOn(cuts, port)?.milestones ?? []).filter(m => m.state === 'pending');
    if (pending.length === 0) continue;
    targets[probeOf(port)] = Math.min(...pending.map(m => m.temperature));
  }
  return targets;
}

/**
 * The stored fields for `state`, with the contract's `targetsReached` probes
 * rebuilt from it over the smoker's `grill` entry in `targetsReached`.
 */
export function milestoneFields(
  state: MilestoneRuleState,
  targetsReached: TargetsReached | undefined
): Pick<StoredCookDocument, 'cuts' | 'milestonesPending' | 'milestonesSeen' | 'targetsReached'> {
  const reached: TargetsReached = { ...probesReachedOf(state.cuts) };
  if (targetsReached?.grill !== undefined) reached.grill = targetsReached.grill;
  const nonEmpty = <T extends object>(map: T): T | undefined =>
    Object.keys(map).length > 0 ? map : undefined;
  return {
    cuts: [...state.cuts],
    milestonesPending: nonEmpty(state.pending),
    milestonesSeen: nonEmpty(state.seen),
    targetsReached: nonEmpty(reached),
  };
}
