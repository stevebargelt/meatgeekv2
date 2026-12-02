import type { StoredCookDocument } from '../../../shared/cosmos/cooks-repository';
import type { DueAlert } from '../target-alerts';
import { milestonesAlertedOf, milestoneStateOf } from './cook-milestones';

/**
 * #244, #368 — which Smoker Ready and Milestone alerts a stored Cook still owes
 * (../target-alerts.ts sends them), and what it records once they are sent.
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
export function smokerReadyAlertedOf(cook: StoredCookDocument): string | undefined {
  return cook.smokerReadyAlerted ?? cook.targetsAlerted?.grill;
}

/** The cook's alerts not yet sent: Smoker Ready first, then the Milestones in Cut order. */
export function dueAlerts(cook: StoredCookDocument): DueAlert[] {
  const due: DueAlert[] = [];
  const ready = smokerReadyOf(cook);
  if (ready !== undefined && smokerReadyAlertedOf(cook) !== ready.at) {
    due.push({ kind: 'smokerReady', reachedAt: ready.at, targetF: ready.temperature });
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
        targetF: m.temperature,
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
export function recordAlerted(
  cook: StoredCookDocument,
  done: readonly DueAlert[]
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
