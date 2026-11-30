import type {
  TargetsPending,
  TargetTemperatures,
  TargetsReached,
  TemperatureReading,
} from '@meatgeekv2/api-interfaces';

/**
 * The Smoker Target reached rule (#237's rule for the smoker, which #294 keeps
 * as a single value in this slice). The Food Probes moved to the Milestone
 * rule (./milestone-rule.ts, wired through ./cook-milestones.ts).
 *
 * The smoker has REACHED its target when it reads at or above it on two
 * Readings in a row. One Reading does not count, so a single spike never does.
 * It never re-arms by falling: lifting the lid drops the chamber far more than
 * any margin. A target already met when the Cook starts is reached under the
 * same rule. A Reading without a smoker temperature is not counted.
 *
 * State lives on the cook document under the `grill` key, so it holds across
 * batches, restarts and Function App instances:
 * - `targetsReached.grill` (in the contract): when it was reached;
 * - `targetsPending.grill` (stored only): a first Reading at or above it;
 * - `targetsSeen.grill` (stored only): after the target changed (#240), the
 *   newest Reading time counted under an earlier target.
 *
 * Time is a Reading's own timestamp (the device clock). Readings are applied
 * oldest first. A Reading no newer than the pending, reached or seen time is
 * ignored: the event hub delivering it again must not make one Reading two.
 *
 * Both functions return the same object when nothing changed and never mutate
 * their arguments. They only ever touch the `grill` key.
 */

export interface SmokerTargetState {
  readonly reachedAt?: string;
  readonly pendingAt?: string;
  readonly seenAt?: string;
}

/** `map`, or `undefined` when it is empty: empty state is stored as absent. */
export function nonEmpty<T extends object>(map: T | undefined): T | undefined {
  return map !== undefined && Object.keys(map).length > 0 ? map : undefined;
}

function isNewer(timestamp: string, than: string | undefined): boolean {
  return than === undefined || Date.parse(timestamp) > Date.parse(than);
}

function latest(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/** The smoker's state as stored on a cook. */
export function smokerTargetStateOf(cook: {
  readonly targetsReached?: TargetsReached;
  readonly targetsPending?: TargetsPending;
  readonly targetsSeen?: TargetsPending;
}): SmokerTargetState {
  const reachedAt = cook.targetsReached?.grill?.reachedAt;
  const pendingAt = cook.targetsPending?.grill;
  const seenAt = cook.targetsSeen?.grill;
  return {
    ...(reachedAt !== undefined ? { reachedAt } : {}),
    ...(pendingAt !== undefined ? { pendingAt } : {}),
    ...(seenAt !== undefined ? { seenAt } : {}),
  };
}

/**
 * #240: the state after the smoker target changes from `before` to `after`.
 * A changed, added or cleared target re-arms: the reached mark and a pending
 * Reading go, and the newest Reading time counted is kept as `seenAt`.
 */
export function retargetSmoker(
  state: SmokerTargetState,
  before: number | undefined,
  after: number | undefined
): SmokerTargetState {
  if (before === after) return state;
  if (state.reachedAt === undefined && state.pendingAt === undefined) return state;
  const seenAt = latest(state.seenAt, latest(state.reachedAt, state.pendingAt));
  return seenAt !== undefined ? { seenAt } : {};
}

/** The state after `readings` against the smoker `target` (see the rule above). */
export function applySmokerTargetReadings(
  state: SmokerTargetState,
  target: TargetTemperatures['grill'],
  readings: readonly TemperatureReading[]
): SmokerTargetState {
  if (typeof target !== 'number' || state.reachedAt !== undefined) return state;
  let pendingAt = state.pendingAt;
  let seenAt = state.seenAt;
  let reachedAt: string | undefined;
  let changed = false;

  const ordered = [...readings].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  for (const reading of ordered) {
    const value = reading.smokerTemp;
    if (typeof value !== 'number') continue;
    const at = reading.timestamp;
    if (reachedAt !== undefined) break;
    if (!isNewer(at, pendingAt) || !isNewer(at, seenAt)) continue;
    if (value >= target) {
      if (pendingAt === undefined) {
        pendingAt = at;
      } else {
        reachedAt = at;
        pendingAt = undefined;
        // The reached time is newer than the watermark and guards from here.
        seenAt = undefined;
      }
      changed = true;
    } else if (pendingAt !== undefined) {
      pendingAt = undefined;
      changed = true;
    }
  }

  if (!changed) return state;
  return {
    ...(reachedAt !== undefined ? { reachedAt } : {}),
    ...(pendingAt !== undefined ? { pendingAt } : {}),
    ...(seenAt !== undefined ? { seenAt } : {}),
  };
}

/** The `grill` key of each stored map, written over `maps`. */
export function withSmokerTarget(
  maps: {
    readonly targetsReached?: TargetsReached;
    readonly targetsPending?: TargetsPending;
    readonly targetsSeen?: TargetsPending;
  },
  smoker: SmokerTargetState
): { targetsReached: TargetsReached; targetsPending: TargetsPending; targetsSeen: TargetsPending } {
  const targetsReached: TargetsReached = { ...maps.targetsReached };
  const targetsPending: TargetsPending = { ...maps.targetsPending };
  const targetsSeen: TargetsPending = { ...maps.targetsSeen };
  delete targetsReached.grill;
  delete targetsPending.grill;
  delete targetsSeen.grill;
  if (smoker.reachedAt !== undefined) targetsReached.grill = { reachedAt: smoker.reachedAt };
  if (smoker.pendingAt !== undefined) targetsPending.grill = smoker.pendingAt;
  if (smoker.seenAt !== undefined) targetsSeen.grill = smoker.seenAt;
  return { targetsReached, targetsPending, targetsSeen };
}
