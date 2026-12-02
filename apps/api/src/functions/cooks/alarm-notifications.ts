import type { InvocationContext, Timer } from '@azure/functions';

import type { ApnsClient, PushResult } from '../../shared/apns/apns-client';
import { getSharedApnsClient } from '../../shared/apns/shared-client';
import { type CooksRepository, getCooksRepository } from '../../shared/cosmos/cooks-repository';
import { getDevicesRepository } from '../../shared/cosmos/devices-repository';
import {
  getPushTokensRepository,
  type PushTokensRepository,
  type StoredPushToken,
} from '../../shared/cosmos/push-tokens-repository';
import {
  alarmPayload,
  alarmText,
  foodProbeLostText,
  recordAlarmNotified,
  type Alarm,
} from './alarm-rule';
import { alarmsDueToRepeat } from './active-cook/active-cook';
import { alarmFields, alarmStateOf } from './cook-alarms';
import { milestoneStateOf } from './cook-milestones';
import { isDeadToken, type TemperatureUnit } from './target-alerts';

/**
 * #296 — the timer that sends Alarm Notifications. Every 30 seconds it reads
 * the running cooks with an open, unacknowledged Alarm and sends each Alarm
 * whose Notification is due (./active-cook/active-cook.ts `alarmsDueToRepeat`: when
 * raised, then every 2 minutes) to every phone of the cook's Owner. A timer,
 * not the Readings, so the repeat goes out with no Reading arriving. The
 * first Notification goes out at most 30 seconds after the Reading that
 * raised the Alarm.
 *
 * Each cook is read again before anything is sent, so an Alarm acknowledged
 * or cleared, or a cook stopped, since the list was read is not sent. The
 * Notification is recorded with a write that applies to the cook as it is
 * then and only while it is still running.
 *
 * RECORDED ONLY ON AN ANSWER, as a Milestone's alert (./target-alerts.ts):
 * the Notification is recorded as sent when every phone answered (accepted,
 * a dead token, which is deleted, or refused). A push with no answer (a
 * network failure, a 5xx, a 429) leaves it due, so it goes out again on the
 * next tick. An Owner with no phones has it recorded too.
 *
 * ORDER. Send, then record. When the record's write fails after the pushes
 * went out, the Notification is still due and goes out again on the next
 * tick: a duplicate on the phone, never a missed repeat.
 *
 * One cook's failure never stops the others. Logs counts only.
 */

/** Every 30 seconds: the first Notification and each repeat are at most this late. */
export const ALARM_NOTIFICATIONS_SCHEDULE = '*/30 * * * * *';

export interface AlarmNotificationsDeps {
  getRepository(): Pick<
    CooksRepository,
    'listCooksWithUnacknowledgedAlarms' | 'getStoredCook' | 'updateActiveCook'
  >;
  getPushTokens(): Pick<PushTokensRepository, 'listTokens' | 'remove'>;
  /** Throws when the APNs settings are missing. */
  getApns(): Pick<ApnsClient, 'send'>;
  temperatureUnitOf(userId: string, deviceId: string): Promise<TemperatureUnit>;
  now(): Date;
}

export const defaultAlarmNotificationsDeps: AlarmNotificationsDeps = {
  getRepository: getCooksRepository,
  getPushTokens: getPushTokensRepository,
  getApns: getSharedApnsClient,
  temperatureUnitOf: async (userId, deviceId) => {
    const ownership = await getDevicesRepository().getDeviceOwnership(userId, deviceId);
    return ownership.status === 'owned'
      ? (ownership.device.configuration?.temperatureUnit ?? 'fahrenheit')
      : 'fahrenheit';
  },
  now: () => new Date(),
};

export interface AlarmNotificationSweep {
  /** Running cooks listed with an unacknowledged Alarm. */
  cooks: number;
  /** Alarm Notifications recorded as sent. */
  notified: number;
  accepted: number;
  /** Pushes with no answer: sent again on the next tick. */
  unanswered: number;
  deadTokens: number;
}

interface AlarmSend {
  final: boolean;
  accepted: number;
  unanswered: number;
}

async function sendToPhones(
  payload: unknown,
  tokens: readonly StoredPushToken[],
  dead: Set<string>,
  send: (push: Parameters<ApnsClient['send']>[0]) => Promise<PushResult>
): Promise<AlarmSend> {
  const out: AlarmSend = { final: true, accepted: 0, unanswered: 0 };
  for (const token of tokens) {
    if (dead.has(token.id)) continue;
    let result: PushResult;
    try {
      result = await send({ deviceToken: token.token, pushType: 'alert', priority: 10, payload });
    } catch {
      out.unanswered += 1;
      out.final = false;
      continue;
    }
    if (result.accepted) {
      out.accepted += 1;
    } else if (isDeadToken(result)) {
      dead.add(token.id);
    } else if (result.status >= 500 || result.status === 429) {
      out.unanswered += 1;
      out.final = false;
    }
    // Refused for another reason: final, as a Milestone's alert.
  }
  return out;
}

export async function sendDueAlarmNotifications(
  deps: AlarmNotificationsDeps = defaultAlarmNotificationsDeps
): Promise<AlarmNotificationSweep> {
  const sweep: AlarmNotificationSweep = {
    cooks: 0,
    notified: 0,
    accepted: 0,
    unanswered: 0,
    deadTokens: 0,
  };
  const repository = deps.getRepository();
  const listed = await repository.listCooksWithUnacknowledgedAlarms();
  sweep.cooks = listed.length;
  for (const { id, userId, deviceId } of listed) {
    try {
      const cook = await repository.getStoredCook(userId, id);
      if (!cook) continue;
      const due = alarmsDueToRepeat(cook, deps.now());
      if (due.length === 0) continue;
      const store = deps.getPushTokens();
      const { tokens } = await store.listTokens(userId);
      const sentAlarms: Alarm[] = [];
      const dead = new Set<string>();
      if (tokens.length === 0) {
        sentAlarms.push(...due);
      } else {
        const apns = deps.getApns();
        const unit = await deps
          .temperatureUnitOf(userId, deviceId)
          .catch((): TemperatureUnit => 'fahrenheit');
        const target = typeof cook.targetTemps?.grill === 'number' ? cook.targetTemps.grill : undefined;
        for (const alarm of due) {
          const temperature = alarm.temperature;
          const title =
            alarm.kind === 'foodProbeLost'
              ? foodProbeLostText({ alarm, cookName: cook.name, cuts: milestoneStateOf(cook).cuts })
              : target === undefined || temperature === undefined
                ? `${cook.name}: Smoker out of Range`
                : alarmText({
                    alarm: { ...alarm, temperature },
                    cookName: cook.name,
                    target,
                    unit,
                  });
          const outcome = await sendToPhones(
            alarmPayload(cook.id, alarm, title),
            tokens,
            dead,
            push => apns.send(push)
          );
          sweep.accepted += outcome.accepted;
          sweep.unanswered += outcome.unanswered;
          if (outcome.final) sentAlarms.push(alarm);
        }
      }
      for (const tokenId of dead) {
        try {
          await store.remove(userId, tokenId);
        } catch {
          // Left for the next Notification to delete.
        }
      }
      sweep.deadTokens += dead.size;
      if (sentAlarms.length === 0) continue;
      const sentAt = deps.now();
      const result = await repository.updateActiveCook(userId, id, current => {
        const before = alarmStateOf(current);
        let state = before;
        for (const alarm of sentAlarms) state = recordAlarmNotified(state, alarm.id, sentAt);
        return state === before ? undefined : alarmFields(state);
      });
      if (result.outcome === 'updated') sweep.notified += sentAlarms.length;
    } catch {
      // This cook's Notifications stay due for the next tick.
    }
  }
  return sweep;
}

export async function alarmNotificationsHandler(
  _timer: Timer,
  context: InvocationContext,
  deps: AlarmNotificationsDeps = defaultAlarmNotificationsDeps
): Promise<void> {
  try {
    const sweep = await sendDueAlarmNotifications(deps);
    if (sweep.cooks > 0) {
      context.log(
        `alarm-notifications: cooks=${sweep.cooks} notified=${sweep.notified}` +
          ` accepted=${sweep.accepted} unanswered=${sweep.unanswered} deadTokens=${sweep.deadTokens}`
      );
    }
  } catch {
    context.warn('alarm-notifications: the cooks could not be listed; retried in 30 seconds');
  }
}
