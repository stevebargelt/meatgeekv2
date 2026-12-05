import type { InvocationContext, Timer } from '@azure/functions';

import type { CooksRepository } from '../../shared/cosmos/cooks-repository';
import { getDevicesRepository } from '../../shared/cosmos/devices-repository';
import { getTemperaturesRepository } from '../../shared/cosmos/temperatures-repository';
import { liveWindowMs } from '../devices/device-state';
import { applyToActiveCook } from './active-cook/active-cook-write';
import { signalROutput, type SignalROutputMessage } from '../signalr/envelope';
import { getCooksRepository } from './get-cooks-repository';

/**
 * #297 — the timer that raises the Device Silent Alarm (GLOSSARY.md). Every
 * 30 seconds it lists the running cooks and gives each one the Active Cook
 * module's `deviceSilenceChecked` event at the server's clock
 * (./active-cook/device-silent-rule.ts): a Cook whose Device has not been
 * Live for 2 minutes gets the Alarm. A timer, because a silent Device sends
 * nothing to react to. The Alarm is raised at most 30 seconds late.
 *
 * The Live window is the Device's own reading interval
 * (`configuration.pollingInterval`, ../devices/device-state.ts `liveWindowMs`),
 * the same one `GET /devices` uses; the default when the Device has none set.
 * When it cannot be read the cook is not checked on this tick (`failed`): the
 * default 90 s window would raise a false Alarm on a Device set to send less
 * often than every 70 s.
 *
 * It also reads the Device's newest Reading (one single-partition query): a
 * cook running when #297 deployed has no arrival stored until its next batch,
 * and counts from that Reading's own time instead of its start, so the deploy
 * raises no Alarm on a Device that is sending. When that read fails the cook
 * is not checked on this tick (`failed`), rather than checked blind.
 *
 * Raising is all it does. The Readings handler (./record-targets-reached.ts)
 * clears the Alarm when a Reading arrives, and the Alarm Notifications timer
 * (./alarm-notifications.ts) sends and repeats its Notification, as for any
 * Alarm. The write applies to the cook as it is then and only while it is
 * running; an Alarm already open writes nothing. #760: a raised Alarm sends
 * the Owner `cook_changed`, so an open Cook page shows it without a reload.
 * The order is write, then push, once per tick. When the push fails after the
 * write, the Alarm stays stored and the next tick finds it open, writes
 * nothing and sends nothing: an open page shows it at its next read of the
 * Cook (a reload, or another change's `cook_changed`).
 *
 * One cook's failure never stops the others. Logs counts only.
 */

/** Every 30 seconds: the Alarm is raised at most this late. */
export const DEVICE_SILENT_ALARMS_SCHEDULE = '15,45 * * * * *';

export interface DeviceSilentAlarmsDeps {
  getRepository(): Pick<CooksRepository, 'listActiveCooks' | 'updateActiveCook'>;
  /** The Device's reading interval in seconds, `undefined` when it has none set. */
  readingIntervalOf(userId: string, deviceId: string): Promise<number | undefined>;
  /** The Device's newest Reading's own timestamp, `undefined` when it has none. */
  latestReadingAt(deviceId: string): Promise<string | undefined>;
  now(): Date;
}

const defaultDeviceSilentAlarmsDeps: DeviceSilentAlarmsDeps = {
  getRepository: getCooksRepository,
  readingIntervalOf: async (userId, deviceId) => {
    const ownership = await getDevicesRepository().getDeviceOwnership(userId, deviceId);
    return ownership.status === 'owned'
      ? ownership.device.configuration?.pollingInterval
      : undefined;
  },
  latestReadingAt: async deviceId => {
    const latest = await getTemperaturesRepository().getLatestReading(deviceId);
    return latest.status === 'found' ? latest.reading.timestamp : undefined;
  },
  now: () => new Date(),
};

export interface DeviceSilentSweep {
  /** Running cooks listed. */
  cooks: number;
  /** Device Silent Alarms raised. */
  raised: number;
  /** Cooks that could not be checked: checked again on the next tick. */
  failed: number;
  /** #760: `cook_changed` for each Cook whose Owner sees the raise. */
  messages: SignalROutputMessage[];
}

/** `correlationId`: the timer's invocation id, which `cook_changed` carries. */
export async function raiseDeviceSilentAlarms(
  correlationId: string,
  deps: DeviceSilentAlarmsDeps = defaultDeviceSilentAlarmsDeps
): Promise<DeviceSilentSweep> {
  const repository = deps.getRepository();
  const listed = await repository.listActiveCooks();
  const sweep: DeviceSilentSweep = { cooks: listed.length, raised: 0, failed: 0, messages: [] };
  for (const { id, userId, deviceId } of listed) {
    try {
      const interval = await deps.readingIntervalOf(userId, deviceId);
      const latestReadingAt = await deps.latestReadingAt(deviceId);
      const result = await applyToActiveCook(
        { userId, cookId: id, correlationId },
        {
          kind: 'deviceSilenceChecked',
          at: deps.now(),
          liveWindowMs: liveWindowMs(interval),
          latestReadingAt,
        },
        { repository }
      );
      if (result.outcome === 'updated') {
        sweep.raised += 1;
        sweep.messages.push(...result.messages);
      }
    } catch {
      sweep.failed += 1;
    }
  }
  return sweep;
}

export async function deviceSilentAlarmsHandler(
  _timer: Timer,
  context: InvocationContext,
  deps: DeviceSilentAlarmsDeps = defaultDeviceSilentAlarmsDeps
): Promise<void> {
  try {
    const sweep = await raiseDeviceSilentAlarms(context.invocationId, deps);
    context.extraOutputs.set(signalROutput, sweep.messages);
    if (sweep.raised > 0 || sweep.failed > 0) {
      context.log(
        `device-silent-alarms: cooks=${sweep.cooks} raised=${sweep.raised} failed=${sweep.failed}`
      );
    }
  } catch {
    context.warn('device-silent-alarms: the cooks could not be listed; retried in 30 seconds');
  }
}
