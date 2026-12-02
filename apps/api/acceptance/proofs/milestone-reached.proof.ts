import { randomUUID } from 'crypto';

import type { Alarm, Cook, Milestone, StartCookRequest } from '@meatgeekv2/api-interfaces';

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
 * The Milestone rule on dev (#294, #356): a running Cook marks a Milestone of
 * one of its Cuts reached when the Cut's Food Port reads at or above it on two
 * Readings in a row (recordTargetsReached in apps/api, on its own consumer
 * group of the temperature-data event hub), sends a Notification for it to every
 * phone the Owner registered (#244), and the Owner acknowledges it, which
 * applies the Smoker Target it carries.
 *
 * simdevice's synthetic readings start Food 1 at 150 °F. The Milestone is
 * under that, so it is already met when the Cook starts, which the rule treats
 * like any other Reading. The Cook starts with no Smoker Target, so the only
 * Notification it can send is the Milestone's, and the acknowledge is the only thing
 * that can give it one.
 *
 *   1. the simulated device is registered to the Owner;
 *   2. any Cook active on it is stopped, so the device lock is free;
 *   3. #244: `POST /users/me/push-tokens` registers a made-up phone token
 *      ({@link MADE_UP_PHONE_TOKEN}), and `GET` lists it by its id;
 *   4. `POST /cooks` with one Cut on Food Port 1 and one Milestone at 140 °F
 *      carrying Smoker Target {@link MILESTONE_SMOKER_TARGET} is 201: the
 *      Milestone is pending and the Cook has no Smoker Target;
 *   5. `simdevice --twin --count 2 --interval 2s`: the device applies the Cook
 *      and sends two readings tagged with it;
 *   6. `GET /cooks/{cookId}` is polled until the Milestone is reached, at the
 *      second reading's timestamp. `METRIC milestone-reached-ms`: simdevice's
 *      exit to the reach being readable;
 *   7. #244: `GET /users/me/push-tokens` is polled until the made-up token is
 *      gone. The API sent the Milestone's Notification to it through Apple's sandbox,
 *      and only Apple answering "bad device token" deletes a token, so its
 *      going shows the Notification path works end to end: the Key Vault signing, the
 *      provider token, and the push to Apple. `METRIC alert-token-gone-ms`:
 *      the reach being readable to the token being gone;
 *   8. `POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge` is 200: the
 *      Milestone is acknowledged, keeps its `reachedAt`, and the Cook's Smoker
 *      Target is the Milestone's;
 *   9. #298 Food Probe Lost: `simdevice --twin --count 2 --interval 30s
 *      --no-food 1` sends two readings without Food 1, 30 s apart (real time:
 *      the rule counts the Readings' own timestamps);
 *  10. `GET /cooks/{cookId}` is polled until it has one open Food Probe Lost
 *      Alarm for Food Port 1 and the Cut, raised at the first reading 30 s
 *      after the first one without. `METRIC food-probe-lost-ms`: simdevice's
 *      exit to the Alarm being readable;
 *  11. `simdevice --twin --count 2 --interval 30s` sends Food 1 again on two
 *      readings, and `GET /cooks/{cookId}` is polled until the Alarm is
 *      cleared at the second one's timestamp;
 *  12. `POST /cooks/{cookId}/stop` is 200 and the stopped Cook keeps the
 *      Milestone, the Smoker Target and the cleared Alarm;
 *  13. always, whatever failed before: no Cook is left active on the device,
 *      and the made-up token is removed if it is still there.
 */

/** Poll pacing for step 6, on the injected clock (../lib/clock). */
export const MILESTONE_POLL: { readonly intervalMs: number; readonly capMs: number } = {
  intervalMs: 2_000,
  capMs: 90_000,
};

/** The Cut's Food Port, and its Milestone: under simdevice's synthetic Food 1 (from 150 °F). */
export const CUT_FOOD_PORT = 1;
export const MILESTONE_TEMPERATURE = 140;
/** °F: the Smoker Target the Milestone carries, applied on acknowledge. */
export const MILESTONE_SMOKER_TARGET = 250;

const SIMDEVICE_ARGS = ['--twin', '--count', '2', '--interval', '2s', '--timeout', '60s'];
const SIMDEVICE_KILL_MS = 120_000;

/** alarm-rule.ts FOOD_PROBE_LOST_MS: the first reading this long after the
 *  first one without the Food Port raises the Alarm. */
export const FOOD_PROBE_LOST_MS = 30 * 1000;

/** Two readings 30 s apart without the Cut's Food Port: the second raises the Alarm. */
export const NO_FOOD_ARGS = [
  '--twin',
  '--count',
  '2',
  '--interval',
  '30s',
  '--no-food',
  String(CUT_FOOD_PORT),
  '--timeout',
  '60s',
];

/** Two readings with the Food Port back: the second clears the Alarm. */
export const FOOD_BACK_ARGS = ['--twin', '--count', '2', '--interval', '30s', '--timeout', '60s'];
const FOOD_PROBE_KILL_MS = 150_000;

/** Poll pacing for the Food Probe Lost Alarm to be raised and cleared, on the injected clock. */
export const FOOD_PROBE_POLL: { readonly intervalMs: number; readonly capMs: number } = {
  intervalMs: 2_000,
  capMs: 90_000,
};

const ACKNOWLEDGE_ROUTE = '/cooks/{cookId}/milestones/{milestoneId}/acknowledge';

const show = (value: unknown) => (value === undefined ? 'absent' : JSON.stringify(value));

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The Cook's one Milestone, failing when the Cook does not have exactly the
 *  one Cut on Food 1 with that one Milestone. */
function theMilestone(
  api: AcceptanceApi,
  response: AcceptanceResponse<Cook>,
  milestoneId: string
): Milestone {
  const cuts = response.body?.cuts;
  api.check(
    response,
    Array.isArray(cuts) && cuts.length === 1 && cuts[0].foodPort === CUT_FOOD_PORT,
    `the cook's cuts are ${show(cuts)}, not one Cut on Food Port ${CUT_FOOD_PORT}`
  );
  const milestones = cuts![0].milestones;
  api.check(
    response,
    Array.isArray(milestones) && milestones.length === 1 && milestones[0].id === milestoneId,
    `the Cut's milestones are ${show(milestones)}, not the one Milestone ${milestoneId}`
  );
  return milestones[0];
}

/** Whether the Milestone is reached; fails if it is reached at another time
 *  than the second reading's, or is anything but pending or reached. */
function reachedAtSecondReading(
  api: AcceptanceApi,
  response: AcceptanceResponse<Cook>,
  milestoneId: string,
  second: SentReading
): boolean {
  const milestone = theMilestone(api, response, milestoneId);
  if (milestone.state === 'pending') {
    return false;
  }
  api.check(
    response,
    milestone.state === 'reached',
    `the Milestone is ${show(milestone.state)} before it was acknowledged`
  );
  api.check(
    response,
    milestone.reachedAt !== undefined && sameInstant(milestone.reachedAt, second.timestamp),
    `the Milestone was reached at ${show(milestone.reachedAt)}, not at the second reading's ` +
      `timestamp ${second.timestamp}`
  );
  return true;
}

/** Runs `simdevice --twin <args>` and returns its two readings; fails unless
 *  it applied cook `id` and printed the twin line and two readings. */
async function sendTwo(
  api: AcceptanceApi,
  id: string,
  args: string[],
  timeoutMs: number
): Promise<SentReading[]> {
  const run = await api.runSimDevice(args, { timeoutMs });
  expectSimDeviceExit0(run);
  const [twin, ...readings] = run.messages;
  if (run.unparsedLines !== 0 || readings.length !== 2) {
    throw new ProofFailure(
      `simdevice printed ${run.messages.length} JSON line(s) and ${run.unparsedLines} ` +
        'other line(s) on stdout, expected the twin line and 2 reading lines'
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

/** The cook's only Food Probe Lost Alarm, or `undefined` while it has none;
 *  fails on more than one or on one not for Food Port {@link CUT_FOOD_PORT},
 *  Cut `cutId` and `raisedAt`. Alarms of other kinds are not this proof's. */
function foodProbeAlarm(
  api: AcceptanceApi,
  response: AcceptanceResponse<Cook>,
  cutId: string,
  raisedAt: string
): Alarm | undefined {
  const alarms = (response.body?.alarms ?? []).filter(a => a.kind === 'foodProbeLost');
  if (alarms.length === 0) {
    return undefined;
  }
  api.check(
    response,
    alarms.length === 1,
    `the cook has ${alarms.length} Food Probe Lost Alarms, not one`
  );
  const alarm = alarms[0];
  api.check(
    response,
    alarm.foodPort === CUT_FOOD_PORT && alarm.cutId === cutId,
    `the Alarm is for Food Port ${show(alarm.foodPort)} and Cut ${show(alarm.cutId)}, not ` +
      `Food Port ${CUT_FOOD_PORT} and Cut ${cutId}`
  );
  api.check(
    response,
    sameInstant(alarm.raisedAt, raisedAt),
    `the Alarm was raised at ${show(alarm.raisedAt)}, not at the timestamp of the first ` +
      `reading 30 s after the first one without Food ${CUT_FOOD_PORT}, ${raisedAt}`
  );
  api.check(
    response,
    alarm.id === `foodProbeLost:${CUT_FOOD_PORT}:${alarm.raisedAt}`,
    `the Alarm's id is ${show(alarm.id)}`
  );
  api.check(
    response,
    alarm.temperature === undefined,
    `a Food Probe Lost Alarm has temperature ${show(alarm.temperature)}`
  );
  return alarm;
}

/** Polls `GET /cooks/{cookId}` until `done` holds for it, at most `FOOD_PROBE_POLL.capMs`. */
async function pollCook(
  api: AcceptanceApi,
  id: string,
  done: (response: AcceptanceResponse<Cook>) => boolean,
  what: string
): Promise<AcceptanceResponse<Cook>> {
  const deadline = clock().now() + FOOD_PROBE_POLL.capMs;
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
    if (clock().now() + FOOD_PROBE_POLL.intervalMs > deadline) {
      throw new ProofFailure(
        `${what} within the ${FOOD_PROBE_POLL.capMs / 1000} s cap; last alarms ` +
          show(response.body?.alarms),
        response
      );
    }
    await clock().sleep(FOOD_PROBE_POLL.intervalMs);
  }
}

export default defineProofs('milestone reached', () => {
  let registered = false;
  let phoneRegistered = false;
  let reachedReadableAt: number | undefined;
  let cookId: string | undefined;
  let milestoneId: string | undefined;
  let second: SentReading | undefined;
  let sentAt: number | undefined;
  let reached: Milestone | undefined;
  let acknowledged: Milestone | undefined;
  let cutId: string | undefined;
  let lostAt: SentReading | undefined;
  let lostSentAt: number | undefined;
  let lost: Alarm | undefined;
  let cleared: Alarm | undefined;

  const startedCook = (): { cookId: string; milestoneId: string } => {
    if (!cookId || !milestoneId) {
      throw new Error('no cook was started by an earlier proof');
    }
    return { cookId, milestoneId };
  };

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
      name: 'POST /cooks with a Cut whose Milestone is below the simulated Food 1 starts a cook with it pending: 201',
      async run(api: AcceptanceApi) {
        const milestone = randomUUID();
        const body: StartCookRequest = {
          id: randomUUID(),
          name: `Acceptance milestone ${api.runId}`,
          deviceId: api.simulatedDeviceId,
          cuts: [
            {
              id: randomUUID(),
              name: 'Acceptance cut',
              meatType: 'acceptance',
              foodPort: CUT_FOOD_PORT,
              milestones: [
                {
                  id: milestone,
                  temperature: MILESTONE_TEMPERATURE,
                  action: 'wrap',
                  smokerTarget: MILESTONE_SMOKER_TARGET,
                },
              ],
            },
          ],
          notes: 'Synthetic cook written by the live acceptance suite (milestone reached).',
        };
        const response = await api.request<Cook>({ method: 'POST', path: '/cooks', body });
        api.expectStatus(response, 201);
        api.check(response, response.body?.id === body.id, 'cook.id is not the id sent');
        const started = theMilestone(api, response, milestone);
        api.check(
          response,
          started.state === 'pending' && started.reachedAt === undefined,
          `a new cook's Milestone is ${show(started.state)} with reachedAt ${show(started.reachedAt)}`
        );
        api.check(
          response,
          started.smokerTarget === MILESTONE_SMOKER_TARGET,
          `the Milestone's smokerTarget is ${show(started.smokerTarget)}, not ${MILESTONE_SMOKER_TARGET}`
        );
        api.check(
          response,
          response.body.smokerTarget === undefined,
          `a cook started without one has smokerTarget ${show(response.body.smokerTarget)}`
        );
        cookId = body.id;
        milestoneId = milestone;
        cutId = body.cuts![0].id;
      },
    },
    {
      name: 'simdevice --twin --count 2 applies the cook and sends two readings tagged with it',
      async run(api: AcceptanceApi) {
        const { cookId: id } = startedCook();
        const run = await api.runSimDevice(SIMDEVICE_ARGS, { timeoutMs: SIMDEVICE_KILL_MS });
        expectSimDeviceExit0(run);
        const [twin, ...readings] = run.messages;
        if (run.unparsedLines !== 0 || readings.length !== 2) {
          throw new ProofFailure(
            `simdevice printed ${run.messages.length} JSON line(s) and ${run.unparsedLines} ` +
              'other line(s) on stdout, expected the twin line and 2 reading lines'
          );
        }
        const applied =
          isObject(twin) && isObject(twin['reported'])
            ? twin['reported']['activeCookId']
            : undefined;
        if (applied !== id) {
          throw new ProofFailure(
            `the device applied cook ${show(applied)}, not ${id}: its readings are not tagged ` +
              'with the cook'
          );
        }
        parseSentReading(api, readings[0]);
        second = parseSentReading(api, readings[1]);
        sentAt = clock().now();
      },
    },
    {
      name: "GET /cooks/{cookId} shows the Cut's Milestone reached at the second reading",
      async run(api: AcceptanceApi) {
        const { cookId: id, milestoneId: milestone } = startedCook();
        if (!second || sentAt === undefined) {
          throw new Error('no readings were sent by an earlier proof');
        }
        const deadline = clock().now() + MILESTONE_POLL.capMs;
        let last: AcceptanceResponse<Cook> | undefined;
        for (;;) {
          const response = await api.request<Cook>({
            method: 'GET',
            path: `/cooks/${encodeURIComponent(id)}`,
            route: '/cooks/{cookId}',
          });
          api.expectStatus(response, 200);
          last = response;
          if (reachedAtSecondReading(api, response, milestone, second)) {
            reached = theMilestone(api, response, milestone);
            reachedReadableAt = clock().now();
            api.metric('milestone-reached-ms', reachedReadableAt - sentAt);
            return;
          }
          if (clock().now() + MILESTONE_POLL.intervalMs > deadline) {
            break;
          }
          await clock().sleep(MILESTONE_POLL.intervalMs);
        }
        throw new ProofFailure(
          `the Milestone was not reached within the ${MILESTONE_POLL.capMs / 1000} s cap; last ` +
            `cuts ${show(last.body?.cuts)}`,
          last
        );
      },
    },
    {
      name: 'GET /users/me/push-tokens no longer lists the made-up token: Apple answered the Notification BadDeviceToken',
      async run(api: AcceptanceApi) {
        if (!phoneRegistered || reachedReadableAt === undefined) {
          throw new Error(
            'no phone was registered, or the Milestone was not reached, in an earlier proof'
          );
        }
        const deadline = clock().now() + TOKEN_GONE_POLL.capMs;
        for (;;) {
          const { ids, response } = await phoneIds(api);
          if (!ids.includes(MADE_UP_PHONE_TOKEN_ID)) {
            api.metric('alert-token-gone-ms', clock().now() - reachedReadableAt);
            return;
          }
          if (clock().now() + TOKEN_GONE_POLL.intervalMs > deadline) {
            throw new ProofFailure(
              `the made-up token was still registered ${TOKEN_GONE_POLL.capMs / 1000} s after the ` +
                'Milestone was reached: the Notification did not reach Apple, or Apple did not answer ' +
                'BadDeviceToken',
              response
            );
          }
          await clock().sleep(TOKEN_GONE_POLL.intervalMs);
        }
      },
    },
    {
      name: 'POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge acknowledges it and applies its Smoker Target: 200',
      async run(api: AcceptanceApi) {
        const { cookId: id, milestoneId: milestone } = startedCook();
        if (reached === undefined) {
          throw new Error('the Milestone was not reached in an earlier proof');
        }
        const response = await api.request<Cook>({
          method: 'POST',
          path: `/cooks/${encodeURIComponent(id)}/milestones/${encodeURIComponent(milestone)}/acknowledge`,
          route: ACKNOWLEDGE_ROUTE,
        });
        api.expectStatus(response, 200);
        const after = theMilestone(api, response, milestone);
        api.check(
          response,
          after.state === 'acknowledged' && after.acknowledgedAt !== undefined,
          `the Milestone is ${show(after.state)} with acknowledgedAt ${show(after.acknowledgedAt)}`
        );
        api.check(
          response,
          after.reachedAt === reached.reachedAt,
          `the acknowledged Milestone has reachedAt ${show(after.reachedAt)}, not ${show(reached.reachedAt)}`
        );
        api.check(
          response,
          response.body.smokerTarget === MILESTONE_SMOKER_TARGET,
          `the cook's smokerTarget is ${show(response.body.smokerTarget)}, not the Milestone's ` +
            `${MILESTONE_SMOKER_TARGET}`
        );
        acknowledged = after;
      },
    },
    {
      name: `simdevice --twin --count 2 --interval 30s --no-food ${CUT_FOOD_PORT} sends two readings without the Cut's Food Port, 30 s apart`,
      async run(api: AcceptanceApi) {
        const { cookId: id } = startedCook();
        if (acknowledged === undefined) {
          throw new Error('the Milestone was not acknowledged in an earlier proof');
        }
        const readings = await sendTwo(api, id, NO_FOOD_ARGS, FOOD_PROBE_KILL_MS);
        const first = Date.parse(readings[0].timestamp);
        lostAt = readings.find(r => Date.parse(r.timestamp) - first >= FOOD_PROBE_LOST_MS);
        if (!lostAt) {
          throw new ProofFailure(
            `simdevice's readings span less than 30 s: ${readings[0].timestamp} to ` +
              readings[1].timestamp
          );
        }
        lostSentAt = clock().now();
      },
    },
    {
      name: `GET /cooks/{cookId} shows a Food Probe Lost Alarm for Food Port ${CUT_FOOD_PORT} and the Cut, raised 30 s after the first reading without it`,
      async run(api: AcceptanceApi) {
        const { cookId: id } = startedCook();
        if (!lostAt || lostSentAt === undefined || !cutId) {
          throw new Error('no readings without the Food Port were sent by an earlier proof');
        }
        const raisedAt = lostAt.timestamp;
        const cut = cutId;
        const response = await pollCook(
          api,
          id,
          r => foodProbeAlarm(api, r, cut, raisedAt) !== undefined,
          'no Food Probe Lost Alarm was raised'
        );
        const alarm = foodProbeAlarm(api, response, cut, raisedAt)!;
        api.check(
          response,
          alarm.clearedAt === undefined && alarm.acknowledgedAt === undefined,
          `the new Alarm has clearedAt ${show(alarm.clearedAt)} and acknowledgedAt ` +
            show(alarm.acknowledgedAt)
        );
        api.metric('food-probe-lost-ms', clock().now() - lostSentAt);
        lost = alarm;
      },
    },
    {
      name: `simdevice --twin --count 2 --interval 30s sends Food ${CUT_FOOD_PORT} again, and GET /cooks/{cookId} shows the Alarm cleared at the second reading`,
      async run(api: AcceptanceApi) {
        const { cookId: id } = startedCook();
        if (lost === undefined || !cutId) {
          throw new Error('no Food Probe Lost Alarm was raised in an earlier proof');
        }
        const readings = await sendTwo(api, id, FOOD_BACK_ARGS, FOOD_PROBE_KILL_MS);
        const clearedAt = readings[1].timestamp;
        const cut = cutId;
        const raisedAt = lost.raisedAt;
        const response = await pollCook(
          api,
          id,
          r => foodProbeAlarm(api, r, cut, raisedAt)?.clearedAt !== undefined,
          'the Food Probe Lost Alarm was not cleared'
        );
        const alarm = foodProbeAlarm(api, response, cut, raisedAt)!;
        api.check(
          response,
          sameInstant(alarm.clearedAt!, clearedAt),
          `the Alarm was cleared at ${show(alarm.clearedAt)}, not at the second reading's ` +
            `timestamp ${clearedAt}`
        );
        cleared = alarm;
      },
    },
    {
      name: 'POST /cooks/{cookId}/stop stops the cook: 200, and it keeps its acknowledged Milestone, Smoker Target and cleared Alarm',
      async run(api: AcceptanceApi) {
        const { cookId: id, milestoneId: milestone } = startedCook();
        if (acknowledged === undefined || cleared === undefined) {
          throw new Error(
            'the Milestone was not acknowledged, or the Alarm not cleared, in an earlier proof'
          );
        }
        const response = await stopCook(api, id);
        api.check(
          response,
          response.body?.status === 'completed',
          `cook.status is ${show(response.body?.status)}, not completed`
        );
        const kept = theMilestone(api, response, milestone);
        api.check(
          response,
          JSON.stringify(kept) === JSON.stringify(acknowledged),
          `the stopped cook's Milestone is ${show(kept)}, not ${show(acknowledged)}`
        );
        api.check(
          response,
          response.body.smokerTarget === MILESTONE_SMOKER_TARGET,
          `the stopped cook's smokerTarget is ${show(response.body.smokerTarget)}, not ` +
            `${MILESTONE_SMOKER_TARGET}`
        );
        const alarms = (response.body.alarms ?? []).filter(a => a.kind === 'foodProbeLost');
        api.check(
          response,
          alarms.length === 1 && JSON.stringify(alarms[0]) === JSON.stringify(cleared),
          `the stopped cook's Food Probe Lost Alarms are ${show(alarms)}, not ${show([cleared])}`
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
