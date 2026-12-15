import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';

import {
  defaultOwnerCookCommandDeps,
  runOwnerCookCommand,
  type OwnerCookCommand,
  type OwnerCookCommandDeps,
} from './owner-cook-command';

/**
 * #296 — POST /cooks/{cookId}/alarms/{alarmId}/acknowledge: the Owner
 * acknowledges an Alarm of their RUNNING cook, from the notification's
 * Acknowledge action or the app.
 *
 * The Alarm gets `acknowledgedAt` at the server's clock (the Active Cook
 * module's Alarm acknowledged, ./active-cook/active-cook.ts), which stops its
 * Notification repeating; it stays open until it clears. Like every write of
 * the module, it also drops #237's smoker reach. An Alarm already acknowledged
 * or cleared changes nothing and answers 200, so a retried notification action
 * is safe; one the cook does not have is 404.
 *
 * Order of checks and the conditional write are those of every Owner command
 * on an Active Cook (./owner-cook-command.ts, #950).
 */

export type AcknowledgeAlarmDeps = OwnerCookCommandDeps;

// Built per request, not once at load: a module-level literal is a static
// mutant Stryker's Jest runner cannot kill (#950).
const acknowledgeAlarm = (): OwnerCookCommand<string> => ({
  operation: 'acknowledgeAlarm',
  validate: request => {
    const alarmId = request.params['alarmId'];
    return alarmId && alarmId.trim().length > 0
      ? { ok: true, value: alarmId }
      : { ok: false, message: 'Missing required path parameter: alarmId' };
  },
  event: (alarmId, at) => ({ kind: 'alarmAcknowledged', alarmId, at }),
  notActiveMessage: 'An Alarm can be acknowledged only on a running cook',
  unknownTarget: { status: 404, message: 'Alarm not found' },
  failedMessage: 'Failed to acknowledge the Alarm',
});

export function acknowledgeAlarmHandler(
  request: HttpRequest,
  context: InvocationContext,
  deps: AcknowledgeAlarmDeps = defaultOwnerCookCommandDeps
): Promise<HttpResponseInit> {
  return runOwnerCookCommand(acknowledgeAlarm(), request, context, deps);
}
