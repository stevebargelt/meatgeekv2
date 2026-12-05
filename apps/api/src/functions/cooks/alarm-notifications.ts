import type { InvocationContext, Timer } from '@azure/functions';

import type { CooksRepository } from '../../shared/cosmos/cooks-repository';
import { getCooksRepository } from './get-cooks-repository';
import { alarmsDue } from './active-cook/active-cook';
import { applyToActiveCook } from './active-cook/active-cook-write';
import { notifyOwner, type NotifyOutcome, type NotifyRequest } from './notifications/notifications';

/**
 * #296 — the timer that sends Alarm Notifications. Every 30 seconds it reads
 * the running cooks with an open, unacknowledged Alarm and hands each Alarm
 * whose Notification is due (./active-cook/active-cook.ts `alarmsDue`: when
 * raised, then every 2 minutes) to the Notifications module
 * (./notifications/, #705), which sends it to every phone of the cook's
 * Owner. A timer, not the Readings, so the repeat goes out with no Reading
 * arriving. The first Notification goes out at most 30 seconds after the
 * Reading that raised the Alarm.
 *
 * Each cook is read again before anything is sent, so an Alarm acknowledged
 * or cleared, or a cook stopped, since the list was read is not sent. The
 * Notifications every phone answered are recorded (`notificationsSent`) with
 * a write that applies to the cook as it is then and only while it is still
 * running. One left unanswered, or unsent because the APNs settings are
 * missing, stays due for the next tick.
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
  /** Sends the due Notifications (#705, ./notifications/). Never throws. */
  notifyOwner(request: NotifyRequest): Promise<NotifyOutcome>;
  now(): Date;
}

const defaultAlarmNotificationsDeps: AlarmNotificationsDeps = {
  getRepository: getCooksRepository,
  notifyOwner: request => notifyOwner(request),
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
  /** Pushes Apple refused for a reason other than a dead token: final. */
  refused: number;
  deadTokens: number;
  /** Due Notifications not sent because the APNs settings are missing. */
  unconfigured: number;
}

export async function sendDueAlarmNotifications(
  deps: AlarmNotificationsDeps = defaultAlarmNotificationsDeps
): Promise<AlarmNotificationSweep> {
  const sweep: AlarmNotificationSweep = {
    cooks: 0,
    notified: 0,
    accepted: 0,
    unanswered: 0,
    refused: 0,
    deadTokens: 0,
    unconfigured: 0,
  };
  const repository = deps.getRepository();
  const listed = await repository.listCooksWithUnacknowledgedAlarms();
  sweep.cooks = listed.length;
  for (const { id, userId, deviceId } of listed) {
    try {
      const cook = await repository.getStoredCook(userId, id);
      if (!cook) continue;
      const due = alarmsDue(cook, deps.now());
      if (due.length === 0) continue;
      const outcome = await deps.notifyOwner({
        userId,
        deviceId,
        cook: { id: cook.id, name: cook.name },
        due,
      });
      sweep.accepted += outcome.accepted;
      sweep.unanswered += outcome.unanswered;
      sweep.refused += outcome.refused;
      sweep.deadTokens += outcome.deadTokens;
      sweep.unconfigured += outcome.unconfigured;
      if (outcome.sent.length === 0) continue;
      // Bookkeeping: the Owner sees no change, so it never announces (#760).
      const result = await applyToActiveCook(
        { userId, cookId: id, correlationId: id },
        { kind: 'notificationsSent', sent: outcome.sent, at: deps.now() },
        { repository }
      );
      if (result.outcome === 'updated') sweep.notified += outcome.sent.length;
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
          ` accepted=${sweep.accepted} unanswered=${sweep.unanswered} refused=${sweep.refused}` +
          ` deadTokens=${sweep.deadTokens} unconfigured=${sweep.unconfigured}`
      );
    }
  } catch {
    context.warn('alarm-notifications: the cooks could not be listed; retried in 30 seconds');
  }
}
