import type { InvocationContext, RetryOptions } from '@azure/functions';
import type { TemperatureReading } from '@meatgeekv2/api-interfaces';
import { metrics, type Meter } from '@opentelemetry/api';

import type { ActivityChannels, ApnsClient } from '../../shared/apns/apns-client';
import { getSharedApnsClient } from '../../shared/apns/shared-client';
import {
  getCooksRepository,
  type CooksRepository,
  type StoredCookDocument,
} from '../../shared/cosmos/cooks-repository';
import { getDevicesRepository } from '../../shared/cosmos/devices-repository';
import {
  getPushTokensRepository,
  type PushTokensRepository,
} from '../../shared/cosmos/push-tokens-repository';
import { readingsOfBatch, resolveOwners } from '../signalr/broadcast-temperature';
import {
  dueAlerts,
  recordAlerted,
  sendAlerts,
  type AlertOutcome,
  type TemperatureUnit,
} from './target-alerts';
import { updateCookActivity, updateFailedMessage } from './cook-activity';
import { milestoneFields, milestoneStateOf } from './cook-milestones';
import { alarmFields, alarmsAfterReadings, alarmStateOf } from './cook-alarms';
import {
  hasSmokerTarget,
  smokerAfterReadings,
  smokerFields,
  smokerReachDropped,
  smokerStateOf,
} from './cook-smoker';
import { applyMilestoneReadings } from './milestone-rule';

/**
 * The rules on the reading stream: records on each running cook whether the
 * Smoker is ready for its Smoker Target (./smoker-rule.ts, on the state of
 * ./cook-smoker.ts; #368) and which of its Milestones have been reached
 * (./milestone-rule.ts, on the Cuts of ./cook-milestones.ts), and when.
 *
 * WHERE IT RUNS. Its own Event Hub trigger on the temperature-data event hub,
 * on its own consumer group (`TARGETS_CONSUMER_GROUP`, "api-targets"), beside
 * broadcastTemperature on "api-broadcast". The two are separate invocations
 * with separate checkpoints, so this function can never delay or drop a live
 * push: the push's output binding is flushed when broadcastTemperature
 * returns, and that handler never waits on this one. A failure here costs the
 * reached state of that batch, never a reading.
 *
 * WHICH COOK (#586). A Reading counts for the Cook that was Active on its
 * Device when it was taken: the Cook on the Reading's Device, still running
 * when the batch is handled, whose
 * `[startTime, endTime)` holds the Reading's timestamp (see
 * {@link readingsOfCook}). The Cook is the one the Device's lock names (one
 * point read in the device owner's partition); a stale lock names a Cook that
 * is no longer running, which `updateActiveCook` reads and leaves alone.
 * The `cookId` the Device stamps from its twin is a hint and is not used: it
 * is missing for a few seconds after a start and stale after a stop. It is
 * only counted, as `tagMismatch`, when a counted Reading carries another id.
 * A Reading that arrives after its Cook stopped changes nothing, and a Reading
 * taken before the running Cook started is not counted for it.
 *
 * ALERTS (#244). After the rules, Smoker Ready (the Smoker Ready
 * Notification, once per Smoker Target; #368) and each reached Milestone
 * whose reach has not been alerted is sent to every phone the cook's owner
 * registered (./target-alerts.ts), and recorded on the cook as alerted once
 * every phone's push has a final answer. Due alerts are worked out from the
 * stored cook, not from what this batch changed, so a reach whose alert did
 * not go out is sent again by the retry or by the cook's next batch. A cook
 * that is not running (stopped before a late reading arrived) sends nothing.
 *
 * LOCK SCREEN (#250). After the alerts, the cook's lock-screen activity is
 * sent its update through the cook's broadcast channel (./cook-activity.ts):
 * about once a minute at low priority, at once at high priority when a probe
 * has reached its target since the last update. It runs after the alerts, so
 * it never delays one, and a failure in it never throws: it costs that
 * update, which is due again with the next batch, never a retry of the batch.
 * Each channel call is logged with the cook id, and a failure before any call
 * (the device's unit, or the write after it) is one warning (#510).
 *
 * FAILURES. An owner read, a device lock read or a cook write that fails, or an alert Apple gave
 * no answer for (a network failure, a 5xx, a 429), makes the invocation
 * throw, after every other cook in the batch has been handled, so the host
 * retries the batch (the retry policy is on the registration in main.ts). The
 * rule ignores a reading it has already counted, so a retried batch does not
 * count a reading twice; an alert already recorded is not sent again. An
 * alert Apple refused for another reason is an answer: it is recorded and
 * not sent again. Missing APNs settings do not throw either, because a retry
 * cannot fix them and would hold up the rule for every cook on the partition:
 * nothing is sent or recorded, so the alert goes out (late-worded) with the
 * cook's next batch once the settings are in place. The one log line per
 * batch carries counts only: no ids and no push token.
 */

/**
 * The host's retry of a batch that threw: up to 8 more runs, 5 s apart at
 * first and at most a minute apart. While it retries, that event hub
 * partition waits on this consumer group only; the push on `api-broadcast`
 * carries on. When the retries run out the batch is checkpointed and lost to
 * the rule, and the next readings reach the target again.
 */
export const TARGETS_RETRY: RetryOptions = {
  strategy: 'exponentialBackoff',
  maxRetryCount: 8,
  minimumInterval: { seconds: 5 },
  maximumInterval: { minutes: 1 },
};

/** Injection seam: production reads owners from the devices container, cooks
 *  from the cooks container, phones from the users container and sends to
 *  Apple; tests pass fakes, a fake APNs transport and a fake clock. */
export interface RecordTargetsReachedDeps {
  ownerOf(deviceId: string): Promise<string | undefined>;
  getRepository(): CooksRepository;
  /** The owner's registered phones (#244). */
  getPushTokens(): Pick<PushTokensRepository, 'listTokens' | 'remove'>;
  /** The APNs client. Throws when its settings are missing. */
  getApns(): Pick<ApnsClient, 'send'>;
  /** The lock-screen activity's broadcast channels (#250). Throws when the
   *  APNs settings are missing. */
  getActivityChannels(): ActivityChannels;
  /** The unit the cook's device shows temperatures in. */
  temperatureUnitOf(userId: string, deviceId: string): Promise<TemperatureUnit>;
  /** When an alert is sent: the late-reading wording and the accept-lag metric. */
  now(): Date;
  readonly meter: Meter;
}

export const defaultRecordTargetsReachedDeps: RecordTargetsReachedDeps = {
  ownerOf: async deviceId => (await getDevicesRepository().getDeviceOwner(deviceId)).userId,
  getRepository: getCooksRepository,
  getPushTokens: getPushTokensRepository,
  getApns: getSharedApnsClient,
  getActivityChannels: getSharedApnsClient,
  temperatureUnitOf: async (userId, deviceId) => {
    const ownership = await getDevicesRepository().getDeviceOwnership(userId, deviceId);
    if (ownership.status !== 'owned') {
      throw new Error('device not owned');
    }
    return ownership.device.configuration?.temperatureUnit ?? 'fahrenheit';
  },
  now: () => new Date(),
  // Read at call time: see broadcast-temperature.ts.
  get meter() {
    return metrics.getMeter('meatgeek-api');
  },
};

/**
 * #586: the Readings of a Cook's Device that belong to the Cook, by time:
 * taken at or after its `startTime` and, once it has stopped, before its
 * `endTime` (GLOSSARY.md, Reading). The Device's `cookId` tag plays no part.
 */
export function readingsOfCook(
  cook: Pick<StoredCookDocument, 'startTime' | 'endTime'>,
  readings: readonly TemperatureReading[]
): TemperatureReading[] {
  const start = Date.parse(cook.startTime);
  const end = cook.endTime === undefined ? Infinity : Date.parse(cook.endTime);
  return readings.filter(r => {
    const taken = Date.parse(r.timestamp);
    return taken >= start && taken < end;
  });
}

interface DeviceReadings {
  readonly userId: string;
  readonly deviceId: string;
  readonly readings: TemperatureReading[];
}

interface CookReadings {
  readonly userId: string;
  readonly cookId: string;
  readonly deviceId: string;
  readonly readings: TemperatureReading[];
}

/** Thrown to make the host retry the batch. Carries no ids and no Cosmos text. */
export class TargetsNotRecordedError extends Error {
  constructor(
    readonly failedCooks: number,
    readonly failedLookups: number,
    readonly unansweredAlerts = 0
  ) {
    super(
      `recordTargetsReached failed for ${failedCooks} cook write(s), ${failedLookups} device lookup(s)` +
        ` and ${unansweredAlerts} unanswered alert(s); the batch will be retried`
    );
    this.name = 'TargetsNotRecordedError';
  }
}

/** What the alert step did for one cook. `unanswered` makes the batch retry. */
interface CookAlerts {
  readonly accepted: number;
  readonly unanswered: number;
  readonly refused: number;
  readonly deadTokens: number;
  /** Due alerts not sent because the APNs settings are missing. Not retried. */
  readonly unconfigured: number;
}

const NO_ALERTS: CookAlerts = {
  accepted: 0,
  unanswered: 0,
  refused: 0,
  deadTokens: 0,
  unconfigured: 0,
};

/** The cook's newest reading in the group. */
function newest(readings: readonly TemperatureReading[]): TemperatureReading | undefined {
  return readings.reduce<TemperatureReading | undefined>(
    (latest, r) => (latest === undefined || r.timestamp > latest.timestamp ? r : latest),
    undefined
  );
}

/** Sends the cook's lock-screen activity update when one is due. Never throws. */
async function updateActivity(
  group: CookReadings,
  cook: StoredCookDocument,
  repository: CooksRepository,
  deps: RecordTargetsReachedDeps,
  context: InvocationContext
): Promise<number> {
  // #510: a step that throws is one warning naming the step, never its text.
  let step: 'unit' | 'write' = 'unit';
  try {
    const unit = await deps.temperatureUnitOf(group.userId, group.deviceId);
    const outcome = await updateCookActivity(cook, newest(group.readings), unit, {
      getChannels: () => deps.getActivityChannels(),
      now: () => deps.now(),
      warn: message => context.warn(message),
      log: message => context.log(message),
    });
    if (outcome.write) {
      const write = outcome.write;
      // Only onto the channel the update used: another writer may have
      // stored a different one since the cook was read.
      const used = cook.liveActivityChannelId;
      step = 'write';
      await repository.updateActiveCook(group.userId, group.cookId, current =>
        current.liveActivityChannelId === used ? write : undefined
      );
    }
    return outcome.sent === undefined ? 0 : 1;
  } catch (error) {
    try {
      context.warn(updateFailedMessage(group.cookId, error, step));
    } catch {
      // Logging never changes the outcome.
    }
    return 0;
  }
}

/**
 * Sends the cook's due alerts and records the ones every phone answered.
 * Never throws: a failure before Apple answered counts as unanswered.
 */
async function alertCook(
  group: CookReadings,
  cook: StoredCookDocument,
  repository: CooksRepository,
  deps: RecordTargetsReachedDeps
): Promise<CookAlerts> {
  const due = dueAlerts(cook);
  if (due.length === 0) {
    return NO_ALERTS;
  }
  let outcome: AlertOutcome;
  try {
    const store = deps.getPushTokens();
    const { tokens } = await store.listTokens(group.userId);
    let send: ApnsClient['send'] = async () => {
      throw new Error('no phone to send to');
    };
    let unit: TemperatureUnit = 'fahrenheit';
    if (tokens.length > 0) {
      let apns: Pick<ApnsClient, 'send'>;
      try {
        apns = deps.getApns();
      } catch {
        // The settings are missing: a retry cannot fix that. Left due.
        return { ...NO_ALERTS, unconfigured: due.length };
      }
      send = push => apns.send(push);
      unit = await deps.temperatureUnitOf(group.userId, group.deviceId);
    }
    outcome = await sendAlerts(cook, due, tokens, unit, {
      send,
      removeToken: async tokenId => {
        await store.remove(group.userId, tokenId);
      },
      now: () => deps.now(),
      meter: deps.meter,
    });
  } catch {
    return { ...NO_ALERTS, unanswered: due.length };
  }

  let unanswered = outcome.unanswered;
  if (outcome.done.length > 0) {
    try {
      await repository.updateActiveCook(group.userId, group.cookId, current => {
        const next = recordAlerted(current, outcome.done);
        return next.smokerReadyAlerted === current.smokerReadyAlerted &&
          JSON.stringify(next.milestonesAlerted) === JSON.stringify(current.milestonesAlerted)
          ? undefined
          : next;
      });
    } catch {
      // The alerts went out but are not recorded: the retry sends them again.
      unanswered += outcome.done.length;
    }
  }
  return {
    accepted: outcome.accepted,
    unanswered,
    refused: outcome.refused,
    deadTokens: outcome.deadTokens,
    unconfigured: 0,
  };
}

export async function recordTargetsReachedHandler(
  events: unknown,
  context: InvocationContext,
  deps: RecordTargetsReachedDeps = defaultRecordTargetsReachedDeps
): Promise<void> {
  const { readings, skipped } = readingsOfBatch(events, context);
  const untagged = readings.filter(r => r.payload.cookId === undefined).length;

  const owners = await resolveOwners(
    readings.map(r => r.deviceId),
    deps
  );
  const devices = new Map<string, DeviceReadings>();
  let unowned = 0;
  let failedLookups = 0;
  for (const { deviceId, payload } of readings) {
    const userId = owners.get(deviceId);
    if (userId === null) {
      failedLookups += 1;
      continue;
    }
    if (userId === undefined) {
      unowned += 1;
      continue;
    }
    const key = JSON.stringify([userId, deviceId]);
    const device = devices.get(key) ?? { userId, deviceId, readings: [] };
    device.readings.push(payload);
    devices.set(key, device);
  }

  const repository = deps.getRepository();
  const outcomes = await Promise.all(
    [...devices.values()].map(async device => {
      const none = { alerts: NO_ALERTS, activityUpdates: 0, tagMismatch: 0 };
      const noCook = { outcome: 'noCook' as const, ...none, noCook: device.readings.length };
      try {
        const cookId = await repository.lockedCookIdOf(device.userId, device.deviceId);
        if (cookId === undefined) {
          return noCook;
        }
        const result = await repository.updateActiveCook(device.userId, cookId, cook => {
          if (cook.deviceId !== device.deviceId) {
            return undefined;
          }
          // No Reading inside the window leaves every rule as it was: no write.
          const counted = readingsOfCook(cook, device.readings);
          const smokerBefore = smokerStateOf(cook);
          const smokerAfter = smokerAfterReadings(cook, smokerBefore, counted);
          const milestonesBefore = milestoneStateOf(cook);
          const milestonesAfter = applyMilestoneReadings(milestonesBefore, counted);
          // #296: Smoker out of Range, judged against the Smoker after these
          // Readings; #298: Food Probe Lost, for the Food Ports that have a Cut.
          const alarmsBefore = alarmStateOf(cook);
          const alarmsAfter = alarmsAfterReadings(
            alarmsBefore,
            smokerAfter,
            hasSmokerTarget(cook),
            milestonesAfter.cuts,
            counted
          );
          // A cook stored before #355 has no Cuts yet: they are written with
          // its first change.
          if (
            smokerAfter === smokerBefore &&
            milestonesAfter === milestonesBefore &&
            alarmsAfter === alarmsBefore
          ) {
            return undefined;
          }
          // #237's smoker reach is gone: Smoker Ready replaces it.
          return {
            ...milestoneFields(milestonesAfter),
            ...smokerFields(smokerAfter),
            ...alarmFields(alarmsAfter),
            ...smokerReachDropped(cook),
          };
        });
        // A stale lock (its cook not running), or a cook on another device, counts nothing.
        if (result.outcome === 'notActive' || result.stored.deviceId !== device.deviceId) {
          return noCook;
        }
        const counted = readingsOfCook(result.stored, device.readings);
        if (counted.length === 0) {
          return noCook;
        }
        const group: CookReadings = { ...device, cookId, readings: counted };
        const alerts = await alertCook(group, result.stored, repository, deps);
        const activityUpdates = await updateActivity(
          group,
          result.stored,
          repository,
          deps,
          context
        );
        return {
          outcome: result.outcome,
          alerts,
          activityUpdates,
          noCook: device.readings.length - counted.length,
          tagMismatch: counted.filter(r => r.cookId !== undefined && r.cookId !== cookId).length,
        };
      } catch {
        return { outcome: 'failed' as const, ...none, noCook: 0 };
      }
    })
  );

  const count = (outcome: string) => outcomes.filter(o => o.outcome === outcome).length;
  const sum = (field: keyof CookAlerts) =>
    outcomes.reduce((total, o) => total + o.alerts[field], 0);
  const total = (field: 'noCook' | 'tagMismatch' | 'activityUpdates') =>
    outcomes.reduce((all, o) => all + o[field], 0);
  const failedCooks = count('failed');
  const unanswered = sum('unanswered');
  // noCook: Readings counted for no Cook; tagMismatch: counted ones whose
  // device tag names another Cook (untagged counts the Readings with no tag).
  context.log(
    `recordTargetsReached cooks=${outcomes.length - count('noCook') - failedCooks}` +
      ` updated=${count('updated')} failed=${failedCooks} noCook=${total('noCook')}` +
      ` untagged=${untagged} tagMismatch=${total('tagMismatch')}` +
      ` skipped=${skipped} unowned=${unowned} lookupFailed=${failedLookups}` +
      ` alertsAccepted=${sum('accepted')} alertsUnanswered=${unanswered}` +
      ` alertsRefused=${sum('refused')} deadTokens=${sum('deadTokens')}` +
      ` alertsUnconfigured=${sum('unconfigured')}` +
      ` activityUpdates=${total('activityUpdates')}`
  );
  if (failedCooks > 0 || failedLookups > 0 || unanswered > 0) {
    throw new TargetsNotRecordedError(failedCooks, failedLookups, unanswered);
  }
}
