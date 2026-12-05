import { metrics, ValueType, type Meter } from '@opentelemetry/api';

import type { ApnsClient, PushResult } from '../../../shared/apns/apns-client';
import { getSharedApnsClient } from '../../../shared/apns/shared-client';
import { getDevicesRepository } from '../../../shared/cosmos/devices-repository';
import {
  getPushTokensRepository,
  type PushTokensRepository,
  type StoredPushToken,
} from '../../../shared/cosmos/push-tokens-repository';
import { API_METRICS } from '../../../shared/telemetry/metrics';
import type { DueNotification } from '../active-cook/active-cook';
import type { TemperatureUnit } from '../temperature-unit';
import { LATE_READING_MS, payloadOf } from './wording';

/**
 * #705 — the Notifications module: the one place that gets a due Notification
 * (Smoker Ready, a Milestone or an Alarm; GLOSSARY.md) to the Owner's phones.
 * The Active Cook module decides what is due and records what was sent; the
 * callers (the Readings handler, ../record-targets-reached.ts, and the Alarm
 * timer, ../alarm-notifications.ts) ask it, call {@link notifyOwner}, record
 * `sent` and decide what an unanswered push means for their own retry.
 *
 * It reads the Owner's push tokens and the Device's temperature unit, words
 * each Notification (./wording.ts), pushes it to every phone, sorts Apple's
 * answer, deletes dead tokens and measures the accept lag.
 *
 * ANSWERS. A Notification is `sent` only when every phone gave a final
 * answer: accepted, a dead token (410, or 400 BadDeviceToken), which is
 * deleted once per call and gets nothing more, or refused for another reason
 * (`refused`: sending it again would be refused again and repeat it on the
 * phones that accepted). A 5xx, a 429 or a transport error is `unanswered`,
 * so the Notification stays due and is sent again: a rare duplicate on a
 * phone that did accept, never a missed one. An Owner with no phones has
 * every Notification `sent`, so a phone registered later gets no old one.
 *
 * FALLBACKS. When the temperature unit cannot be read, the Notification is
 * worded in °F and sent: on time in the wrong unit beats late. When the
 * push tokens cannot be read, every Notification is `unanswered`. When the
 * APNs settings are missing, every one is `unconfigured` and none is sent:
 * they stay due, and a retry cannot fix the settings.
 *
 * METRIC. `meatgeek.alert.accept_lag_ms`, Smoker Ready and Milestones only:
 * from the reach (`reachedAt`, the device's clock) to Apple accepting the
 * push. A late reach is recorded with `late: true`. An Alarm's repeat says
 * nothing about delivery, so it is not measured.
 *
 * It never throws and never logs; a token leaves it only to the APNs client
 * and the token store.
 */

export interface NotifyRequest {
  readonly userId: string;
  readonly deviceId: string;
  readonly cook: { readonly id: string; readonly name: string };
  readonly due: readonly DueNotification[];
}

export interface NotifyOutcome {
  /** The due Notifications every phone answered: the caller records them as sent. */
  readonly sent: DueNotification[];
  readonly accepted: number;
  /** Pushes with no final answer (or every Notification when the tokens could not be read). */
  readonly unanswered: number;
  /** Pushes Apple refused for a reason other than a dead token: final. */
  readonly refused: number;
  readonly deadTokens: number;
  /** Due Notifications not sent because the APNs settings are missing. */
  readonly unconfigured: number;
}

export interface NotificationDeps {
  getPushTokens(): Pick<PushTokensRepository, 'listTokens' | 'remove'>;
  /** Throws when the APNs settings are missing. */
  getApns(): Pick<ApnsClient, 'send'>;
  temperatureUnitOf(userId: string, deviceId: string): Promise<TemperatureUnit>;
  /** When each Notification is sent: the late wording and the accept lag. */
  now(): Date;
  readonly meter: Pick<Meter, 'createHistogram'>;
}

const defaultNotificationDeps: NotificationDeps = {
  getPushTokens: getPushTokensRepository,
  getApns: getSharedApnsClient,
  temperatureUnitOf: async (userId, deviceId) => {
    const ownership = await getDevicesRepository().getDeviceOwnership(userId, deviceId);
    if (ownership.status !== 'owned') throw new Error('device not owned');
    return ownership.device.configuration?.temperatureUnit ?? 'fahrenheit';
  },
  now: () => new Date(),
  // Read at call time: see broadcast-temperature.ts.
  get meter() {
    return metrics.getMeter('meatgeek-api');
  },
};

const NOTHING: NotifyOutcome = {
  sent: [],
  accepted: 0,
  unanswered: 0,
  refused: 0,
  deadTokens: 0,
  unconfigured: 0,
};

/** Sends each due Notification of the Cook to every phone of its Owner. Never throws. */
export async function notifyOwner(
  request: NotifyRequest,
  deps: NotificationDeps = defaultNotificationDeps
): Promise<NotifyOutcome> {
  const { due } = request;
  if (due.length === 0) return NOTHING;
  let store: Pick<PushTokensRepository, 'listTokens' | 'remove'>;
  let tokens: readonly StoredPushToken[];
  try {
    store = deps.getPushTokens();
    tokens = (await store.listTokens(request.userId)).tokens;
  } catch {
    return { ...NOTHING, unanswered: due.length };
  }
  if (tokens.length === 0) return { ...NOTHING, sent: [...due] };
  let apns: Pick<ApnsClient, 'send'>;
  try {
    apns = deps.getApns();
  } catch {
    return { ...NOTHING, unconfigured: due.length };
  }
  let unit: TemperatureUnit = 'fahrenheit';
  try {
    unit = await deps.temperatureUnitOf(request.userId, request.deviceId);
  } catch {
    // Worded in °F: on time in the wrong unit beats late.
  }

  let accepted = 0;
  let unanswered = 0;
  let refused = 0;
  const dead = new Set<string>();
  const sent: DueNotification[] = [];
  const histogram = acceptLagHistogram(deps.meter);
  for (const notification of due) {
    const payload = payloadOf(notification, request.cook, unit, deps.now());
    let final = true;
    for (const token of tokens) {
      if (dead.has(token.id)) continue;
      let result: PushResult;
      try {
        result = await apns.send({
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
        if ('reachedAt' in notification) {
          recordAcceptLag(histogram, notification.reachedAt, deps.now());
        }
      } else if (isDeadToken(result)) {
        dead.add(token.id);
      } else if (result.status >= 500 || result.status === 429) {
        unanswered += 1;
        final = false;
      } else {
        refused += 1;
      }
    }
    if (final) sent.push(notification);
  }

  for (const tokenId of dead) {
    try {
      await store.remove(request.userId, tokenId);
    } catch {
      // Left for the next Notification to delete.
    }
  }
  return { sent, accepted, unanswered, refused, deadTokens: dead.size, unconfigured: 0 };
}

/** A token Apple will never deliver to again. */
function isDeadToken(result: PushResult): boolean {
  return result.status === 410 || (result.status === 400 && result.reason === 'BadDeviceToken');
}

interface Histogram {
  record(value: number, attributes?: Record<string, boolean>): void;
}

function acceptLagHistogram(meter: Pick<Meter, 'createHistogram'>): Histogram | undefined {
  try {
    return meter.createHistogram(API_METRICS.alertAcceptLag.name, {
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
    if (Number.isNaN(lag)) return;
    histogram?.record(Math.max(0, lag), lag > LATE_READING_MS ? { late: true } : {});
  } catch {
    // Measurement only.
  }
}
