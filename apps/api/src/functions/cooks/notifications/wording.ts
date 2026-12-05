import type { DueNotification } from '../active-cook/active-cook';
import { toDisplayUnit, unitSymbol, type TemperatureUnit } from '../temperature-unit';

/**
 * #705 — what each kind of Notification says, and its APNs payload. The only
 * place a Notification is worded. The payload bytes are what the iPhone app
 * reads: the categories, `cookId`, `milestoneId`, `alarmId`, `thread-id` and
 * `interruption-level` never change here without the app.
 *
 * TEXT. A Milestone: title "Brisket reached 165 °F" (the Cut), in the device's
 * unit, converted from °F as the app's live panel converts it; body the
 * cook's name and its action label: "Sunday brisket: Wrap". Smoker Ready:
 * title "Sunday brisket: Smoker ready at 228 °F" (the Smoker Probe on the
 * Reading that made it ready), no body. When either is sent more than
 * {@link LATE_READING_MS} after the reach (a late reading, buffered while the
 * device was offline), the title ends with how long ago: "… 40 minutes ago".
 * A duration, never a clock time: the server has no trustworthy time zone.
 * An Alarm: a title only, "<Cook>: <Alarm kind> …", never called an alert.
 *
 * PAYLOAD. `interruption-level: time-sensitive`; `thread-id` is the cook id,
 * so one cook's Notifications group together; `cookId` at the top level for
 * the app to open that cook. A Milestone's adds `category` MILESTONE_REACHED
 * and its `milestoneId`, an Alarm's `category` ALARM_RAISED and its `alarmId`,
 * for the app's Acknowledge action (#357, #296). No token, no user id.
 */

/** A reading this much older than the time its Notification is sent is late. */
export const LATE_READING_MS = 2 * 60 * 1000;

/** The category of a Milestone's Notification: the app's Acknowledge action (#357). */
const MILESTONE_CATEGORY = 'MILESTONE_REACHED';

/** The category of an Alarm's Notification: the app's Acknowledge action (#296). */
const ALARM_CATEGORY = 'ALARM_RAISED';

export type ApnsPayload = { aps: Record<string, unknown>; [key: string]: unknown };

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** "40 minutes ago", "1 hour ago", "2 hours 5 minutes ago". Whole minutes, rounded down. */
function agoText(ms: number): string {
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

function shown(fahrenheit: number, unit: TemperatureUnit): string {
  return `${toDisplayUnit(fahrenheit, unit)} ${unitSymbol(unit)}`;
}

/** The title and body (`''` for none) of one Notification. */
function textOf(
  notification: DueNotification,
  cookName: string,
  unit: TemperatureUnit,
  now: Date
): { title: string; body: string } {
  switch (notification.kind) {
    case 'smokerReady':
    case 'milestone': {
      const age = now.getTime() - Date.parse(notification.reachedAt);
      const late = age > LATE_READING_MS ? ` ${agoText(age)}` : '';
      const temperature = shown(notification.temperature, unit);
      return notification.kind === 'smokerReady'
        ? { title: `${cookName}: Smoker ready at ${temperature}${late}`, body: '' }
        : {
            title: `${notification.cutName} reached ${temperature}${late}`,
            body: `${cookName}: ${notification.action}`,
          };
    }
    case 'smokerOutOfRange': {
      const { temperature, smokerTarget } = notification;
      return {
        title:
          temperature === undefined || smokerTarget === undefined
            ? `${cookName}: Smoker out of Range`
            : `${cookName}: Smoker out of Range at ${shown(temperature, unit)}` +
              ` (target ${shown(smokerTarget, unit)})`,
        body: '',
      };
    }
    case 'foodProbeLost': {
      const port = `Food Port ${notification.foodPort}`;
      return {
        title:
          notification.cutName === undefined
            ? `${cookName}: Food Probe Lost on ${port}`
            : `${cookName}: Food Probe Lost for ${notification.cutName} on ${port}`,
        body: '',
      };
    }
    case 'deviceSilent':
      // #297: not Live, not "no Reading": the last Reading came one Live window
      // (3 reading intervals) before those 2 minutes began.
      return { title: `${cookName}: Device Silent, not Live for 2 minutes`, body: '' };
  }
}

/** The APNs payload of one Notification, worded in `unit` as sent at `now`. */
export function payloadOf(
  notification: DueNotification,
  cook: { readonly id: string; readonly name: string },
  unit: TemperatureUnit,
  now: Date
): ApnsPayload {
  const text = textOf(notification, cook.name, unit, now);
  const aps: Record<string, unknown> = {
    alert: text.body === '' ? { title: text.title } : { title: text.title, body: text.body },
    sound: 'default',
    'interruption-level': 'time-sensitive',
    'thread-id': cook.id,
  };
  switch (notification.kind) {
    case 'smokerReady':
      return { aps, cookId: cook.id };
    case 'milestone':
      return {
        aps: { ...aps, category: MILESTONE_CATEGORY },
        cookId: cook.id,
        milestoneId: notification.milestoneId,
      };
    case 'smokerOutOfRange':
    case 'foodProbeLost':
    case 'deviceSilent':
      return {
        aps: { ...aps, category: ALARM_CATEGORY },
        cookId: cook.id,
        alarmId: notification.alarmId,
      };
  }
}
