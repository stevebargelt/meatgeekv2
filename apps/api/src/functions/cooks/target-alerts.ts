import type { DeviceConfiguration } from '@meatgeekv2/api-interfaces';
import { ValueType, type Meter } from '@opentelemetry/api';

import type { PushRequest, PushResult } from '../../shared/apns/apns-client';
import type { StoredCookDocument } from '../../shared/cosmos/cooks-repository';
import type { StoredPushToken } from '../../shared/cosmos/push-tokens-repository';
import { API_METRICS } from '../../shared/telemetry/metrics';
import { milestonesAlertedOf, milestoneStateOf } from './cook-milestones';

/**
 * #244 — the alert a reached target sends to each of the cook owner's phones
 * (spec #237, "The alert").
 *
 * WHEN. Two kinds of alert are due (#355). Smoker Ready (#368, the Smoker
 * Ready Notification), when the cook's Smoker Ready is ready and its
 * `readyAt` is not the one in `smokerReadyAlerted`: Smoker Ready happens once
 * per Smoker Target (./smoker-rule.ts), so it is sent once per Smoker Target,
 * and again after a change once the Smoker is ready for the new one. It
 * replaces #237's "Smoker reached" alert. A Milestone, keyed by its id, when it is reached and its
 * `reachedAt` is not the one in `milestonesAlerted`: each reach is its own
 * alert, so a Milestone made pending by an edit and reached again is due
 * again. An acknowledged Milestone is never due.
 *
 * RECORDED ONLY ON AN ANSWER. A channel is recorded as alerted only when
 * every phone's push got a final answer from Apple: accepted (200), the token
 * is dead (410, or 400 BadDeviceToken) and has been deleted, or refused for
 * another reason (the token is kept). A refusal is final because sending the
 * same push again is refused the same way, and would repeat the alert on the
 * phones that did accept it with every batch of the cook. A push with no
 * answer (a network failure, a 5xx, a 429) is not recorded, so the channel
 * stays due and is sent again: a rare duplicate on a phone that did accept,
 * never a missed alert.
 * A user with no phones has nothing to send, and the channel is recorded so a
 * phone registered later is not sent an old alert.
 *
 * TEXT. A Milestone: title "Brisket reached 165 °F" (the Cut), in the device's
 * unit, converted from °F as the app's live panel converts it; body the
 * cook's name and its action label: "Sunday brisket: Wrap". Smoker Ready:
 * title "Sunday brisket: Smoker ready at 228 °F" (the Smoker Probe on the
 * Reading that made it ready), no body. When the push is sent more than
 * {@link LATE_READING_MS} after the reach (a late reading, buffered while the
 * device was offline), the title ends with how long ago: "… 40 minutes ago".
 * A duration, never a clock time: the server has no trustworthy time zone.
 *
 * PAYLOAD. `interruption-level: time-sensitive`; `thread-id` is the cook id,
 * so one cook's alerts group together; `cookId` at the top level for the app
 * to open that cook. A Milestone's alert adds `category` MILESTONE_REACHED and
 * its `milestoneId`, for the app's Acknowledge action (#357). No token, no
 * user id.
 *
 * METRIC. `meatgeek.alert.accept_lag_ms`: from the reach (`reachedAt`, the
 * device's clock) to Apple accepting the push. Aim: under 30 s in normal
 * running. A late reach is recorded with `late: true` so it does not hide the
 * normal case.
 *
 * Nothing here logs. The handler logs counts only; a token never leaves this
 * module except to the APNs client and the token store.
 */

/** The unit a device shows temperatures in. Readings and targets are in °F. */
export type TemperatureUnit = DeviceConfiguration['temperatureUnit'];

/** A reading this much older than the time its alert is sent is late. */
export const LATE_READING_MS = 2 * 60 * 1000;

/** The time from a reach to Apple accepting its alert. Source-fixed name. */
export const ALERT_ACCEPT_LAG_METRIC = API_METRICS.alertAcceptLag.name;

/**
 * A °F value in the device's unit, as the live panel shows it
 * (apps/web/src/live/format.ts `toDisplayUnit`, and the iOS `LiveText`):
 * converted, rounded half up to one decimal, never -0.
 */
export function toDisplayUnit(fahrenheit: number, unit: TemperatureUnit): number {
  const value = unit === 'celsius' ? ((fahrenheit - 32) * 5) / 9 : fahrenheit;
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function unitSymbol(unit: TemperatureUnit): string {
  return unit === 'celsius' ? '°C' : '°F';
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** "40 minutes ago", "1 hour ago", "2 hours 5 minutes ago". Whole minutes, rounded down. */
export function agoText(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) {
    return `${plural(minutes, 'minute')} ago`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0
    ? `${plural(hours, 'hour')} ago`
    : `${plural(hours, 'hour')} ${plural(rest, 'minute')} ago`;
}

export interface AlertText {
  readonly title: string;
  readonly body: string;
}

export function alertText(input: {
  readonly alert: DueAlert;
  readonly targetF: number;
  readonly unit: TemperatureUnit;
  readonly cookName: string;
  readonly reachedAt: string;
  readonly now: Date;
}): AlertText {
  const temperature = `${toDisplayUnit(input.targetF, input.unit)} ${unitSymbol(input.unit)}`;
  const age = input.now.getTime() - Date.parse(input.reachedAt);
  const late = age > LATE_READING_MS ? ` ${agoText(age)}` : '';
  if (input.alert.kind === 'smokerReady') {
    return {
      title: `${input.cookName}: Smoker ready at ${temperature}${late}`,
      body: '',
    };
  }
  return {
    title: `${input.alert.cutName} reached ${temperature}${late}`,
    body: `${input.cookName}: ${input.alert.action}`,
  };
}

/**
 * The notification category of a Milestone's alert: the iPhone app registers
 * it with an Acknowledge action (#357), which acknowledges `milestoneId`.
 */
export const MILESTONE_ALERT_CATEGORY = 'MILESTONE_REACHED';

/**
 * The APNs payload of one alert. A Milestone's (`milestoneId` given) also
 * carries {@link MILESTONE_ALERT_CATEGORY} and, at the top level, its
 * `milestoneId`, so the app's Acknowledge action knows what to acknowledge.
 */
export function alertPayload(
  cookId: string,
  text: AlertText,
  milestoneId?: string
): { aps: Record<string, unknown>; [key: string]: unknown } {
  const aps: Record<string, unknown> = {
    alert: text.body === '' ? { title: text.title } : { title: text.title, body: text.body },
    sound: 'default',
    'interruption-level': 'time-sensitive',
    'thread-id': cookId,
  };
  if (milestoneId === undefined) {
    return { aps, cookId };
  }
  return { aps: { ...aps, category: MILESTONE_ALERT_CATEGORY }, cookId, milestoneId };
}

/** A due alert: Smoker Ready, or a Milestone's reach, not yet alerted. For
 *  Smoker Ready, `reachedAt` is its `readyAt` and `targetF` the Smoker Probe
 *  on that Reading. */
export type DueAlert =
  | {
      readonly kind: 'smokerReady';
      readonly reachedAt: string;
      readonly targetF: number;
    }
  | {
      readonly kind: 'milestone';
      readonly milestoneId: string;
      readonly cutName: string;
      readonly action: string;
      readonly reachedAt: string;
      readonly targetF: number;
    };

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
  const smokerReadyAlerted =
    readyAt !== undefined && done.some(d => d.kind === 'smokerReady' && d.reachedAt === readyAt)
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

/** A token Apple will never deliver to again. */
export function isDeadToken(result: PushResult): boolean {
  return result.status === 410 || (result.status === 400 && result.reason === 'BadDeviceToken');
}

export interface AlertSenderDeps {
  send(push: PushRequest): Promise<PushResult>;
  /** Deletes a dead token. A failure here leaves the token for the next alert. */
  removeToken(tokenId: string): Promise<void>;
  now(): Date;
  readonly meter: Meter;
}

export interface AlertOutcome {
  /** The due alerts every phone answered: recorded as alerted. */
  readonly done: DueAlert[];
  readonly accepted: number;
  /** Pushes with no final answer: sent again with the next batch. */
  readonly unanswered: number;
  /** Pushes Apple refused for a reason other than a dead token: final, not sent again. */
  readonly refused: number;
  readonly deadTokens: number;
}

/** Sends each due alert to each phone. Never throws. */
export async function sendAlerts(
  cook: Pick<StoredCookDocument, 'id' | 'name'>,
  due: readonly DueAlert[],
  tokens: readonly StoredPushToken[],
  unit: TemperatureUnit,
  deps: AlertSenderDeps
): Promise<AlertOutcome> {
  let accepted = 0;
  let unanswered = 0;
  let refused = 0;
  const dead = new Set<string>();
  const done: DueAlert[] = [];
  const histogram = acceptLagHistogram(deps.meter);

  for (const alert of due) {
    const text = alertText({
      alert,
      targetF: alert.targetF,
      unit,
      cookName: cook.name,
      reachedAt: alert.reachedAt,
      now: deps.now(),
    });
    const payload = alertPayload(cook.id, text, alert.kind === 'milestone' ? alert.milestoneId : undefined);
    let final = true;
    for (const token of tokens) {
      if (dead.has(token.id)) {
        continue;
      }
      let result: PushResult;
      try {
        result = await deps.send({
          deviceToken: token.token,
          pushType: 'alert',
          priority: 10,
          payload,
        });
      } catch {
        unanswered += 1;
        final = false;
        continue;
      }
      if (result.accepted) {
        accepted += 1;
        recordAcceptLag(histogram, alert.reachedAt, deps.now());
      } else if (isDeadToken(result)) {
        dead.add(token.id);
      } else if (result.status >= 500 || result.status === 429) {
        // Apple was unavailable: no answer, so it is sent again.
        unanswered += 1;
        final = false;
      } else {
        // Refused for another reason: an answer. Sending it again would be
        // refused again and repeat the alert on the phones that accepted it.
        refused += 1;
      }
    }
    if (final) {
      done.push(alert);
    }
  }

  for (const tokenId of dead) {
    try {
      await deps.removeToken(tokenId);
    } catch {
      // Left for the next alert to delete.
    }
  }
  return { done, accepted, unanswered, refused, deadTokens: dead.size };
}

interface Histogram {
  record(value: number, attributes?: Record<string, boolean>): void;
}

function acceptLagHistogram(meter: Meter): Histogram | undefined {
  try {
    return meter.createHistogram(ALERT_ACCEPT_LAG_METRIC, {
      description: API_METRICS.alertAcceptLag.description,
      unit: API_METRICS.alertAcceptLag.unit,
      valueType: ValueType.INT,
    });
  } catch {
    return undefined;
  }
}

function recordAcceptLag(
  histogram: Histogram | undefined,
  reachedAt: string,
  acceptedAt: Date
): void {
  try {
    const lag = Math.round(acceptedAt.getTime() - Date.parse(reachedAt));
    if (Number.isNaN(lag)) {
      return;
    }
    const value = Math.max(0, lag);
    histogram?.record(value, lag > LATE_READING_MS ? { late: true } : {});
  } catch {
    // Measurement only.
  }
}
