import type { AlarmKind, TemperatureReading } from '@meatgeekv2/api-interfaces';

import type { ActivityChannels, PushResult } from '../../../shared/apns/apns-client';
import { ApnsConfigError } from '../../../shared/apns/apns-config';
import { ApnsTransportError } from '../../../shared/apns/apns-transport';
import type { StoredCookDocument } from '../../../shared/cosmos/cooks-repository';
import type { TemperatureUnit } from '../temperature-unit';
import { activityCutsOf, openSmokerAlarm, smokerRangeOf } from '../active-cook/active-cook';

/**
 * #250 — the server keeps each running cook's lock-screen activity current
 * with the app closed (spec #237, "The lock-screen activity").
 *
 * BROADCAST CHANNELS, NOT A TOKEN PER ACTIVITY. The owner's trials (#249)
 * showed that a fresh activity's update token is not shown to reach the
 * server while the app is swiped away (T4), and that APNs answers 200 for the
 * token of an ended activity (T5), so per-activity tokens would leave a
 * restarted activity unupdatable and would have to be expired by the server
 * on its own. One iOS 18 broadcast channel per cook avoids both: the server
 * creates it, stores its id on the cook (`liveActivityChannelId`), every
 * phone's activity for that cook subscribes to it, and the server sends each
 * update once, to the channel, whatever phones are listening.
 *
 * RATE. About one update a minute per running cook, at low priority (5),
 * which does not count against the update budget: an update goes when the
 * last accepted one is {@link ACTIVITY_UPDATE_INTERVAL_MS} old or more, never
 * one per reading. A target reached since the last update goes at once, at
 * high priority (10), with no alert of its own: the normal notification
 * (./notifications/) is the alert. So does an Alarm raised or cleared since
 * the last update (#296); an acknowledgement alone waits for the next one.
 *
 * STALE. Each update sets `stale-date` {@link ACTIVITY_STALE_AFTER_MS} ahead,
 * so the activity shows "as of" by itself when updates stop.
 *
 * END. When the cook stops, an end goes at once at high priority with the
 * last temperatures and a `dismissal-date` {@link ACTIVITY_DISMISS_AFTER_MS}
 * later; then the channel is deleted (the way a dead phone token is).
 *
 * The payload's `content-state` is the spec's `CookActivityContentState`
 * (libs/api-specs/spec/components/schemas/live-activity.yaml), held by the
 * contract tests. Nothing here throws to its caller.
 *
 * LOGGED. Each channel call Apple refuses, or that gets no answer, is one
 * warning, {@link ACTIVITY_CHANNEL_FAILED}, with the cook id, the operation,
 * Apple's status and reason (#329; see docs/monitoring/observability.md).
 * Every channel call, answered or not, is also one info line,
 * {@link channelCallMessage}, with Apple's status and, for a broadcast, the
 * event, priority and `apns-id` (#510). A due update that fails before any
 * channel call is one warning, {@link updateFailedMessage}. No token, key
 * or channel id is logged.
 */

const ACTIVITY_UPDATE_INTERVAL_MS = 60 * 1000;
export const ACTIVITY_STALE_AFTER_MS = 3 * 60 * 1000;
const ACTIVITY_DISMISS_AFTER_MS = 15 * 60 * 1000;

/** The spec's `CookActivityContentState`. */
export interface CookActivityContentState {
  smokerTemp?: number;
  food1Temp?: number;
  food2Temp?: number;
  food3Temp?: number;
  food4Temp?: number;
  targetTemps?: StoredCookDocument['targetTemps'];
  /** #371: the Smoker Range, ± °F around `targetTemps.grill`; only with it. */
  smokerRange?: number;
  temperatureUnit: TemperatureUnit;
  readingTime?: string;
  targetsReached?: { probe1?: string; probe2?: string; probe3?: string; probe4?: string };
  /** #380: the name of the Cut on each Food Port, shown in place of "Food N". */
  cutNames?: { probe1?: string; probe2?: string; probe3?: string; probe4?: string };
  updatedAt?: string;
  ended?: boolean;
  endedAt?: string;
  /** #252: ended and replaced by a fresh activity; "Open MeatGeek to resume". */
  replaced?: boolean;
  /** #296: the cook's open Alarm, the spec's `CookActivityAlarm`. */
  alarm?: CookActivityAlarm;
}

/** The spec's `CookActivityAlarm`: an open Alarm without its id. */
interface CookActivityAlarm {
  kind: AlarmKind;
  raisedAt: string;
  temperature: number;
  acknowledgedAt?: string;
}

const PROBES = ['probe1', 'probe2', 'probe3', 'probe4'] as const;
const TEMPS = ['smokerTemp', 'food1Temp', 'food2Temp', 'food3Temp', 'food4Temp'] as const;

/**
 * The content state for the cook's latest reading. The smoker is never in
 * `targetsReached`. The wire shape is #250's, filled from the Milestones
 * (#355): `targetTemps.probeN` is the next pending Milestone of the Cut on
 * Food Port N (its reached one when none is pending, since the widget marks a
 * reach only next to a target), `targetsReached.probeN` the `reachedAt` of its reached,
 * unacknowledged Milestone. `cutNames.probeN` is the name of the Cut on Food
 * Port N (#380). `smokerRange` is the cook's Smoker Range, sent only with a
 * Smoker Target (#371). `alarm` is the cook's open Alarm (#296).
 */
export function activityContentState(
  cook: StoredCookDocument,
  reading: Partial<TemperatureReading> | undefined,
  unit: TemperatureUnit,
  now: Date
): CookActivityContentState {
  const state: CookActivityContentState = { temperatureUnit: unit };
  for (const field of TEMPS) {
    const value = reading?.[field];
    if (typeof value === 'number') {
      state[field] = value;
    }
  }
  const cuts = activityCutsOf(cook);
  // A stored cook keeps its Smoker Target in `targetTemps.grill`; a cook as
  // returned (start-cook's) carries it as `smokerTarget` (#362).
  const smokerTarget = cook.targetTemps?.grill ?? cook.smokerTarget;
  const targets: NonNullable<CookActivityContentState['targetTemps']> = {
    ...(typeof smokerTarget === 'number' ? { grill: smokerTarget } : {}),
    ...cuts.targets,
  };
  if (Object.keys(targets).length > 0) {
    state.targetTemps = targets;
  }
  if (typeof smokerTarget === 'number') {
    state.smokerRange = smokerRangeOf(cook);
  }
  if (typeof reading?.timestamp === 'string') {
    state.readingTime = reading.timestamp;
  }
  const reached: NonNullable<CookActivityContentState['targetsReached']> = {};
  const probesReached = cuts.reached;
  for (const probe of PROBES) {
    const at = probesReached[probe]?.reachedAt;
    if (at !== undefined) {
      reached[probe] = at;
    }
  }
  if (Object.keys(reached).length > 0) {
    state.targetsReached = reached;
  }
  const names = cuts.names;
  if (Object.keys(names).length > 0) {
    state.cutNames = names;
  }
  // Only the Smoker's: CookActivityAlarm has no Food Port (#298).
  const open = openSmokerAlarm(cook);
  if (open?.temperature !== undefined) {
    state.alarm = {
      kind: open.kind,
      raisedAt: open.raisedAt,
      temperature: open.temperature,
      ...(open.acknowledgedAt === undefined ? {} : { acknowledgedAt: open.acknowledgedAt }),
    };
  }
  state.updatedAt = now.toISOString();
  return state;
}

const seconds = (ms: number) => Math.floor(ms / 1000);

/** The APNs payload of an update. */
function activityUpdatePayload(
  state: CookActivityContentState,
  now: Date
): Record<string, unknown> {
  return {
    aps: {
      timestamp: seconds(now.getTime()),
      event: 'update',
      'content-state': state,
      'stale-date': seconds(now.getTime() + ACTIVITY_STALE_AFTER_MS),
    },
  };
}

/** The `aps` of the end: "Cook ended", dismissed 15 minutes later. */
function activityEndAps(state: CookActivityContentState, now: Date): Record<string, unknown> {
  return {
    timestamp: seconds(now.getTime()),
    event: 'end',
    'content-state': state,
    'dismissal-date': seconds(now.getTime() + ACTIVITY_DISMISS_AFTER_MS),
  };
}

/**
 * A probe reach the activity has not been sent yet: one missing from, or
 * different in, the last accepted update's `targetsReached`. Compared with
 * what was sent, not by time, because `reachedAt` is the device's reading
 * time and arrives late, so a time comparison with the server's send time
 * would miss a fresh reach. The smoker is never marked.
 */
function reachedSinceLastUpdate(cook: StoredCookDocument): boolean {
  const sent = (cook.activityState as CookActivityContentState | undefined)?.targetsReached;
  const probesReached = activityCutsOf(cook).reached;
  return PROBES.some(probe => {
    const at = probesReached[probe]?.reachedAt;
    return at !== undefined && sent?.[probe] !== at;
  });
}

/**
 * #296: an Alarm raised or cleared since the last accepted update: the open
 * Alarm's `raisedAt` differs from the one that update carried (none on
 * either side included). An acknowledgement alone is not one.
 */
function alarmChangedSinceLastUpdate(cook: StoredCookDocument): boolean {
  const sent = (cook.activityState as CookActivityContentState | undefined)?.alarm?.raisedAt;
  return openSmokerAlarm(cook)?.raisedAt !== sent;
}

/** What to send now: nothing, a low-priority update, or a high-priority one. */
export function updatePriority(cook: StoredCookDocument, now: Date): 5 | 10 | undefined {
  if (reachedSinceLastUpdate(cook) || alarmChangedSinceLastUpdate(cook)) {
    return 10;
  }
  if (
    cook.activityUpdatedAt === undefined ||
    now.getTime() - Date.parse(cook.activityUpdatedAt) >= ACTIVITY_UPDATE_INTERVAL_MS
  ) {
    return 5;
  }
  return undefined;
}

/** A channel Apple no longer has: it is forgotten, and a new one is made. */
function isDeadChannel(result: PushResult): boolean {
  return result.status === 410 || (result.status === 400 && result.reason === 'BadChannelId');
}

export interface ActivityUpdateDeps {
  getChannels(): ActivityChannels;
  now(): Date;
  /** #329: where a failed channel call is warned; absent, nothing is logged. */
  warn?(message: string): void;
  /** #510: where every channel call is logged at info; absent, nothing is. */
  log?(message: string): void;
}

/** #329: the stable start of the warning for a failed channel call, for App Insights. */
export const ACTIVITY_CHANNEL_FAILED = 'activity channel call failed';

export type ChannelOperation = 'create' | 'broadcast' | 'delete';

/**
 * A thrown error as one word, never its text: `apns_unreachable` for the
 * transport's own failure (no connection, or no answer in time), the error's
 * code (e.g. `ECONNRESET`) when it is a bare code word, and `error` for
 * anything else, such as a provider token that could not be signed.
 */
export function errorCode(error: unknown): string {
  if (error instanceof ApnsTransportError) {
    return 'apns_unreachable';
  }
  if (error instanceof ApnsConfigError) {
    // Names the missing setting, never a value.
    return error.code;
  }
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : 'error';
}

/** #329: the one warning for a failed channel call. */
function channelFailureMessage(
  operation: ChannelOperation,
  cookId: string,
  status: number | 'none',
  reason: string | undefined
): string {
  return `${ACTIVITY_CHANNEL_FAILED} op=${operation} cookId=${cookId} status=${status} reason=${reason ?? 'none'}`;
}

/** #510: the payload's `aps.event` (`update`, `end`), `none` without one. */
function eventOf(payload: unknown): string {
  const event = (payload as { aps?: { event?: unknown } } | undefined)?.aps?.event;
  return typeof event === 'string' && /^[a-z]{1,16}$/.test(event) ? event : 'none';
}

/** #510: Apple's `apns-id`, a UUID; `none` without one, or for anything else. */
function apnsIdOf(result: PushResult | undefined): string {
  const id = result?.apnsId;
  return id !== undefined && /^[0-9A-Fa-f-]{1,64}$/.test(id) ? id : 'none';
}

/**
 * #510: the info line for one channel call, answered or not. A create says
 * whether Apple made a channel; a broadcast says which event at which
 * priority, and Apple's `apns-id`. Never a token, key or channel id.
 */
export function channelCallMessage(
  operation: ChannelOperation,
  cookId: string,
  status: number | 'none',
  detail: string
): string {
  // The words are written here, not in a module constant, so the tests that
  // build a line hold them (a constant is evaluated once, at load).
  const head = `activity channel call op=${operation} cookId=${cookId} status=${status}`;
  return detail === '' ? head : `${head} ${detail}`;
}

/**
 * #510: the warning for a due update that failed before any channel call:
 * the reading stream's `step` (`unit`, `write`) when it has one, and the
 * error as one word ({@link errorCode}), never its text.
 */
export function updateFailedMessage(
  cookId: string,
  error: unknown,
  step?: 'unit' | 'write'
): string {
  const where = step === undefined ? '' : ` step=${step}`;
  return `activity update failed cookId=${cookId}${where} reason=${errorCode(error)}`;
}

/**
 * #329: the same channels, warning once for each call Apple refused or did
 * not answer. #510: and logging every call, answered or not, at info.
 * Answers and errors pass through unchanged.
 */
export function watchChannels(
  channels: ActivityChannels,
  cookId: string,
  warn: ((message: string) => void) | undefined,
  log?: (message: string) => void
): ActivityChannels {
  const quietly = (write: ((message: string) => void) | undefined, message: () => string) => {
    try {
      write?.(message());
    } catch {
      // Logging never changes the outcome.
    }
  };
  const watched = async <T>(
    operation: ChannelOperation,
    call: () => Promise<T>,
    failed: (result: T) => { status: number; reason?: string } | undefined,
    detail: (result: T | undefined) => string,
    status: (result: T) => number
  ): Promise<T> => {
    let result: T;
    try {
      result = await call();
    } catch (error) {
      quietly(log, () => channelCallMessage(operation, cookId, 'none', detail(undefined)));
      quietly(warn, () => channelFailureMessage(operation, cookId, 'none', errorCode(error)));
      throw error;
    }
    quietly(log, () => channelCallMessage(operation, cookId, status(result), detail(result)));
    const failure = failed(result);
    if (failure) {
      quietly(warn, () => channelFailureMessage(operation, cookId, failure.status, failure.reason));
    }
    return result;
  };
  return {
    createChannel: () =>
      watched(
        'create',
        () => channels.createChannel(),
        r =>
          r.channelId !== undefined
            ? undefined
            : // A 2xx without a channel id is a failure too; say which.
              {
                status: r.status,
                reason: r.reason ?? (r.status < 300 ? 'no-channel-id' : undefined),
              },
        r => `channel=${r?.channelId !== undefined ? 'created' : 'none'}`,
        r => r.status
      ),
    broadcast: push =>
      watched(
        'broadcast',
        () => channels.broadcast(push),
        r => (r.accepted ? undefined : r),
        r => `event=${eventOf(push.payload)} priority=${push.priority} apnsId=${apnsIdOf(r)}`,
        r => r.status
      ),
    deleteChannel: channelId =>
      watched(
        'delete',
        () => channels.deleteChannel(channelId),
        r => (r.deleted ? undefined : r),
        () => '',
        r => r.status
      ),
  };
}

/** What the update step wants written on the cook; undefined for nothing. */
type ActivityWrite = Pick<
  StoredCookDocument,
  'liveActivityChannelId' | 'activityUpdatedAt' | 'activityState' | 'activityResubscribe'
>;

export interface ActivityUpdateOutcome {
  readonly sent?: 5 | 10;
  readonly write?: ActivityWrite;
}

/**
 * Sends the cook's activity update when one is due, creating the cook's
 * channel first if it has none. Never throws: a failure costs the update,
 * which is due again with the next batch.
 */
export async function updateCookActivity(
  cook: StoredCookDocument,
  reading: Partial<TemperatureReading> | undefined,
  unit: TemperatureUnit,
  deps: ActivityUpdateDeps
): Promise<ActivityUpdateOutcome> {
  try {
    const now = deps.now();
    const priority = updatePriority(cook, now);
    if (priority === undefined) {
      return {};
    }
    let client: ActivityChannels;
    try {
      client = deps.getChannels();
    } catch (error) {
      // #510: a due update that never reached Apple (missing APNs settings)
      // is one warning, not silence.
      try {
        deps.warn?.(updateFailedMessage(cook.id, error));
      } catch {
        // Logging never changes the outcome.
      }
      return {};
    }
    const channels = watchChannels(client, cook.id, deps.warn, deps.log);
    let channelId = cook.liveActivityChannelId;
    let created = false;
    if (channelId === undefined) {
      channelId = (await channels.createChannel()).channelId;
      if (channelId === undefined) {
        return {};
      }
      created = true;
    }
    const state = activityContentState(cook, reading, unit, now);
    let result: PushResult;
    try {
      result = await channels.broadcast({
        channelId,
        payload: activityUpdatePayload(state, now),
        priority,
      });
    } catch {
      // No answer: a channel made just now is kept for the next update.
      return created
        ? { write: { liveActivityChannelId: channelId, activityResubscribe: true } }
        : {};
    }
    if (result.accepted) {
      return {
        sent: priority,
        write: {
          liveActivityChannelId: channelId,
          activityUpdatedAt: now.toISOString(),
          activityState: state as unknown as Record<string, unknown>,
          // #252: no running activity took a channel made here; the restart
          // timer starts them on it.
          ...(created ? { activityResubscribe: true } : {}),
        },
      };
    }
    if (isDeadChannel(result) && !created) {
      return { write: { liveActivityChannelId: undefined } };
    }
    return created
      ? { write: { liveActivityChannelId: channelId, activityResubscribe: true } }
      : {};
  } catch {
    return {};
  }
}

/**
 * The end of a stopped cook's activity: "Cook ended" with the last
 * temperatures, sent at once at high priority, dismissed 15 minutes later;
 * then the channel is deleted. Never throws.
 */
export async function endCookActivity(
  cook: StoredCookDocument,
  deps: ActivityUpdateDeps,
  /** The device's unit, for an end with no update before it. */
  unit: TemperatureUnit = 'fahrenheit'
): Promise<{ sent: boolean; deleted: boolean }> {
  const channelId = cook.liveActivityChannelId;
  if (channelId === undefined) {
    return { sent: false, deleted: false };
  }
  let channels: ActivityChannels;
  try {
    channels = watchChannels(deps.getChannels(), cook.id, deps.warn, deps.log);
  } catch {
    return { sent: false, deleted: false };
  }
  let aps: Record<string, unknown> | undefined;
  try {
    const now = deps.now();
    const last = cook.activityState as CookActivityContentState | undefined;
    // #296: stopping clears the open Alarm, so the end carries none, even when
    // the last update did (and a build from before #296 can still decode it).
    const { alarm: _alarm, ...base } = last ?? activityContentState(cook, undefined, unit, now);
    const state: CookActivityContentState = {
      ...base,
      updatedAt: now.toISOString(),
      ended: true,
      ...(cook.endTime ? { endedAt: cook.endTime } : {}),
    };
    aps = activityEndAps(state, now);
  } catch {
    // No end to send; the channel is still deleted.
  }
  return endThenDelete(channels, channelId, aps);
}

/**
 * #829: the one "end, then delete" step, for the stop's end and the
 * restart's: `aps` goes to the channel's activities at high priority, then
 * the channel is deleted, whether or not the end went out (nothing would
 * delete it later). Without `aps` only the delete is made. Never throws.
 */
export async function endThenDelete(
  channels: ActivityChannels,
  channelId: string,
  aps: Record<string, unknown> | undefined
): Promise<{ sent: boolean; deleted: boolean }> {
  let sent = false;
  let deleted = false;
  if (aps !== undefined) {
    try {
      sent = (await channels.broadcast({ channelId, payload: { aps }, priority: 10 })).accepted;
    } catch {
      // The activity goes stale on its own, and iOS ends it after 8 hours.
    }
  }
  try {
    deleted = (await channels.deleteChannel(channelId)).deleted;
  } catch {
    // Left to Apple.
  }
  return { sent, deleted };
}
