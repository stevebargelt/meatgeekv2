import { randomUUID } from 'crypto';

import type {
  Cook,
  StartCookRequest,
  TemperatureHistoryResponse,
  TemperatureReading,
} from '@meatgeekv2/api-interfaces';
import { pollFor } from '@meatgeekv2/live-proofs';

import { expectErrorCode } from '../lib/checks';
import { clock, pollClock } from '../lib/clock';
import { activeCooks, stopCook } from '../lib/notification-steps';
import type { AcceptanceApi, AcceptanceResponse, SimDeviceRun } from '../lib/proof';
import { defineProofs, ProofFailure } from '../lib/proof';
import { expectSimDeviceExit0, parseSentReading, registerSimulatedDevice } from '../lib/telemetry';

/**
 * #688 (owner checks 428.2 and 428.3 on #645) — `GET /temperatures/history
 * ?cookId=` on dev: which Readings belong to a Cook, and what the page costs.
 *
 * #588 made `cookId` select the Readings of the Cook's Device enqueued within
 * `[startTime, endTime)`, never the `cookId` a Device stamps on a Reading
 * (get-history.ts): that tag is missing for the seconds before the Device
 * applies the Cook, and stale after a stop until it hears of it. This group
 * sends both kinds on the standing simulated device and reads the Cook back:
 *
 *   1. the simulated device is claimed for the Owner;
 *   2. any Cook active on it is stopped, so the device lock is free;
 *   3. `simdevice --count {@link WINDOW.untaggedCount} --interval 1s` (no
 *      `--twin`: its Readings carry no `cookId`) is started, and once
 *      `GET /temperatures/current/{deviceId}` shows one of its Readings,
 *      `POST /cooks` starts the Cook while it keeps sending, about a minute
 *      more. A Reading sent before the start and one at least
 *      {@link WINDOW.minCookMs} after it must be among those it printed;
 *   4. `simdevice --twin --count {@link WINDOW.taggedCount} --interval 1s`
 *      applies the Cook from the twin and stamps it on every Reading, the ones
 *      after the stop too: once the current Reading is one of them,
 *      `POST /cooks/{cookId}/stop` stops the Cook while it keeps sending. At
 *      least {@link WINDOW.afterStopMin} of its Readings must be stamped at or
 *      after `endTime`;
 *   5. `GET /temperatures/current/{deviceId}` is polled until it shows the
 *      last Reading step 4 sent, so every Reading is readable;
 *   6. `window membership`: `GET /temperatures/history?deviceId=<sim>
 *      &cookId=<cook>&limit=1000` is one page (no `hasMore`). Its first Reading
 *      has no `cookId` and is stamped within {@link START_BOUND} of
 *      `startTime`; every one is stamped before `endTime` (so the last is, and
 *      none sent after the stop is in it); every one is a Reading steps 3 and
 *      4 sent; and every Reading they sent stamped more than
 *      {@link INSIDE_MARGIN_MS} inside the window is in it. Prints `METRIC
 *      history-ru-cookid`, the page's `x-meatgeek-request-charge`, and
 *      `history-readings-cookid`, its Reading count;
 *   7. `cookId page cost` (#718): `GET /temperatures/history?deviceId=<sim>
 *      &startTime=<startTime>&endTime=<endTime>&limit=1000`, the same window
 *      asked by time without `cookId`, is one page of as many Readings as
 *      step 6's; prints its charge as `METRIC history-ru-cookid-baseline`.
 *      Step 6's charge is at most this one + {@link COST_SLACK_RU}: the
 *      Cook's point read adds about 1 RU, and the `cookId` filter keeps the
 *      page query on the (`deviceId`, enqueued time) composite index (#588).
 *      Not telemetry-volume's `history-ru-first-page`: that page holds 1000
 *      Readings, this one a minute and a half's, and Cosmos charges by what a
 *      query reads and returns;
 *   8. always: no Cook is left active on the simulated device.
 *
 * Why the first Reading may be stamped a little BEFORE `startTime`: the window
 * is on the hub's enqueued time, and a Reading's `timestamp` is the Device's,
 * taken when its send starts, a few hundred ms before the hub enqueues it.
 * The last Reading has no such slack: its stamp is before its enqueued time,
 * which is before `endTime`.
 */

/** The two runs' sizes and the polls' pacing (on the injected clock). */
export const WINDOW = {
  /** Step 3: about a minute and a half of untagged Readings, 1 s apart: the
   *  connect, the wait for the first to be readable, then the Cook. */
  untaggedCount: 90,
  /** Step 4: tagged Readings, 1 s apart, enough to outlast the wait for the
   *  first to be readable and leave a few after the stop. */
  taggedCount: 30,
  /** Step 3: the Cook must have run at least this long on step 3's Readings. */
  minCookMs: 45_000,
  /** Step 4: this many Readings must be stamped at or after `endTime`. */
  afterStopMin: 3,
  pollIntervalMs: 1_000,
  /** Steps 3 and 4: how long to wait for the run's first Reading to be readable. */
  sendingCapMs: 60_000,
  /** Step 5: how long to wait for the last Reading to be readable. */
  drainCapMs: 120_000,
};

/** Step 6: the first Reading's `timestamp` may be this far before or after the
 *  Cook's `startTime` (see the file comment for why before). */
const START_BOUND = { beforeMs: 1_000, afterMs: 2_000 };

/** Step 6: every Reading the group sent stamped at least this far inside
 *  `[startTime, endTime)` must be in the page. The margin covers the gap
 *  between a Reading's stamp and the hub's enqueued time at either end. */
const INSIDE_MARGIN_MS = 2_000;

/** Step 7: the `cookId` page may cost this many RU more than the same window
 *  without `cookId` (the Cook's point read is about 1). */
const COST_SLACK_RU = 2;

const SIMDEVICE_SLACK_MS = 120_000;

/** One Reading simdevice printed: its stamp, in epoch ms. */
function stampsOf(api: AcceptanceApi, messages: readonly unknown[]): number[] {
  return messages.map(message => Date.parse(parseSentReading(api, message).timestamp));
}

/** Fail unless the run exited 0 and printed `count` readings (after a twin
 *  line, with `--twin`) and nothing else. */
function expectReadings(run: SimDeviceRun, count: number, twinLine: boolean): readonly unknown[] {
  expectSimDeviceExit0(run);
  const expected = count + (twinLine ? 1 : 0);
  if (run.messages.length !== expected || run.unparsedLines > 0) {
    throw new ProofFailure(
      `simdevice printed ${run.messages.length} JSON line(s) and ${run.unparsedLines} other ` +
        `line(s) on stdout, expected ${expected} JSON lines`
    );
  }
  return twinLine ? run.messages.slice(1) : run.messages;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The cook a `simdevice --twin` run's first line (`{ event: 'twin', … }`)
 *  says it applied, or undefined when the line is not a twin line. */
function appliedCookOf(line: unknown): unknown {
  if (typeof line !== 'object' || line === null || !('event' in line) || line.event !== 'twin') {
    return undefined;
  }
  if (!('reported' in line) || typeof line.reported !== 'object' || line.reported === null) {
    return undefined;
  }
  return 'activeCookId' in line.reported ? line.reported.activeCookId : undefined;
}

export default defineProofs('history cookId', () => {
  let deviceReady = false;
  let cook: Cook | undefined;
  /** Step 4's Cook, stopped, and its `endTime`. */
  let stopped: (Cook & { readonly endTime: string }) | undefined;
  /** Every Reading steps 3 and 4 sent, in epoch ms; step 4's on their own. */
  let untagged: number[] = [];
  let tagged: number[] = [];
  let drained = false;
  /** Step 6's page: its charge and Reading count, once its checks passed. */
  let cookIdPage: { readonly charge: number; readonly readings: number } | undefined;

  const currentReading = (api: AcceptanceApi) =>
    api.request<TemperatureReading>({
      method: 'GET',
      path: `/temperatures/current/${encodeURIComponent(api.simulatedDeviceId)}`,
      route: '/temperatures/current/{deviceId}',
    });

  /**
   * Poll the current Reading until `shows` holds for it, for at most `capMs`,
   * or until `ended()` (the run sending them has exited). Returns whether it
   * held, and the last response.
   */
  const pollCurrent = async (
    api: AcceptanceApi,
    shows: (reading: TemperatureReading) => boolean,
    capMs: number,
    ended: () => boolean = () => false
  ): Promise<{ held: boolean; last: AcceptanceResponse<TemperatureReading> }> => {
    const outcome = await pollFor({
      awaiting: 'the current Reading did not show what was awaited',
      capMs,
      paceMs: WINDOW.pollIntervalMs,
      clock: pollClock(),
      look: async () => {
        const last = await currentReading(api);
        if (last.status === 404) {
          expectErrorCode(api, last, 'NO_READINGS');
          return { held: false, last };
        }
        api.expectStatus(last, 200);
        return { held: shows(last.body), last };
      },
      // A run that has exited sends nothing more: stop looking.
      done: seen => seen.held || ended(),
    });
    return outcome.done ? outcome.value : { held: false, last: outcome.last.last };
  };

  /** Start simdevice and keep a flag of whether it has exited. */
  const startRun = (api: AcceptanceApi, args: readonly string[], count: number) => {
    let ended = false;
    const running = api
      .runSimDevice(args, {
        timeoutMs: count * WINDOW.pollIntervalMs * 1.5 + SIMDEVICE_SLACK_MS,
      })
      .finally(() => {
        ended = true;
      });
    return { running, ended: () => ended };
  };

  /**
   * Do `work` while `run` sends, then wait for the run, whether `work`
   * returned or threw: one simdevice per device at a time, so no run outlives
   * its step into the cleanup or the next group.
   */
  const alongside = async <T>(
    run: ReturnType<typeof startRun>,
    work: () => Promise<T>
  ): Promise<{ result: T; finished: SimDeviceRun }> => {
    let result: T;
    try {
      result = await work();
    } catch (error) {
      // The step's own failure is the one to report, not the run's.
      await run.running.catch(() => undefined);
      throw error;
    }
    return { result, finished: await run.running };
  };

  const startedCook = (): Cook => {
    if (!cook) {
      throw new Error('no Cook was started by an earlier proof');
    }
    return cook;
  };

  return [
    {
      name: 'POST /devices/claim claims the simulated device for the caller',
      async run(api: AcceptanceApi) {
        await registerSimulatedDevice(api);
        deviceReady = true;
      },
    },
    {
      name: 'no Cook is active on the simulated device',
      async run(api: AcceptanceApi) {
        if (!deviceReady) {
          throw new Error('the simulated device was not claimed by an earlier proof');
        }
        for (const active of await activeCooks(api)) {
          await stopCook(api, active.id);
        }
      },
    },
    {
      name: 'POST /cooks starts a Cook while simdevice sends untagged Readings, for about a minute',
      async run(api: AcceptanceApi) {
        const launched = clock().now();
        const run = startRun(
          api,
          ['--count', String(WINDOW.untaggedCount), '--interval', '1s'],
          WINDOW.untaggedCount
        );
        const started: StartCookRequest = {
          id: randomUUID(),
          name: `acceptance history cookId ${api.runId}`,
          deviceId: api.simulatedDeviceId,
        };
        // Started or not, the run is waited for (alongside).
        const {
          result: { sending, response },
          finished,
        } = await alongside(run, async () => {
          const sending = await pollCurrent(
            api,
            reading => Date.parse(reading.timestamp) >= launched,
            WINDOW.sendingCapMs,
            run.ended
          );
          const response = sending.held
            ? await api.request<Cook>({ method: 'POST', path: '/cooks', body: started })
            : undefined;
          return { sending, response };
        });
        if (!response) {
          expectSimDeviceExit0(finished);
          throw new ProofFailure(
            `the current reading is ${sending.last.status === 200 ? JSON.stringify(sending.last.body?.timestamp) : 'none'}, ` +
              `not one simdevice sent since ${iso(launched)}`,
            sending.last
          );
        }
        api.expectStatus(response, 201);
        api.check(
          response,
          response.body.id === started.id && response.body.status === 'active',
          `the started cook is ${response.body.id} (${response.body.status}), not ${started.id} (active)`
        );
        cook = response.body;
        untagged = stampsOf(api, expectReadings(finished, WINDOW.untaggedCount, false));
        const startMs = Date.parse(cook.startTime);
        if (!untagged.some(stamp => stamp < startMs)) {
          throw new ProofFailure(
            `simdevice sent nothing before the Cook started at ${cook.startTime}`
          );
        }
        if (!untagged.some(stamp => stamp >= startMs + WINDOW.minCookMs)) {
          throw new ProofFailure(
            `simdevice's last Reading (${iso(Math.max(...untagged))}) is less than ` +
              `${WINDOW.minCookMs / 1000} s after the Cook started at ${cook.startTime}`
          );
        }
      },
    },
    {
      name: 'POST /cooks/{cookId}/stop stops the Cook while simdevice --twin still sends Readings tagged with it',
      async run(api: AcceptanceApi) {
        const active = startedCook();
        const launched = clock().now();
        const run = startRun(
          api,
          ['--twin', '--count', String(WINDOW.taggedCount), '--interval', '1s', '--timeout', '60s'],
          WINDOW.taggedCount
        );
        const {
          result: { sending, response },
          finished,
        } = await alongside(run, async () => {
          const sending = await pollCurrent(
            api,
            reading => Date.parse(reading.timestamp) >= launched && reading.cookId === active.id,
            WINDOW.sendingCapMs,
            run.ended
          );
          // Stopped whether or not the tagged Readings showed: no Cook is left
          // running on the twin (step 8 would stop it too).
          const response = await stopCook(api, active.id);
          return { sending, response };
        });
        const endTime = response.body?.endTime;
        api.check(
          response,
          response.body?.status === 'completed' && typeof endTime === 'string',
          `the stopped cook is ${response.body?.status} with endTime ${endTime}, ` +
            'expected completed with an endTime'
        );
        stopped = { ...response.body, endTime };
        if (!sending.held) {
          expectSimDeviceExit0(finished);
          throw new ProofFailure(
            `the current reading is ${sending.last.status === 200 ? JSON.stringify(sending.last.body) : 'none'}, ` +
              `not one tagged ${active.id} that simdevice sent since ${iso(launched)}`,
            sending.last
          );
        }
        const readings = expectReadings(finished, WINDOW.taggedCount, true);
        const applied = appliedCookOf(finished.messages[0]);
        if (applied !== active.id) {
          throw new ProofFailure(
            `simdevice applied cook ${JSON.stringify(applied)}, not ${active.id}`
          );
        }
        tagged = stampsOf(api, readings);
        const endMs = Date.parse(stopped.endTime);
        const after = tagged.filter(stamp => stamp >= endMs).length;
        if (after < WINDOW.afterStopMin) {
          throw new ProofFailure(
            `simdevice sent ${after} Reading(s) tagged ${active.id} at or after the stop ` +
              `(${stopped.endTime}), expected at least ${WINDOW.afterStopMin}`
          );
        }
      },
    },
    {
      name: 'GET /temperatures/current/{deviceId} shows the last Reading sent',
      async run(api: AcceptanceApi) {
        if (tagged.length === 0) {
          throw new Error('no tagged Readings were sent by an earlier proof');
        }
        const lastMs = Math.max(...tagged);
        const shown = await pollCurrent(
          api,
          reading => Date.parse(reading.timestamp) >= lastMs,
          WINDOW.drainCapMs
        );
        if (!shown.held) {
          throw new ProofFailure(
            `the current reading is ${shown.last.status === 200 ? JSON.stringify(shown.last.body?.timestamp) : 'none'}, ` +
              `before the last one sent (${iso(lastMs)}), after the ${WINDOW.drainCapMs / 1000} s cap`,
            shown.last
          );
        }
        drained = true;
      },
    },
    {
      name: 'window membership',
      async run(api: AcceptanceApi) {
        if (!drained || !stopped) {
          throw new Error('the Readings were not sent and readable by an earlier proof');
        }
        const query = new URLSearchParams({
          deviceId: api.simulatedDeviceId,
          cookId: stopped.id,
          limit: '1000',
        });
        const response = await api.request<TemperatureHistoryResponse>({
          method: 'GET',
          path: `/temperatures/history?${query.toString()}`,
          route: '/temperatures/history',
        });
        api.expectStatus(response, 200);
        // The runner already failed a response without a numeric charge.
        const charge = response.requestCharge ?? NaN;
        api.metric('history-ru-cookid', charge);
        const { readings } = response.body;
        api.check(response, Array.isArray(readings), 'body.readings is not an array');
        api.metric('history-readings-cookid', readings.length);
        api.check(
          response,
          response.body.hasMore === false,
          `the page has more (hasMore ${String(response.body.hasMore)}): expected one page`
        );
        api.check(response, readings.length > 0, 'the Cook has no Readings');
        const startMs = Date.parse(stopped.startTime);
        const endMs = Date.parse(stopped.endTime);
        const first = readings[0];
        const firstMs = Date.parse(first.timestamp);
        api.check(
          response,
          firstMs >= startMs - START_BOUND.beforeMs && firstMs <= startMs + START_BOUND.afterMs,
          `the first Reading is stamped ${first.timestamp}, not within ` +
            `-${START_BOUND.beforeMs / 1000} s/+${START_BOUND.afterMs / 1000} s of startTime ${stopped.startTime}`
        );
        api.check(
          response,
          first.cookId === undefined,
          `the first Reading carries cookId ${first.cookId}; expected one sent untagged`
        );
        // Every Reading, not only the last: the check holds whatever order the
        // page is in, and so covers "no Reading sent after the stop".
        const late = readings.filter(r => Date.parse(r.timestamp) >= endMs);
        api.check(
          response,
          late.length === 0,
          `${late.length} Reading(s) in the page are not before endTime ${stopped.endTime}, ` +
            `the first stamped ${late[0]?.timestamp}`
        );
        const sent = new Set([...untagged, ...tagged]);
        api.check(
          response,
          readings.every(r => sent.has(Date.parse(r.timestamp))),
          "the Cook's page holds a Reading this group did not send"
        );
        // And none is missing: a page cut short (one Reading, the first
        // minute) would pass every check above.
        const held = new Set(readings.map(r => Date.parse(r.timestamp)));
        const missing = [...untagged, ...tagged].filter(
          stamp =>
            stamp >= startMs + INSIDE_MARGIN_MS &&
            stamp < endMs - INSIDE_MARGIN_MS &&
            !held.has(stamp)
        );
        api.check(
          response,
          missing.length === 0,
          `${missing.length} Reading(s) sent well inside the Cook's window are not in its page` +
            (missing.length > 0 ? `, the first stamped ${iso(missing[0])}` : '')
        );
        cookIdPage = { charge, readings: readings.length };
      },
    },
    {
      name: `cookId page cost: at most ${COST_SLACK_RU} RU over the same window without cookId`,
      async run(api: AcceptanceApi) {
        if (!cookIdPage || !stopped) {
          throw new Error("the Cook's page was not read by an earlier proof");
        }
        const query = new URLSearchParams({
          deviceId: api.simulatedDeviceId,
          startTime: stopped.startTime,
          endTime: stopped.endTime,
          limit: '1000',
        });
        const response = await api.request<TemperatureHistoryResponse>({
          method: 'GET',
          path: `/temperatures/history?${query.toString()}`,
          route: '/temperatures/history',
        });
        api.expectStatus(response, 200);
        const baseline = response.requestCharge ?? NaN;
        api.metric('history-ru-cookid-baseline', baseline);
        const { readings } = response.body;
        api.check(response, Array.isArray(readings), 'body.readings is not an array');
        api.check(
          response,
          response.body.hasMore === false && readings.length === cookIdPage.readings,
          `the window without cookId holds ${readings.length} Reading(s), the cookId page ` +
            `${cookIdPage.readings}: not the same page (hasMore ${String(response.body.hasMore)})`
        );
        api.check(
          response,
          cookIdPage.charge <= baseline + COST_SLACK_RU,
          `history-ru-cookid ${cookIdPage.charge} is more than history-ru-cookid-baseline ` +
            `${baseline} + ${COST_SLACK_RU} RU: the cookId filter costs more than the Cook's point read`
        );
      },
    },
    {
      name: 'no Cook is left active on the simulated device',
      always: true,
      async run(api: AcceptanceApi) {
        if (!deviceReady) {
          return;
        }
        for (const active of await activeCooks(api)) {
          await stopCook(api, active.id);
        }
      },
    },
  ];
});
