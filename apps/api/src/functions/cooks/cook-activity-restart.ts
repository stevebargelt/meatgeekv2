import type { ActivityChannels, ApnsClient } from '../../shared/apns/apns-client';
import type { StoredCookDocument } from '../../shared/cosmos/cooks-repository';
import type { StoredPushToken } from '../../shared/cosmos/push-tokens-repository';
import { type CookActivityContentState, activityContentState, watchChannels } from './cook-activity';
import { startCookActivities } from './cook-activity-start';
import type { TemperatureUnit } from './target-alerts';

/**
 * #252 — a cook past 8 hours stays on the lock screen (spec #237, "The
 * lock-screen activity").
 *
 * iOS ends a Live Activity 8 hours after it starts. Before that, the server
 * ends the cook's activity and starts a fresh one on each of the owner's
 * phones by push, so a 14-hour brisket stays on the lock screen without the
 * Owner touching the phone. A timer (`restartCookActivities`, every
 * minute) runs it, so the restart happens on time when no readings arrive.
 *
 * ORDER. 1. A new broadcast channel is made: the old activities are
 * subscribed to the old one, so the end can reach them alone. 2. A
 * push-to-start goes to every phone with a push-to-start token, subscribed
 * to the new channel, with the cook's attributes (its `startTime`, so the
 * elapsed time still counts from the cook's start), the last temperatures
 * and the banner "Still cooking: <name>" with no sound. 3. The new channel
 * is recorded on the cook (`deps.record`), only while the cook still runs
 * on the channel the restart replaces. 4. An `end` goes to the old channel
 * with those temperatures and `replaced: true`, and no dismissal date: a
 * phone the fresh activity did not reach keeps the ended one on the lock
 * screen (up to iOS's 4 hours) saying "Open MeatGeek to resume"; opening the
 * app starts a new one. 5. The old channel is deleted.
 *
 * NOT RECORDED. When step 3 does not land (the cook stopped, or another
 * writer stored another channel, in between) or fails, the fresh activities
 * are ended on the new channel at once, leaving the lock screen, and the new
 * channel is deleted; the old channel is left alone, so a stop's end still
 * reaches the old activities.
 *
 * The cook then holds the new channel and `activityStartedAt`, so the next
 * restart is due 7½ hours later. The restart is recorded whether or not any
 * phone took it: retrying would ring "Still cooking" on the phones that did.
 * When no new channel can be made, nothing is sent and the restart is due
 * again on the next tick.
 *
 * CHANNEL CHANGED. An activity takes its channel only when it starts, so when
 * the cook had no channel at its start (the first reading made it) or Apple
 * dropped it (`410`/`BadChannelId`) and an update made another, no running
 * activity hears the cook's channel. The update marks the cook
 * `activityResubscribe`, and the timer restarts its activities at once, the
 * same way. Their old activities, local or on the dead channel, hear no end
 * and go stale; the app, when it next becomes active, keeps the activity
 * updated last and ends the other (`CookActivityTracker`).
 *
 * Alerts (./target-alerts.ts) go to the phones' device tokens, not through
 * the activity, so a failed restart costs them nothing. Nothing here throws.
 */

/** Restart this long after the activity started: half an hour inside iOS's 8 hours. */
export const ACTIVITY_RESTART_AFTER_MS = 450 * 60 * 1000; // 7½ hours

/** Every minute (NCRONTAB, seconds first). */
export const ACTIVITY_RESTART_SCHEDULE = '0 * * * * *';

/**
 * Dev only: the app setting that shortens the restart interval, in minutes,
 * so a restart can be watched (`MEATGEEK_ENVIRONMENT=dev`). Ignored anywhere
 * else, and when it is not a positive number.
 */
export const ACTIVITY_RESTART_MINUTES_SETTING = 'LIVE_ACTIVITY_RESTART_AFTER_MINUTES';

export function activityRestartAfterMs(env: Readonly<Record<string, string | undefined>>): number {
  if (env['MEATGEEK_ENVIRONMENT'] !== 'dev') {
    return ACTIVITY_RESTART_AFTER_MS;
  }
  const raw = env[ACTIVITY_RESTART_MINUTES_SETTING];
  const minutes = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    return ACTIVITY_RESTART_AFTER_MS;
  }
  return Math.min(minutes * 60 * 1000, ACTIVITY_RESTART_AFTER_MS);
}

export const RESTART_ALERT_BODY = 'Still on the lock screen';

export function activityRestartAlert(cook: Pick<StoredCookDocument, 'name'>): {
  title: string;
  body: string;
} {
  return { title: `Still cooking: ${cook.name}`, body: RESTART_ALERT_BODY };
}

/** When the cook's current activity started: its last restart, else the cook's start. */
export function activityStartedAt(cook: Pick<StoredCookDocument, 'activityStartedAt' | 'startTime'>): number {
  return Date.parse(cook.activityStartedAt ?? cook.startTime);
}

/** The latest `activityStartedAt` a cook can have and be due now. */
export function restartCutoff(now: Date, afterMs: number): string {
  return new Date(now.getTime() - afterMs).toISOString();
}

/**
 * Due when the activity is `afterMs` old, or at once when its cook holds a
 * channel no activity subscribed to (`activityResubscribe`: the cook had no
 * channel when it started, or Apple dropped it and an update made another),
 * since an activity takes its channel only when it starts.
 */
export function restartDue(
  cook: Pick<StoredCookDocument, 'status' | 'activityStartedAt' | 'startTime' | 'activityResubscribe'>,
  now: Date,
  afterMs: number
): boolean {
  if (cook.status !== 'active') {
    return false;
  }
  if (cook.activityResubscribe === true) {
    return true;
  }
  const started = activityStartedAt(cook);
  return Number.isFinite(started) && now.getTime() - started >= afterMs;
}

export interface ActivityRestartDeps {
  getChannels(): ActivityChannels;
  getApns(): Pick<ApnsClient, 'startActivity'>;
  now(): Date;
  /** #329: where a failed channel call is warned; absent, nothing is logged. */
  warn?(message: string): void;
  /** #510: where every channel call is logged at info; absent, nothing is. */
  log?(message: string): void;
  /**
   * Stores the restart's write on the cook, only while the cook still runs
   * on the channel the restart replaces. True when it landed. Absent: taken
   * as landed (the caller writes `outcome.write` itself).
   */
  record?(write: ActivityRestartWrite): Promise<boolean>;
}

/** What the restart wants written on the cook; undefined for nothing. */
export type ActivityRestartWrite = Pick<
  StoredCookDocument,
  | 'liveActivityChannelId'
  | 'activityStartedAt'
  | 'activityUpdatedAt'
  | 'activityState'
  | 'activityResubscribe'
>;

export interface ActivityRestartOutcome {
  /** Phones a fresh activity was sent to, and how many Apple accepted. */
  readonly started: number;
  readonly accepted: number;
  /** The old activities were sent their "Open MeatGeek to resume" end. */
  readonly endedOld: boolean;
  /** The restart's write landed on the cook (see `ActivityRestartDeps.record`). */
  readonly recorded: boolean;
  readonly write?: ActivityRestartWrite;
}

const NOTHING: ActivityRestartOutcome = { started: 0, accepted: 0, endedOld: false, recorded: false };

/** Restarts the cook's lock-screen activity on every phone. Never throws. */
export async function restartCookActivity(
  cook: StoredCookDocument,
  phones: readonly StoredPushToken[],
  unit: TemperatureUnit,
  deps: ActivityRestartDeps
): Promise<ActivityRestartOutcome> {
  let channels: ActivityChannels;
  let now: Date;
  let channelId: string | undefined;
  try {
    channels = watchChannels(deps.getChannels(), cook.id, deps.warn, deps.log);
    now = deps.now();
    channelId = (await channels.createChannel()).channelId;
  } catch {
    return NOTHING;
  }
  if (channelId === undefined) {
    return NOTHING;
  }
  const last = cook.activityState as CookActivityContentState | undefined;
  const base: CookActivityContentState = last ?? activityContentState(cook, undefined, unit, now);
  const { ended: _ended, endedAt: _endedAt, replaced: _replaced, ...running } = base;
  const state: CookActivityContentState = { ...running, updatedAt: now.toISOString() };

  const fresh = await startCookActivities(
    { ...cook, liveActivityChannelId: channelId },
    phones,
    unit,
    { getApns: deps.getApns, now: () => now },
    undefined,
    { alert: activityRestartAlert(cook), state }
  );

  const write: ActivityRestartWrite = {
    liveActivityChannelId: channelId,
    activityStartedAt: now.toISOString(),
    activityUpdatedAt: now.toISOString(),
    activityState: state as unknown as Record<string, unknown>,
    activityResubscribe: undefined,
  };
  let recorded: boolean;
  try {
    recorded = deps.record === undefined ? true : await deps.record(write);
  } catch {
    recorded = false;
  }
  const seconds = Math.floor(now.getTime() / 1000);
  if (!recorded) {
    // No one will update the new channel: its fresh activities leave the
    // lock screen at once.
    await endChannel(channels, channelId, {
      timestamp: seconds,
      event: 'end',
      'content-state': { ...state, ended: true, endedAt: now.toISOString() },
      'dismissal-date': seconds,
    });
    return { started: fresh.attempted, accepted: fresh.accepted, endedOld: false, recorded, write };
  }

  let endedOld = false;
  const oldChannel = cook.liveActivityChannelId;
  if (oldChannel !== undefined) {
    endedOld = await endChannel(channels, oldChannel, {
      timestamp: seconds,
      event: 'end',
      'content-state': { ...state, replaced: true },
    });
  }

  return { started: fresh.attempted, accepted: fresh.accepted, endedOld, recorded, write };
}

/** Sends `aps` to the channel's activities, then deletes it. True when Apple took the end. Never throws. */
async function endChannel(
  channels: ActivityChannels,
  channelId: string,
  aps: Record<string, unknown>
): Promise<boolean> {
  let accepted = false;
  try {
    const result = await channels.broadcast({ channelId, payload: { aps }, priority: 10 });
    accepted = result.accepted;
  } catch {
    // The activity goes stale, then iOS ends it at 8 hours.
  }
  try {
    await channels.deleteChannel(channelId);
  } catch {
    // Left to Apple.
  }
  return accepted;
}
