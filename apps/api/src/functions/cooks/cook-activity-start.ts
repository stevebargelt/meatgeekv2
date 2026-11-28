import type { Cook } from '@meatgeekv2/api-interfaces';

import type { ApnsClient, PushResult } from '../../shared/apns/apns-client';
import type { StoredPushToken } from '../../shared/cosmos/push-tokens-repository';
import {
  ACTIVITY_STALE_AFTER_MS,
  activityContentState,
  type CookActivityContentState,
} from './cook-activity';
import type { TemperatureUnit } from './target-alerts';

/**
 * #251 — a cook started anywhere (the web, another phone) appears on the
 * lock screen of every phone its owner is signed in on, without the app
 * being opened (spec #237, "The lock-screen activity").
 *
 * When a cook is created, the server sends a push-to-start to each of the
 * owner's phones that registered an ActivityKit push-to-start token
 * (`activityStartToken`, POST /users/me/push-tokens). The started activity
 * subscribes to the cook's broadcast channel (`input-push-channel`), so the
 * updates of ./cook-activity.ts reach it. The phone that started the cook in
 * the app (named by the request's `X-Push-Token-Id`) started its activity
 * itself and is skipped, so it never gets a second one.
 *
 * ALERT. Every start carries `alert.title` AND `alert.body`: iOS drops a
 * push-to-start whose alert has no body ("Received start without an alert
 * configuration" in liveactivitiesd) while APNs still answers 200, so the
 * server would never see the failure (#249's trials). There is no `sound`:
 * the banner makes no sound.
 *
 * Nothing here throws to its caller, and nothing here logs a token.
 */

/** The attributes' Swift type name (`CookActivityAttributes` in MeatGeekKit). */
export const ACTIVITY_ATTRIBUTES_TYPE = 'CookActivityAttributes';

/** The start banner's body. iOS needs one; see the file comment. */
export const ACTIVITY_START_ALERT_BODY = 'On the lock screen';

export function activityStartAlert(cook: Pick<Cook, 'name'>): { title: string; body: string } {
  return { title: `Cook started: ${cook.name}`, body: ACTIVITY_START_ALERT_BODY };
}

/** The APNs payload of a push-to-start for the cook. */
export function activityStartPayload(
  cook: Cook,
  unit: TemperatureUnit,
  now: Date,
  /** #252: a restart's banner and last temperatures, instead of a new cook's. */
  restart?: { alert: { title: string; body: string }; state?: CookActivityContentState }
): Record<string, unknown> {
  const state: CookActivityContentState = restart?.state
    ? { ...restart.state, updatedAt: now.toISOString() }
    : activityContentState(cook, undefined, unit, now);
  const seconds = Math.floor(now.getTime() / 1000);
  const aps: Record<string, unknown> = {
    timestamp: seconds,
    event: 'start',
    'content-state': state,
    'attributes-type': ACTIVITY_ATTRIBUTES_TYPE,
    attributes: { cookId: cook.id, cookName: cook.name, startTime: cook.startTime },
    'stale-date': seconds + Math.floor(ACTIVITY_STALE_AFTER_MS / 1000),
    alert: restart?.alert ?? activityStartAlert(cook),
  };
  if (cook.liveActivityChannelId !== undefined) {
    aps['input-push-channel'] = cook.liveActivityChannelId;
  }
  return { aps };
}

export interface ActivityStartDeps {
  getApns(): Pick<ApnsClient, 'startActivity'>;
  now(): Date;
}

export interface ActivityStartOutcome {
  /** Phones (distinct start tokens) a start was sent to. */
  readonly attempted: number;
  /** Phones Apple accepted it for. */
  readonly accepted: number;
}

/**
 * Starts the cook's activity on each phone with a push-to-start token,
 * except `exceptTokenId` (the phone that started the cook). Never throws.
 */
export async function startCookActivities(
  cook: Cook,
  phones: readonly StoredPushToken[],
  unit: TemperatureUnit,
  deps: ActivityStartDeps,
  exceptTokenId?: string,
  restart?: Parameters<typeof activityStartPayload>[3]
): Promise<ActivityStartOutcome> {
  // One push per phone: two entries can hold the same start token (a device
  // token that rotated before the old entry was deleted), and the calling
  // phone is skipped by its start token, so no entry of it gets one.
  const origin = phones.find(phone => phone.id === exceptTokenId)?.activityStartToken;
  const targets = [
    ...new Set(
      phones
        .map(phone => phone.activityStartToken)
        .filter((token): token is string => token !== undefined && token !== origin)
    ),
  ];
  if (targets.length === 0) {
    return { attempted: 0, accepted: 0 };
  }
  let apns: Pick<ApnsClient, 'startActivity'>;
  let payload: Record<string, unknown>;
  try {
    apns = deps.getApns();
    payload = activityStartPayload(cook, unit, deps.now(), restart);
  } catch {
    return { attempted: 0, accepted: 0 };
  }
  const results = await Promise.all(
    targets.map(async (startToken): Promise<PushResult | undefined> => {
      try {
        return await apns.startActivity(startToken, payload);
      } catch {
        return undefined;
      }
    })
  );
  return {
    attempted: targets.length,
    accepted: results.filter(result => result?.accepted === true).length,
  };
}
