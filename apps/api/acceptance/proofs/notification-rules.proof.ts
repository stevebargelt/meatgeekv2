import { randomUUID } from 'crypto';

import type { Alarm, Cook, StartCookRequest } from '@meatgeekv2/api-interfaces';
import { poll, pollFor } from '@meatgeekv2/live-proofs';

import { clock, pollClock } from '../lib/clock';
import {
  activeCooks,
  MADE_UP_PHONE_TOKEN,
  MADE_UP_PHONE_TOKEN_ID,
  phoneIds,
  sendTagged,
  stopCook,
  TOKEN_GONE_POLL,
} from '../lib/notification-steps';
import type { AcceptanceApi, AcceptanceResponse } from '../lib/proof';
import { defineProofs, ProofFailure } from '../lib/proof';
import type { SentReading } from '../lib/telemetry';
import { registerSimulatedDevice, sameInstant } from '../lib/telemetry';

/**
 * #883 — the Notification rules of owner checks 293.7, 293.8 and 293.9, proved
 * through the API rather than on the Owner's phone.
 *
 * Which Notifications the API sends is shown by a made-up push token: Apple's
 * sandbox answers it `BadDeviceToken`, and only that answer makes the API
 * delete a token (#244). So the token going shows a Notification was sent,
 * and the token, registered again, still being there after a stretch of
 * Readings shows none was. How a Notification shows on a phone (Time
 * Sensitive, through a Focus) is Apple's behaviour and is not proved.
 *
 * simdevice stamps the Readings with `--start/--step` from a cursor that only
 * moves forward, so the Reading-time rules (two Readings for Smoker Ready, 2
 * minutes outside the Smoker Range for the Alarm) take seconds, not minutes.
 * The Alarm's repeat runs on the API's 30 s timer and the server clock, so
 * its waits are real time, bounded below.
 *
 *   1. the simulated device is registered and no cook is left active on it;
 *   2. a Cook starts with Smoker Target {@link SMOKER_TARGET} and Smoker
 *      Range ±{@link SMOKER_RANGE}, and the made-up token is registered;
 *   3. 293.7: two Readings at {@link SMOKER_TARGET} make Smoker Ready ready,
 *      and the token goes: its Notification was sent;
 *   4. 293.7: registered again, the token stays for {@link QUIET_MS} after a
 *      dip to {@link DIP_SMOKER} and three Readings back inside: no second
 *      Smoker Ready (and no Alarm);
 *   5. 293.8: the Smoker Target is raised to {@link RAISED_SMOKER_TARGET};
 *      Readings at {@link WARMING_SMOKER}, outside the new Smoker Range, for
 *      over 2 minutes raise no Alarm and the token stays for {@link QUIET_MS};
 *   6. 293.8: two Readings at {@link RAISED_SMOKER_TARGET} make Smoker Ready
 *      ready for it, and the token goes: a second Smoker Ready was sent;
 *   7. 293.9: registered again, Readings at {@link OUT_OF_RANGE_SMOKER} for 2
 *      minutes raise a Smoker out of Range Alarm, and the token goes: its
 *      first Notification was sent;
 *   8. 293.9: registered again, the token goes again no sooner than
 *      {@link MIN_REPEAT_GAP_MS} and within {@link ALARM_REPEAT_POLL}'s cap:
 *      the unacknowledged Alarm repeats;
 *   9. 293.9: the Alarm is acknowledged; registered again, the token stays
 *      for {@link AFTER_ACK_QUIET_MS}: the repeats stopped. Through 7–9 a
 *      Reading at {@link OUT_OF_RANGE_SMOKER} goes every
 *      {@link HEARD_EVERY_MS}, so no Device Silent Alarm takes the token;
 *  10. the Cook is stopped;
 *  11. always: no Cook left active on the device, and no made-up token left.
 */

/** °F: the Cook's first Smoker Target, and the Smoker Probe of 293.7's Readings. */
export const SMOKER_TARGET = 225;
/** ±°F, set on the Cook so the Owner's default cannot widen it. */
export const SMOKER_RANGE = 25;
/** °F: the lid lifted, outside {@link SMOKER_TARGET} ± {@link SMOKER_RANGE}. */
export const DIP_SMOKER = 150;
/** °F: 293.8's raised Smoker Target. */
export const RAISED_SMOKER_TARGET = 300;
/** °F: the Smoker warming up, outside {@link RAISED_SMOKER_TARGET} ± {@link SMOKER_RANGE}. */
export const WARMING_SMOKER = 250;
/** °F: 293.9's excursion, outside {@link RAISED_SMOKER_TARGET} ± {@link SMOKER_RANGE}. */
export const OUT_OF_RANGE_SMOKER = 350;

/** Reading-time gap of the Readings that need no span (Smoker Ready, the dip). */
export const SHORT_STEP_S = 10;
/** Reading-time gap of the runs that must span 2 minutes: six Readings span 2.5. */
export const LONG_STEP_S = 30;
/** alarm-rule.ts OUT_OF_RANGE_MS. */
const OUT_OF_RANGE_MS = 2 * 60 * 1000;

/** Poll pacing for a change on the Cook (Smoker Ready, the Alarm): the
 *  smoker-ready proof's 90 s cap for its Readings to be ruled on. */
export const COOK_POLL: { readonly intervalMs: number; readonly capMs: number } = {
  intervalMs: 2_000,
  capMs: 90_000,
};

/** How long the token must stay to show no Notification was sent: the 90 s
 *  the suite allows Readings to be ruled on (COOK_POLL), which also covers
 *  three ticks of the 30 s Alarm timer. */
export const QUIET_MS = 90_000;
/** Poll interval while the token must stay. */
export const QUIET_POLL_MS = 5_000;

/** The first Alarm Notification: one 30 s timer tick, the push, and the
 *  delete; the same 90 s cap. */
export const ALARM_FIRST_POLL: { readonly intervalMs: number; readonly capMs: number } = {
  intervalMs: 2_000,
  capMs: 90_000,
};
/** The repeat: alarm-rule.ts ALARM_REPEAT_MS (2 min), plus a 30 s tick and
 *  the 60 s the token is allowed to take to go (TOKEN_GONE_POLL). Polled
 *  every {@link QUIET_POLL_MS}, as the quiet windows: a 2-minute wait needs
 *  no finer grain. */
export const ALARM_REPEAT_POLL: { readonly intervalMs: number; readonly capMs: number } = {
  intervalMs: 5_000,
  capMs: 210_000,
};
/** The repeat is seen no sooner than this after the first was: 2 minutes, less
 *  30 s for the first token's delete to have been seen late (its 2 s poll and
 *  the push's answer). A repeat every 30 s timer tick fails it. */
export const MIN_REPEAT_GAP_MS = 90_000;
/** After the acknowledge: past the next repeat's due time (2 minutes after the
 *  last send), a 30 s tick and 30 s for its push. */
export const AFTER_ACK_QUIET_MS = 180_000;

/** While 293.9 waits on the Alarm's Notifications (up to about 8 minutes
 *  after its last run), one more Reading at {@link OUT_OF_RANGE_SMOKER} is
 *  sent once this long has passed since the last send. Without it the
 *  Device stops being Live 90 s after the last Reading arrived and a Device
 *  Silent Alarm is raised 2 minutes later (device-silent-rule.ts). Its
 *  Notification would delete the token, which would read as a repeat or as
 *  a repeat after the acknowledge. Each Reading keeps the open Smoker out of
 *  Range Alarm open and raises no other. */
export const HEARD_EVERY_MS = 60_000;

/** Each run sends a Reading a second; the stamps carry the Reading time. */
const SEND_INTERVAL = '1s';
const SIMDEVICE_KILL_MS = 120_000;

/** The simdevice arguments for `count` Readings of `smoker` °F, stamped from `start` `stepS` apart. */
export function stampedArgs(count: number, smoker: number, start: string, stepS: number): string[] {
  return [
    '--twin',
    '--count',
    String(count),
    '--interval',
    SEND_INTERVAL,
    '--start',
    start,
    '--step',
    `${stepS}s`,
    '--smoker',
    String(smoker),
    '--timeout',
    '60s',
  ];
}

const show = (value: unknown) => (value === undefined ? 'absent' : JSON.stringify(value));

export default defineProofs('notification rules', () => {
  let registered = false;
  let phoneRegistered = false;
  let cookId: string | undefined;
  /** The next Reading time: after every Reading sent, and never before the Cook. */
  let cursor = 0;
  /** This runner's clock when the last run's Readings had been sent. */
  let lastSentAt = 0;
  let firstReady: Cook['smokerReady'] | undefined;
  let secondReady = false;
  let alarm: Alarm | undefined;
  let firstAlarmSeenAt: number | undefined;
  let repeated = false;
  let acknowledged = false;

  const startedCook = (): string => {
    if (!cookId) {
      throw new Error('no cook was started by an earlier proof');
    }
    return cookId;
  };

  /** Sends `count` Readings at `smoker` °F stamped `stepS` apart from the cursor. */
  const send = async (
    api: AcceptanceApi,
    count: number,
    smoker: number,
    stepS: number
  ): Promise<SentReading[]> => {
    const start = Math.max(cursor, Math.ceil(clock().now() / 1000) * 1000);
    const args = stampedArgs(count, smoker, new Date(start).toISOString(), stepS);
    const readings = await sendTagged(api, startedCook(), args, count, SIMDEVICE_KILL_MS);
    cursor = start + count * stepS * 1000;
    lastSentAt = clock().now();
    return readings;
  };

  /** Keeps the Device heard while 293.9 waits ({@link HEARD_EVERY_MS}). */
  const keepHeard = async (api: AcceptanceApi): Promise<void> => {
    if (clock().now() - lastSentAt >= HEARD_EVERY_MS) {
      await send(api, 1, OUT_OF_RANGE_SMOKER, SHORT_STEP_S);
    }
  };

  const getCook = async (api: AcceptanceApi): Promise<AcceptanceResponse<Cook>> => {
    const response = await api.request<Cook>({
      method: 'GET',
      path: `/cooks/${encodeURIComponent(startedCook())}`,
      route: '/cooks/{cookId}',
    });
    api.expectStatus(response, 200);
    return response;
  };

  /** Polls the Cook until `done`, at most COOK_POLL's cap; `what` names what never happened. */
  const pollCook = (
    api: AcceptanceApi,
    done: (response: AcceptanceResponse<Cook>) => boolean,
    what: string
  ): Promise<AcceptanceResponse<Cook>> =>
    poll({
      awaiting: what,
      capMs: COOK_POLL.capMs,
      paceMs: COOK_POLL.intervalMs,
      clock: pollClock(),
      look: () => getCook(api),
      done,
      render: response =>
        `last smokerReady ${show(response.body?.smokerReady)}, alarms ${show(response.body?.alarms)}`,
      fail: (message, response) => new ProofFailure(message, response),
    });

  const register = async (api: AcceptanceApi): Promise<void> => {
    const response = await api.request<{ id: string; registeredAt: string }>({
      method: 'POST',
      path: '/users/me/push-tokens',
      body: { token: MADE_UP_PHONE_TOKEN },
    });
    api.check(
      response,
      response.status === 201 || response.status === 200,
      `expected 201 or 200, got ${response.status}`
    );
    api.check(
      response,
      response.body?.id === MADE_UP_PHONE_TOKEN_ID,
      `the token's id is ${show(response.body?.id)}, not its SHA-256`
    );
    phoneRegistered = true;
  };

  /** Polls until the token is gone, at most `pace.capMs`; `rule` names the
   *  Notification that was not sent. Returns when it was seen gone. With
   *  `heard`, keeps the Device heard after each look that still found it
   *  ({@link keepHeard}). */
  const tokenGone = async (
    api: AcceptanceApi,
    pace: { readonly intervalMs: number; readonly capMs: number },
    rule: string,
    heard = false
  ): Promise<number> => {
    await poll({
      awaiting: `${rule}: the made-up token was still registered, so no Notification reached Apple`,
      capMs: pace.capMs,
      paceMs: pace.intervalMs,
      clock: pollClock(),
      look: async () => {
        const seen = await phoneIds(api);
        if (heard && seen.ids.includes(MADE_UP_PHONE_TOKEN_ID)) {
          await keepHeard(api);
        }
        return seen;
      },
      done: ({ ids }) => !ids.includes(MADE_UP_PHONE_TOKEN_ID),
      render: ({ ids }) => `push token ids ${show(ids)}`,
      fail: (message, { response }) => new ProofFailure(message, response),
    });
    return clock().now();
  };

  /** Fails, naming `rule`, if the token goes within `ms`. With `heard`, keeps
   *  the Device heard after each look ({@link keepHeard}). */
  const tokenStays = async (
    api: AcceptanceApi,
    ms: number,
    rule: string,
    heard = false
  ): Promise<void> => {
    const outcome = await pollFor({
      awaiting: `${rule}: the made-up token stayed registered`,
      capMs: ms,
      paceMs: QUIET_POLL_MS,
      clock: pollClock(),
      look: async () => {
        const seen = await phoneIds(api);
        if (heard && seen.ids.includes(MADE_UP_PHONE_TOKEN_ID)) {
          await keepHeard(api);
        }
        return seen;
      },
      done: ({ ids }) => !ids.includes(MADE_UP_PHONE_TOKEN_ID),
    });
    // The poll starts no look at its deadline; a quiet window is proved by
    // what it holds at its end, so one closing look there (as before #949).
    const seen = outcome.done ? outcome.value : await phoneIds(api);
    if (!seen.ids.includes(MADE_UP_PHONE_TOKEN_ID)) {
      throw new ProofFailure(
        `${rule}: the made-up token was deleted, so a Notification was sent`,
        seen.response
      );
    }
  };

  const expectNoAlarm = (api: AcceptanceApi, response: AcceptanceResponse<Cook>, rule: string) =>
    api.check(
      response,
      (response.body?.alarms ?? []).length === 0,
      `${rule}: the cook has Alarms ${show(response.body?.alarms)}`
    );

  return [
    {
      name: 'the simulated device is the owner’s and no cook is active on it',
      async run(api: AcceptanceApi) {
        await registerSimulatedDevice(api);
        registered = true;
        for (const cook of await activeCooks(api)) {
          await stopCook(api, cook.id);
        }
      },
    },
    {
      name: `a cook starts at Smoker Target ${SMOKER_TARGET} °F ±${SMOKER_RANGE}, and the made-up phone token is registered`,
      async run(api: AcceptanceApi) {
        if (!registered) {
          throw new Error('the simulated device was not registered by an earlier proof');
        }
        const body: StartCookRequest = {
          id: randomUUID(),
          name: `Acceptance notification rules ${api.runId}`,
          deviceId: api.simulatedDeviceId,
          smokerTarget: SMOKER_TARGET,
          notes: 'Synthetic cook written by the live acceptance suite (notification rules).',
        };
        const started = await api.request<Cook>({ method: 'POST', path: '/cooks', body });
        api.expectStatus(started, 201);
        cookId = body.id;
        // A Reading belongs to the cook only from its startTime (server
        // clock, #586), so the first stamp is a second after it, whatever
        // this runner's clock says.
        const startTime = Date.parse(started.body?.startTime);
        api.check(
          started,
          Number.isFinite(startTime),
          `the cook's startTime is ${show(started.body?.startTime)}`
        );
        cursor = Math.ceil(startTime / 1000) * 1000 + 1000;
        const ranged = await api.request<Cook>({
          method: 'PUT',
          path: `/cooks/${encodeURIComponent(body.id)}/smoker-range`,
          route: '/cooks/{cookId}/smoker-range',
          body: { smokerRange: SMOKER_RANGE },
        });
        api.expectStatus(ranged, 200);
        api.check(
          ranged,
          ranged.body?.smokerRange === SMOKER_RANGE,
          `the cook's smokerRange is ${show(ranged.body?.smokerRange)}, not ${SMOKER_RANGE}`
        );
        await register(api);
      },
    },
    {
      name: '293.7: Smoker Ready sends its Notification: two readings inside make it ready and the token goes',
      async run(api: AcceptanceApi) {
        if (!phoneRegistered) {
          throw new Error('no phone was registered by an earlier proof');
        }
        const readings = await send(api, 2, SMOKER_TARGET, SHORT_STEP_S);
        const response = await pollCook(
          api,
          r => r.body?.smokerReady?.state === 'ready',
          '293.7 Smoker Ready: it was not ready'
        );
        api.check(
          response,
          sameInstant(response.body.smokerReady?.readyAt, readings[1].timestamp),
          `293.7 Smoker Ready: ready at ${show(response.body.smokerReady?.readyAt)}, not at ` +
            `the second reading ${readings[1].timestamp}`
        );
        await tokenGone(api, TOKEN_GONE_POLL, '293.7 Smoker Ready sends one Notification');
        firstReady = response.body.smokerReady;
      },
    },
    {
      name: `293.7: no second Smoker Ready after a short dip to ${DIP_SMOKER} °F: the token, registered again, stays`,
      async run(api: AcceptanceApi) {
        if (firstReady === undefined) {
          throw new Error('Smoker Ready did not fire in an earlier proof');
        }
        await register(api);
        await send(api, 2, DIP_SMOKER, SHORT_STEP_S);
        await send(api, 3, SMOKER_TARGET, SHORT_STEP_S);
        const rule = '293.7 Smoker Ready sends no second Notification after a short dip';
        await tokenStays(api, QUIET_MS, rule);
        const response = await getCook(api);
        api.check(
          response,
          JSON.stringify(response.body?.smokerReady) === JSON.stringify(firstReady),
          `${rule}: smokerReady is ${show(response.body?.smokerReady)}, not ${show(firstReady)}`
        );
        expectNoAlarm(api, response, rule);
      },
    },
    {
      name: `293.8: a Smoker Target raised to ${RAISED_SMOKER_TARGET} °F warms up at ${WARMING_SMOKER} °F for over 2 minutes with no Smoker out of Range Alarm`,
      async run(api: AcceptanceApi) {
        const id = startedCook();
        if (firstReady === undefined) {
          throw new Error('Smoker Ready did not fire in an earlier proof');
        }
        const raised = await api.request<Cook>({
          method: 'PUT',
          path: `/cooks/${encodeURIComponent(id)}/smoker-target`,
          route: '/cooks/{cookId}/smoker-target',
          body: { smokerTarget: RAISED_SMOKER_TARGET },
        });
        api.expectStatus(raised, 200);
        api.check(
          raised,
          raised.body?.smokerReady?.state === 'pending',
          `293.8: Smoker Ready is ${show(raised.body?.smokerReady)} after the raise, not pending`
        );
        const readings = await send(api, 6, WARMING_SMOKER, LONG_STEP_S);
        const span = Date.parse(readings[5].timestamp) - Date.parse(readings[0].timestamp);
        if (span < OUT_OF_RANGE_MS) {
          throw new ProofFailure(`the warm-up readings span ${span / 1000} s, not 2 minutes`);
        }
        const rule =
          '293.8 warming up after a raised Smoker Target raises no Smoker out of Range Alarm';
        await tokenStays(api, QUIET_MS, rule);
        const response = await getCook(api);
        expectNoAlarm(api, response, rule);
        api.check(
          response,
          response.body?.smokerReady?.state === 'pending',
          `${rule}: Smoker Ready is ${show(response.body?.smokerReady)}, not pending`
        );
      },
    },
    {
      name: `293.8: the raised Smoker Target sends a second Smoker Ready at ${RAISED_SMOKER_TARGET} °F: the token goes`,
      async run(api: AcceptanceApi) {
        if (firstReady === undefined) {
          throw new Error('Smoker Ready did not fire in an earlier proof');
        }
        await send(api, 2, RAISED_SMOKER_TARGET, SHORT_STEP_S);
        const response = await pollCook(
          api,
          r =>
            r.body?.smokerReady?.state === 'ready' &&
            r.body.smokerReady.temperature === RAISED_SMOKER_TARGET,
          `293.8 a raised Smoker Target sends a second Smoker Ready: it was not ready at ${RAISED_SMOKER_TARGET} °F`
        );
        expectNoAlarm(api, response, '293.8');
        await tokenGone(
          api,
          TOKEN_GONE_POLL,
          '293.8 a raised Smoker Target sends a second Smoker Ready'
        );
        secondReady = true;
      },
    },
    {
      name: `293.9: two minutes at ${OUT_OF_RANGE_SMOKER} °F raise a Smoker out of Range Alarm, and its Notification is sent: the token goes`,
      async run(api: AcceptanceApi) {
        if (!secondReady) {
          throw new Error('the second Smoker Ready did not fire in an earlier proof');
        }
        await register(api);
        await send(api, 6, OUT_OF_RANGE_SMOKER, LONG_STEP_S);
        const response = await pollCook(
          api,
          r => (r.body?.alarms ?? []).some(a => a.kind === 'smokerOutOfRange'),
          '293.9 Smoker out of Range: no Alarm was raised'
        );
        const alarms = response.body.alarms ?? [];
        api.check(
          response,
          alarms.length === 1,
          `293.9: the cook has ${alarms.length} Alarms, not one`
        );
        api.check(
          response,
          alarms[0].acknowledgedAt === undefined && alarms[0].clearedAt === undefined,
          `293.9: the new Alarm is ${show(alarms[0])}, not open and unacknowledged`
        );
        alarm = alarms[0];
        firstAlarmSeenAt = await tokenGone(
          api,
          ALARM_FIRST_POLL,
          '293.9 the Smoker out of Range Alarm sends a Notification',
          true
        );
      },
    },
    {
      name: '293.9: the unacknowledged Alarm’s Notification repeats 2 minutes later: the token, registered again, goes again',
      async run(api: AcceptanceApi) {
        if (!alarm || firstAlarmSeenAt === undefined) {
          throw new Error('no Alarm Notification was sent in an earlier proof');
        }
        await register(api);
        const rule = '293.9 the Alarm Notification repeats every 2 minutes until acknowledged';
        const seenAt = await tokenGone(api, ALARM_REPEAT_POLL, rule, true);
        const gap = seenAt - firstAlarmSeenAt;
        if (gap < MIN_REPEAT_GAP_MS) {
          throw new ProofFailure(
            `${rule}: it repeated ${gap / 1000} s after the first, sooner than ` +
              `${MIN_REPEAT_GAP_MS / 1000} s (2 minutes, less 30 s for seeing the first late)`
          );
        }
        api.metric('alarm-repeat-gap-ms', gap);
        repeated = true;
      },
    },
    {
      name: 'POST /cooks/{cookId}/alarms/{alarmId}/acknowledge stops the repeats: 200, and the token, registered again, stays',
      async run(api: AcceptanceApi) {
        const id = startedCook();
        if (!alarm || !repeated) {
          throw new Error('the Alarm Notification did not repeat in an earlier proof');
        }
        const response = await api.request<Cook>({
          method: 'POST',
          path: `/cooks/${encodeURIComponent(id)}/alarms/${encodeURIComponent(alarm.id)}/acknowledge`,
          route: '/cooks/{cookId}/alarms/{alarmId}/acknowledge',
        });
        api.expectStatus(response, 200);
        acknowledged = true;
        await register(api);
        await tokenStays(
          api,
          AFTER_ACK_QUIET_MS,
          '293.9 an acknowledged Alarm stops repeating',
          true
        );
      },
    },
    {
      name: 'POST /cooks/{cookId}/stop stops the cook: 200',
      async run(api: AcceptanceApi) {
        const id = startedCook();
        if (!acknowledged) {
          throw new Error('the Alarm was not acknowledged in an earlier proof');
        }
        const response = await stopCook(api, id);
        api.check(
          response,
          response.body?.status === 'completed',
          `cook.status is ${show(response.body?.status)}, not completed`
        );
      },
    },
    {
      name: 'no cook is left active on the simulated device, and no made-up token is registered',
      // Runs whatever failed before it, so a failed run still frees the device.
      always: true,
      async run(api: AcceptanceApi) {
        if (registered) {
          for (const cook of await activeCooks(api)) {
            await stopCook(api, cook.id);
          }
        }
        if (phoneRegistered) {
          const response = await api.request({
            method: 'DELETE',
            path: `/users/me/push-tokens/${MADE_UP_PHONE_TOKEN_ID}`,
            route: '/users/me/push-tokens/{tokenId}',
          });
          api.expectStatus(response, 204);
        }
      },
    },
  ];
});
