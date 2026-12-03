import { randomUUID } from 'crypto';

import type {
  Alarm,
  Cook,
  StartCookRequest,
  UpdateSmokerRangeRequest,
  UpdateSmokerTargetRequest,
} from '@meatgeekv2/api-interfaces';

import { clock } from '../lib/clock';
import {
  activeCooks,
  MADE_UP_PHONE_TOKEN,
  MADE_UP_PHONE_TOKEN_ID,
  phoneIds,
  stopCook,
  TOKEN_GONE_POLL,
} from '../lib/notification-steps';
import type { AcceptanceApi, AcceptanceResponse } from '../lib/proof';
import { defineProofs, ProofFailure } from '../lib/proof';
import type { SentReading } from '../lib/telemetry';
import {
  expectSimDeviceExit0,
  parseSentReading,
  registerSimulatedDevice,
  sameInstant,
} from '../lib/telemetry';

/**
 * Smoker Ready for a changed Smoker Target on dev (#295, #370): the Owner
 * changes a running Cook's Smoker Target, and Smoker Ready fires for the new
 * one. The rule is apps/api/src/functions/cooks/active-cook/smoker-rule.ts, run on each
 * batch of Readings by recordTargetsReached (#368); the routes are #369's.
 *
 * The Cook starts at {@link FIRST_SMOKER_TARGET} and its Smoker Range is set
 * to ±{@link SMOKER_RANGE} (the Owner's default could be anything up to 200,
 * which would put the readings inside the first target's range too). The
 * Smoker Target then changes to {@link NEW_SMOKER_TARGET}, and simdevice sends
 * its readings at exactly that (`--smoker`), outside the first target's range.
 * So Smoker Ready can fire only for the new target.
 *
 *   1. the simulated device is registered to the Owner;
 *   2. any Cook active on it is stopped, so the device lock is free;
 *   3. #244: `POST /users/me/push-tokens` registers a made-up phone token,
 *      and `GET` lists it by its id;
 *   4. `POST /cooks` with Smoker Target {@link FIRST_SMOKER_TARGET} is 201:
 *      its history is that one value and Smoker Ready is pending;
 *   5. `PUT /cooks/{cookId}/smoker-range` to ±{@link SMOKER_RANGE} is 200,
 *      Smoker Ready still pending;
 *   6. `PUT /cooks/{cookId}/smoker-target` to {@link NEW_SMOKER_TARGET} is 200:
 *      the current Smoker Target is the new one, the history holds both in
 *      order, and Smoker Ready is pending;
 *   7. `simdevice --twin --count 2 --interval 2s --smoker 300`: the device
 *      applies the Cook and sends two readings tagged with it, the Smoker
 *      Probe at {@link NEW_SMOKER_TARGET};
 *   8. `GET /cooks/{cookId}` is polled until Smoker Ready is ready, at the
 *      second reading's timestamp and {@link NEW_SMOKER_TARGET}.
 *      `METRIC smoker-ready-ms`: simdevice's exit to Smoker Ready being
 *      readable;
 *   9. #244: `GET /users/me/push-tokens` is polled until the made-up token is
 *      gone: the Smoker Ready Notification was sent to Apple, which answered
 *      BadDeviceToken. `METRIC smoker-ready-token-gone-ms`: Smoker Ready being
 *      readable to the token being gone;
 *  10. #296 Smoker out of Range: `simdevice --twin --count 6 --interval 30s
 *      --smoker 350` keeps the Smoker Probe outside {@link NEW_SMOKER_TARGET}
 *      ± {@link SMOKER_RANGE} for over 2 minutes (real
 *      time: the rule counts the Readings' own timestamps);
 *  11. `GET /cooks/{cookId}` is polled until it has one open Smoker out of
 *      Range Alarm, raised at the first reading 2 minutes after the first one, at
 *      {@link OUT_OF_RANGE_SMOKER}. `METRIC smoker-alarm-ms`: simdevice's exit
 *      to the Alarm being readable;
 *  12. `POST /cooks/{cookId}/alarms/{alarmId}/acknowledge` is 200: the Alarm
 *      is acknowledged and still open;
 *  13. `simdevice --twin --count 2 --interval 30s --smoker 300` brings the
 *      Smoker Probe back inside on two readings, and `GET /cooks/{cookId}` is
 *      polled until the Alarm is cleared at the second one's timestamp;
 *  14. `POST /cooks/{cookId}/stop` is 200 and the stopped Cook keeps its
 *      history, Smoker Ready and the acknowledged, cleared Alarm;
 *  15. always, whatever failed before: no Cook is left active on the device,
 *      and the made-up token is removed if it is still there.
 *
 * The Alarm's Notification is not proved here: the made-up token is gone
 * after step 9, and the timer (alarm-notifications.ts) has its own unit tests.
 */

/** °F: the Smoker Target the Cook starts with. */
export const FIRST_SMOKER_TARGET = 225;
/** °F: the Smoker Target it changes to, and the Smoker Probe on every reading. */
export const NEW_SMOKER_TARGET = 300;
/** ±°F: narrow enough that {@link NEW_SMOKER_TARGET} is outside the first target's range. */
export const SMOKER_RANGE = 25;

/** Poll pacing for step 8, on the injected clock (../lib/clock). */
export const SMOKER_READY_POLL: { readonly intervalMs: number; readonly capMs: number } = {
  intervalMs: 2_000,
  capMs: 90_000,
};

export const SIMDEVICE_ARGS = [
  '--twin',
  '--count',
  '2',
  '--interval',
  '2s',
  '--smoker',
  String(NEW_SMOKER_TARGET),
  '--timeout',
  '60s',
];
const SIMDEVICE_KILL_MS = 120_000;

/** °F: the Smoker Probe of the excursion, outside {@link NEW_SMOKER_TARGET} ± {@link SMOKER_RANGE}. */
export const OUT_OF_RANGE_SMOKER = 350;

/** alarm-rule.ts OUT_OF_RANGE_MS: the first reading this long after the
 *  excursion's first one raises the Alarm. */
export const OUT_OF_RANGE_MS = 2 * 60 * 1000;

/** Six readings 30 s apart: the fifth is about 2 minutes after the first, and
 *  the sixth surely is, whatever the sends' jitter. */
export const EXCURSION_ARGS = [
  '--twin',
  '--count',
  '6',
  '--interval',
  '30s',
  '--smoker',
  String(OUT_OF_RANGE_SMOKER),
  '--timeout',
  '60s',
];
const EXCURSION_READINGS = 6;

/** Two readings back inside: the second clears the Alarm. */
export const RETURN_ARGS = [
  '--twin',
  '--count',
  '2',
  '--interval',
  '30s',
  '--smoker',
  String(NEW_SMOKER_TARGET),
  '--timeout',
  '60s',
];
const EXCURSION_KILL_MS = 240_000;

/** Poll pacing for the Alarm to be raised and cleared, on the injected clock. */
export const ALARM_POLL: { readonly intervalMs: number; readonly capMs: number } = {
  intervalMs: 2_000,
  capMs: 90_000,
};

const show = (value: unknown) => (value === undefined ? 'absent' : JSON.stringify(value));

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Fail unless the Cook's Smoker Target history is `temperatures`, in order. */
function expectHistory(
  api: AcceptanceApi,
  response: AcceptanceResponse<Cook>,
  temperatures: readonly number[]
): void {
  const history = response.body?.smokerTargets;
  api.check(
    response,
    Array.isArray(history) &&
      history.length === temperatures.length &&
      history.every((entry, i) => entry.temperature === temperatures[i]),
    `the cook's smokerTargets are ${show(history)}, not ${JSON.stringify(temperatures)} in order`
  );
  api.check(
    response,
    response.body.smokerTarget === temperatures[temperatures.length - 1],
    `the cook's smokerTarget is ${show(response.body.smokerTarget)}, not ` +
      `${temperatures[temperatures.length - 1]}`
  );
}

/** Fail unless Smoker Ready is pending. */
function expectPending(api: AcceptanceApi, response: AcceptanceResponse<Cook>, when: string): void {
  const ready = response.body?.smokerReady;
  api.check(
    response,
    ready?.state === 'pending' && ready.readyAt === undefined,
    `Smoker Ready is ${show(ready)} ${when}, not pending`
  );
}

/** Whether Smoker Ready is ready; fails if it is ready at another time than
 *  the second reading's, at another temperature than the readings', or is
 *  anything but pending or ready. */
function readyAtSecondReading(
  api: AcceptanceApi,
  response: AcceptanceResponse<Cook>,
  second: SentReading
): boolean {
  const ready = response.body?.smokerReady;
  if (ready?.state === 'pending') {
    return false;
  }
  api.check(response, ready?.state === 'ready', `Smoker Ready is ${show(ready)}`);
  api.check(
    response,
    ready!.readyAt !== undefined && sameInstant(ready!.readyAt, second.timestamp),
    `Smoker Ready is ready at ${show(ready!.readyAt)}, not at the second reading's timestamp ` +
      second.timestamp
  );
  api.check(
    response,
    ready!.temperature === NEW_SMOKER_TARGET,
    `Smoker Ready is ready at ${show(ready!.temperature)} °F, not the readings' ${NEW_SMOKER_TARGET} °F`
  );
  return true;
}

/** Runs `simdevice --twin <args>` and returns its `count` readings; fails
 *  unless it applied cook `id` and printed the twin line and those readings. */
async function sendTagged(
  api: AcceptanceApi,
  id: string,
  args: string[],
  count: number,
  timeoutMs: number
): Promise<SentReading[]> {
  const run = await api.runSimDevice(args, { timeoutMs });
  expectSimDeviceExit0(run);
  const [twin, ...readings] = run.messages;
  if (run.unparsedLines !== 0 || readings.length !== count) {
    throw new ProofFailure(
      `simdevice printed ${run.messages.length} JSON line(s) and ${run.unparsedLines} ` +
        `other line(s) on stdout, expected the twin line and ${count} reading lines`
    );
  }
  const applied =
    isObject(twin) && isObject(twin['reported']) ? twin['reported']['activeCookId'] : undefined;
  if (applied !== id) {
    throw new ProofFailure(
      `the device applied cook ${show(applied)}, not ${id}: its readings are not tagged ` +
        'with the cook'
    );
  }
  return readings.map(reading => parseSentReading(api, reading));
}

/** Polls `GET /cooks/{cookId}` until `done` holds for it, at most `ALARM_POLL.capMs`. */
async function pollCook(
  api: AcceptanceApi,
  id: string,
  done: (response: AcceptanceResponse<Cook>) => boolean,
  what: string
): Promise<AcceptanceResponse<Cook>> {
  const deadline = clock().now() + ALARM_POLL.capMs;
  for (;;) {
    const response = await api.request<Cook>({
      method: 'GET',
      path: `/cooks/${encodeURIComponent(id)}`,
      route: '/cooks/{cookId}',
    });
    api.expectStatus(response, 200);
    if (done(response)) {
      return response;
    }
    if (clock().now() + ALARM_POLL.intervalMs > deadline) {
      throw new ProofFailure(
        `${what} within the ${ALARM_POLL.capMs / 1000} s cap; last alarms ` +
          show(response.body?.alarms),
        response
      );
    }
    await clock().sleep(ALARM_POLL.intervalMs);
  }
}

/** The cook's only Alarm, or `undefined` while it has none; fails on more
 *  than one or on one that is not Smoker out of Range at `raisedAt` and
 *  {@link OUT_OF_RANGE_SMOKER}. */
function onlyAlarm(
  api: AcceptanceApi,
  response: AcceptanceResponse<Cook>,
  raisedAt: string
): Alarm | undefined {
  const alarms = response.body?.alarms ?? [];
  if (alarms.length === 0) {
    return undefined;
  }
  api.check(response, alarms.length === 1, `the cook has ${alarms.length} Alarms, not one`);
  const alarm = alarms[0];
  api.check(
    response,
    alarm.kind === 'smokerOutOfRange',
    `the Alarm's kind is ${show(alarm.kind)}, not smokerOutOfRange`
  );
  api.check(
    response,
    sameInstant(alarm.raisedAt, raisedAt),
    `the Alarm was raised at ${show(alarm.raisedAt)}, not at the timestamp of the first reading 2 minutes into the excursion, ${raisedAt}`
  );
  api.check(
    response,
    alarm.temperature === OUT_OF_RANGE_SMOKER,
    `the Alarm is at ${show(alarm.temperature)} °F, not the readings' ${OUT_OF_RANGE_SMOKER} °F`
  );
  return alarm;
}

export default defineProofs('smoker ready', () => {
  let registered = false;
  let phoneRegistered = false;
  let cookId: string | undefined;
  let rangeSet = false;
  let changed = false;
  let second: SentReading | undefined;
  let sentAt: number | undefined;
  let readyReadableAt: number | undefined;
  let ready: Cook['smokerReady'];
  let excursionEnd: SentReading | undefined;
  let excursionSentAt: number | undefined;
  let raised: Alarm | undefined;
  let acknowledged: Alarm | undefined;
  let cleared: Alarm | undefined;

  const startedCook = (): string => {
    if (!cookId) {
      throw new Error('no cook was started by an earlier proof');
    }
    return cookId;
  };

  const putSmoker = <T extends UpdateSmokerTargetRequest | UpdateSmokerRangeRequest>(
    api: AcceptanceApi,
    id: string,
    field: 'smoker-target' | 'smoker-range',
    body: T
  ) =>
    api.request<Cook>({
      method: 'PUT',
      path: `/cooks/${encodeURIComponent(id)}/${field}`,
      route: `/cooks/{cookId}/${field}`,
      body,
    });

  return [
    {
      name: 'POST /devices/claim claims the simulated device for the owner',
      async run(api: AcceptanceApi) {
        await registerSimulatedDevice(api);
        registered = true;
      },
    },
    {
      name: 'any cook already active on the simulated device is stopped',
      async run(api: AcceptanceApi) {
        if (!registered) {
          throw new Error('the simulated device was not registered by an earlier proof');
        }
        for (const cook of await activeCooks(api)) {
          await stopCook(api, cook.id);
        }
      },
    },
    {
      name: 'POST /users/me/push-tokens registers a made-up phone token, and GET lists it by its id',
      async run(api: AcceptanceApi) {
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
        const listed = await phoneIds(api);
        api.check(
          listed.response,
          listed.ids.includes(MADE_UP_PHONE_TOKEN_ID),
          'the registered token is not listed'
        );
      },
    },
    {
      name: `POST /cooks with Smoker Target ${FIRST_SMOKER_TARGET} °F starts a cook with Smoker Ready pending: 201`,
      async run(api: AcceptanceApi) {
        const body: StartCookRequest = {
          id: randomUUID(),
          name: `Acceptance smoker ready ${api.runId}`,
          deviceId: api.simulatedDeviceId,
          smokerTarget: FIRST_SMOKER_TARGET,
          notes: 'Synthetic cook written by the live acceptance suite (smoker ready).',
        };
        const response = await api.request<Cook>({ method: 'POST', path: '/cooks', body });
        api.expectStatus(response, 201);
        api.check(response, response.body?.id === body.id, 'cook.id is not the id sent');
        cookId = body.id;
        expectHistory(api, response, [FIRST_SMOKER_TARGET]);
        expectPending(api, response, 'on a new cook');
      },
    },
    {
      name: `PUT /cooks/{cookId}/smoker-range sets the Smoker Range to ±${SMOKER_RANGE} °F: 200`,
      async run(api: AcceptanceApi) {
        const id = startedCook();
        const response = await putSmoker(api, id, 'smoker-range', { smokerRange: SMOKER_RANGE });
        api.expectStatus(response, 200);
        api.check(
          response,
          response.body?.smokerRange === SMOKER_RANGE,
          `the cook's smokerRange is ${show(response.body?.smokerRange)}, not ${SMOKER_RANGE}`
        );
        expectHistory(api, response, [FIRST_SMOKER_TARGET]);
        expectPending(api, response, 'after the range was set');
        rangeSet = true;
      },
    },
    {
      name: `PUT /cooks/{cookId}/smoker-target changes the Smoker Target to ${NEW_SMOKER_TARGET} °F and keeps the first in its history: 200`,
      async run(api: AcceptanceApi) {
        const id = startedCook();
        if (!rangeSet) {
          throw new Error('the Smoker Range was not set by an earlier proof');
        }
        const response = await putSmoker(api, id, 'smoker-target', {
          smokerTarget: NEW_SMOKER_TARGET,
        });
        api.expectStatus(response, 200);
        expectHistory(api, response, [FIRST_SMOKER_TARGET, NEW_SMOKER_TARGET]);
        api.check(
          response,
          response.body.smokerRange === SMOKER_RANGE,
          `the cook's smokerRange is ${show(response.body.smokerRange)} after the change, not ${SMOKER_RANGE}`
        );
        expectPending(api, response, 'after the Smoker Target changed');
        changed = true;
      },
    },
    {
      name: `simdevice --twin --count 2 --smoker ${NEW_SMOKER_TARGET} applies the cook and sends two readings tagged with it`,
      async run(api: AcceptanceApi) {
        const id = startedCook();
        if (!changed) {
          throw new Error('the Smoker Target was not changed by an earlier proof');
        }
        const readings = await sendTagged(api, id, SIMDEVICE_ARGS, 2, SIMDEVICE_KILL_MS);
        second = readings[1];
        sentAt = clock().now();
      },
    },
    {
      name: `GET /cooks/{cookId} shows Smoker Ready for ${NEW_SMOKER_TARGET} °F at the second reading`,
      async run(api: AcceptanceApi) {
        const id = startedCook();
        if (!second || sentAt === undefined) {
          throw new Error('no readings were sent by an earlier proof');
        }
        const deadline = clock().now() + SMOKER_READY_POLL.capMs;
        let last: AcceptanceResponse<Cook> | undefined;
        for (;;) {
          const response = await api.request<Cook>({
            method: 'GET',
            path: `/cooks/${encodeURIComponent(id)}`,
            route: '/cooks/{cookId}',
          });
          api.expectStatus(response, 200);
          last = response;
          if (readyAtSecondReading(api, response, second)) {
            expectHistory(api, response, [FIRST_SMOKER_TARGET, NEW_SMOKER_TARGET]);
            ready = response.body.smokerReady;
            readyReadableAt = clock().now();
            api.metric('smoker-ready-ms', readyReadableAt - sentAt);
            return;
          }
          if (clock().now() + SMOKER_READY_POLL.intervalMs > deadline) {
            break;
          }
          await clock().sleep(SMOKER_READY_POLL.intervalMs);
        }
        throw new ProofFailure(
          `Smoker Ready was not ready within the ${SMOKER_READY_POLL.capMs / 1000} s cap; last ` +
            `smokerReady ${show(last.body?.smokerReady)}`,
          last
        );
      },
    },
    {
      name: 'GET /users/me/push-tokens no longer lists the made-up token: Apple answered the Smoker Ready Notification BadDeviceToken',
      async run(api: AcceptanceApi) {
        if (!phoneRegistered || readyReadableAt === undefined) {
          throw new Error(
            'no phone was registered, or Smoker Ready did not fire, in an earlier proof'
          );
        }
        const deadline = clock().now() + TOKEN_GONE_POLL.capMs;
        for (;;) {
          const { ids, response } = await phoneIds(api);
          if (!ids.includes(MADE_UP_PHONE_TOKEN_ID)) {
            api.metric('smoker-ready-token-gone-ms', clock().now() - readyReadableAt);
            return;
          }
          if (clock().now() + TOKEN_GONE_POLL.intervalMs > deadline) {
            throw new ProofFailure(
              `the made-up token was still registered ${TOKEN_GONE_POLL.capMs / 1000} s after ` +
                'Smoker Ready: the Notification did not reach Apple, or Apple did not answer ' +
                'BadDeviceToken',
              response
            );
          }
          await clock().sleep(TOKEN_GONE_POLL.intervalMs);
        }
      },
    },
    {
      name: `simdevice --twin --count 6 --interval 30s --smoker ${OUT_OF_RANGE_SMOKER} keeps the Smoker out of Range for 2 minutes`,
      async run(api: AcceptanceApi) {
        const id = startedCook();
        if (ready === undefined) {
          throw new Error('Smoker Ready did not fire in an earlier proof');
        }
        const readings = await sendTagged(
          api,
          id,
          EXCURSION_ARGS,
          EXCURSION_READINGS,
          EXCURSION_KILL_MS
        );
        const first = Date.parse(readings[0].timestamp);
        excursionEnd = readings.find(r => Date.parse(r.timestamp) - first >= OUT_OF_RANGE_MS);
        if (!excursionEnd) {
          throw new ProofFailure(
            `simdevice's ${readings.length} readings span less than 2 minutes: ` +
              `${readings[0].timestamp} to ${readings[readings.length - 1].timestamp}`
          );
        }
        excursionSentAt = clock().now();
      },
    },
    {
      name: 'GET /cooks/{cookId} shows a Smoker out of Range Alarm raised 2 minutes into the excursion',
      async run(api: AcceptanceApi) {
        const id = startedCook();
        if (!excursionEnd || excursionSentAt === undefined) {
          throw new Error('no excursion was sent by an earlier proof');
        }
        const raisedAt = excursionEnd.timestamp;
        const response = await pollCook(
          api,
          id,
          r => onlyAlarm(api, r, raisedAt) !== undefined,
          'no Alarm was raised'
        );
        const alarm = onlyAlarm(api, response, raisedAt)!;
        api.check(
          response,
          alarm.acknowledgedAt === undefined && alarm.clearedAt === undefined,
          `the new Alarm is ${show(alarm)}, not open and unacknowledged`
        );
        api.metric('smoker-alarm-ms', clock().now() - excursionSentAt);
        raised = alarm;
      },
    },
    {
      name: 'POST /cooks/{cookId}/alarms/{alarmId}/acknowledge acknowledges the Alarm, which stays open: 200',
      async run(api: AcceptanceApi) {
        const id = startedCook();
        if (!raised) {
          throw new Error('no Alarm was raised in an earlier proof');
        }
        const response = await api.request<Cook>({
          method: 'POST',
          path: `/cooks/${encodeURIComponent(id)}/alarms/${encodeURIComponent(raised.id)}/acknowledge`,
          route: '/cooks/{cookId}/alarms/{alarmId}/acknowledge',
        });
        api.expectStatus(response, 200);
        const alarm = onlyAlarm(api, response, raised.raisedAt);
        api.check(
          response,
          alarm?.id === raised.id &&
            alarm.acknowledgedAt !== undefined &&
            alarm.clearedAt === undefined,
          `the Alarm is ${show(alarm)} after the acknowledge, not acknowledged and open`
        );
        acknowledged = alarm;
      },
    },
    {
      name: `simdevice --twin --count 2 --smoker ${NEW_SMOKER_TARGET} brings the Smoker back in Range, and GET /cooks/{cookId} shows the Alarm cleared at the second reading`,
      async run(api: AcceptanceApi) {
        const id = startedCook();
        if (!acknowledged) {
          throw new Error('no Alarm was acknowledged in an earlier proof');
        }
        const readings = await sendTagged(api, id, RETURN_ARGS, 2, EXCURSION_KILL_MS);
        const clearedAt = readings[1].timestamp;
        const response = await pollCook(
          api,
          id,
          r => onlyAlarm(api, r, acknowledged!.raisedAt)?.clearedAt !== undefined,
          'the Alarm was not cleared'
        );
        const alarm = onlyAlarm(api, response, acknowledged.raisedAt)!;
        api.check(
          response,
          sameInstant(alarm.clearedAt!, clearedAt),
          `the Alarm was cleared at ${show(alarm.clearedAt)}, not at the second reading's ` +
            `timestamp ${clearedAt}`
        );
        api.check(
          response,
          alarm.acknowledgedAt === acknowledged.acknowledgedAt,
          `the cleared Alarm's acknowledgedAt is ${show(alarm.acknowledgedAt)}, not ` +
            show(acknowledged.acknowledgedAt)
        );
        cleared = alarm;
      },
    },
    {
      name: 'POST /cooks/{cookId}/stop stops the cook: 200, and it keeps its Smoker Target history, Smoker Ready and Alarm',
      async run(api: AcceptanceApi) {
        const id = startedCook();
        if (ready === undefined) {
          throw new Error('Smoker Ready did not fire in an earlier proof');
        }
        if (cleared === undefined) {
          throw new Error('the Alarm was not cleared in an earlier proof');
        }
        const response = await stopCook(api, id);
        api.check(
          response,
          response.body?.status === 'completed',
          `cook.status is ${show(response.body?.status)}, not completed`
        );
        expectHistory(api, response, [FIRST_SMOKER_TARGET, NEW_SMOKER_TARGET]);
        api.check(
          response,
          JSON.stringify(response.body.smokerReady) === JSON.stringify(ready),
          `the stopped cook's smokerReady is ${show(response.body.smokerReady)}, not ${show(ready)}`
        );
        api.check(
          response,
          JSON.stringify(response.body.alarms) === JSON.stringify([cleared]),
          `the stopped cook's alarms are ${show(response.body.alarms)}, not ${show([cleared])}`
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
