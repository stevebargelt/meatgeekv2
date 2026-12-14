import { randomUUID } from 'crypto';

import type { Alarm, Cook, StartCookRequest } from '@meatgeekv2/api-interfaces';
import { poll } from '@meatgeekv2/live-proofs';

import { clock, pollClock } from '../lib/clock';
import { activeCooks, stopCook } from '../lib/notification-steps';
import type { AcceptanceApi, AcceptanceResponse } from '../lib/proof';
import { defineProofs, ProofFailure } from '../lib/proof';
import type { SentReading } from '../lib/telemetry';
import { expectSimDeviceExit0, parseSentReading, registerSimulatedDevice } from '../lib/telemetry';

/**
 * The Device Silent Alarm on dev (#297): simdevice stops during a Cook, the
 * Alarm is raised, simdevice starts again, and its Reading clears it. The
 * rule is apps/api/src/functions/cooks/active-cook/device-silent-rule.ts; the
 * 30-second timer that raises it is ../../src/functions/cooks/device-silent-alarms.ts,
 * and the Readings handler clears it when a Reading arrives.
 *
 *   1. the simulated device is registered to the Owner;
 *   2. any Cook active on it is stopped, so the device lock is free;
 *   3. `POST /cooks` is 201, with no Alarms;
 *   4. `simdevice --twin --count 1`: the device applies the Cook and sends one
 *      Reading tagged with it, then exits. simdevice is the Device, so the
 *      Device is now silent;
 *   5. `GET /cooks/{cookId}` is polled until it has an open Device Silent
 *      Alarm, with no temperature, raised at least 2 minutes after that
 *      Reading. The Device stops being Live one Live window after the Reading
 *      arrived (3 reading intervals) and the timer runs every 30 s, so this
 *      takes about 4 minutes. `METRIC device-silent-alarm-ms`: simdevice's exit
 *      to the Alarm being readable;
 *   6. `simdevice --twin --count 1` again: the Device is back, and
 *      `GET /cooks/{cookId}` is polled until the Alarm is cleared, no earlier
 *      than it was raised. `METRIC device-silent-cleared-ms`: simdevice's exit
 *      to the cleared Alarm being readable;
 *   7. `POST /cooks/{cookId}/stop` is 200 and the stopped Cook keeps the
 *      cleared Alarm;
 *   8. always, whatever failed before: no Cook is left active on the device.
 *
 * The Alarm's Notification is not proved here: the smoker-ready group proves
 * an Alarm's Notification path, and alarm-notifications.ts has unit tests.
 */

/** device-silent-rule.ts DEVICE_SILENT_MS: not Live this long raises the Alarm. */
export const DEVICE_SILENT_MS = 2 * 60 * 1000;

/** One Reading tagged with the Cook, then simdevice exits. */
export const SILENT_SIMDEVICE_ARGS = [
  '--twin',
  '--count',
  '1',
  '--interval',
  '2s',
  '--timeout',
  '60s',
];
const SIMDEVICE_KILL_MS = 120_000;

/**
 * Poll pacing for the Alarm to be raised, on the injected clock. The raise is
 * due a Live window (90 s at the default 30 s reading interval) plus 2 minutes
 * after the Reading arrived, and the timer may be 30 s late: about 4 minutes.
 * The cap leaves room for a Device set to a 60 s interval (5.5 minutes).
 */
export const RAISE_POLL: { readonly intervalMs: number; readonly capMs: number } = {
  intervalMs: 10_000,
  capMs: 420_000,
};

/** Poll pacing for the Alarm to be cleared once a Reading arrives. */
export const CLEAR_POLL: { readonly intervalMs: number; readonly capMs: number } = {
  intervalMs: 2_000,
  capMs: 90_000,
};

const show = (value: unknown) => (value === undefined ? 'absent' : JSON.stringify(value));

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Runs `simdevice --twin --count 1` and returns its Reading; fails unless it
 *  applied cook `id` and printed the twin line and that Reading. */
async function sendTaggedReading(api: AcceptanceApi, id: string): Promise<SentReading> {
  const run = await api.runSimDevice(SILENT_SIMDEVICE_ARGS, { timeoutMs: SIMDEVICE_KILL_MS });
  expectSimDeviceExit0(run);
  const [twin, ...readings] = run.messages;
  if (run.unparsedLines !== 0 || readings.length !== 1) {
    throw new ProofFailure(
      `simdevice printed ${run.messages.length} JSON line(s) and ${run.unparsedLines} ` +
        'other line(s) on stdout, expected the twin line and one reading line'
    );
  }
  const applied =
    isObject(twin) && isObject(twin['reported']) ? twin['reported']['activeCookId'] : undefined;
  if (applied !== id) {
    throw new ProofFailure(
      `the device applied cook ${show(applied)}, not ${id}: its reading is not tagged with the cook`
    );
  }
  return parseSentReading(api, readings[0]);
}

/** Polls `GET /cooks/{cookId}` until `find` finds the Alarm in it, at most `pace.capMs`. */
async function pollCook(
  api: AcceptanceApi,
  id: string,
  pace: { readonly intervalMs: number; readonly capMs: number },
  find: (response: AcceptanceResponse<Cook>) => Alarm | undefined,
  what: string
): Promise<{ response: AcceptanceResponse<Cook>; alarm: Alarm }> {
  const { response, alarm } = await poll({
    awaiting: what,
    capMs: pace.capMs,
    paceMs: pace.intervalMs,
    clock: pollClock(),
    look: async () => {
      const response = await api.request<Cook>({
        method: 'GET',
        path: `/cooks/${encodeURIComponent(id)}`,
        route: '/cooks/{cookId}',
      });
      api.expectStatus(response, 200);
      return { response, alarm: find(response) };
    },
    done: seen => seen.alarm !== undefined,
    render: seen => `last alarms ${show(seen.response.body?.alarms)}`,
    fail: (message, seen) => new ProofFailure(message, seen.response),
  });
  // `done` held, so the alarm is there; the check only narrows its type.
  if (alarm === undefined) throw new ProofFailure(what, response);
  return { response, alarm };
}

/** The cook's only Alarm, or `undefined` while it has none; fails on more
 *  than one, or on one that is not Device Silent or carries a temperature. */
function onlyDeviceSilent(
  api: AcceptanceApi,
  response: AcceptanceResponse<Cook>
): Alarm | undefined {
  const alarms = response.body?.alarms ?? [];
  if (alarms.length === 0) {
    return undefined;
  }
  api.check(response, alarms.length === 1, `the cook has ${alarms.length} Alarms, not one`);
  const alarm = alarms[0];
  api.check(
    response,
    alarm.kind === 'deviceSilent',
    `the Alarm's kind is ${show(alarm.kind)}, not deviceSilent`
  );
  api.check(
    response,
    alarm.temperature === undefined,
    `the Device Silent Alarm has temperature ${show(alarm.temperature)}: a silent Device has none`
  );
  return alarm;
}

export default defineProofs('device silent', () => {
  let registered = false;
  let cookId: string | undefined;
  let heard: SentReading | undefined;
  let silentFrom: number | undefined;
  let raised: Alarm | undefined;
  let cleared: Alarm | undefined;

  const startedCook = (): string => {
    if (!cookId) {
      throw new Error('no cook was started by an earlier proof');
    }
    return cookId;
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
      name: 'POST /cooks starts a cook with no Alarms: 201',
      async run(api: AcceptanceApi) {
        const body: StartCookRequest = {
          id: randomUUID(),
          name: `Acceptance device silent ${api.runId}`,
          deviceId: api.simulatedDeviceId,
          notes: 'Synthetic cook written by the live acceptance suite (device silent).',
        };
        const response = await api.request<Cook>({ method: 'POST', path: '/cooks', body });
        api.expectStatus(response, 201);
        api.check(response, response.body?.id === body.id, 'cook.id is not the id sent');
        cookId = body.id;
        api.check(
          response,
          (response.body.alarms ?? []).length === 0,
          `the new cook has alarms ${show(response.body.alarms)}, not none`
        );
      },
    },
    {
      name: 'simdevice --twin --count 1 applies the cook, sends one reading tagged with it and stops',
      async run(api: AcceptanceApi) {
        const id = startedCook();
        heard = await sendTaggedReading(api, id);
        silentFrom = clock().now();
      },
    },
    {
      name: 'GET /cooks/{cookId} shows a Device Silent Alarm, raised at least 2 minutes after the last reading',
      async run(api: AcceptanceApi) {
        const id = startedCook();
        if (!heard || silentFrom === undefined) {
          throw new Error('no reading was sent by an earlier proof');
        }
        const { response, alarm } = await pollCook(
          api,
          id,
          RAISE_POLL,
          r => onlyDeviceSilent(api, r),
          'no Device Silent Alarm was raised'
        );
        api.check(
          response,
          alarm.acknowledgedAt === undefined && alarm.clearedAt === undefined,
          `the new Alarm is ${show(alarm)}, not open and unacknowledged`
        );
        api.check(
          response,
          Date.parse(alarm.raisedAt) - Date.parse(heard.timestamp) >= DEVICE_SILENT_MS,
          `the Alarm was raised at ${show(alarm.raisedAt)}, less than 2 minutes after the ` +
            `last reading at ${heard.timestamp}`
        );
        api.metric('device-silent-alarm-ms', clock().now() - silentFrom);
        raised = alarm;
      },
    },
    {
      name: 'simdevice --twin --count 1 starts the Device again, and GET /cooks/{cookId} shows the Alarm cleared',
      async run(api: AcceptanceApi) {
        const id = startedCook();
        if (!raised) {
          throw new Error('no Alarm was raised in an earlier proof');
        }
        await sendTaggedReading(api, id);
        const backAt = clock().now();
        const { response, alarm } = await pollCook(
          api,
          id,
          CLEAR_POLL,
          r => {
            const found = onlyDeviceSilent(api, r);
            return found?.clearedAt === undefined ? undefined : found;
          },
          'the Device Silent Alarm was not cleared'
        );
        api.check(
          response,
          alarm.id === raised.id && alarm.raisedAt === raised.raisedAt,
          `the cleared Alarm is ${show(alarm)}, not the one raised, ${show(raised)}`
        );
        api.check(
          response,
          Date.parse(alarm.clearedAt ?? '') >= Date.parse(raised.raisedAt),
          `the Alarm was cleared at ${show(alarm.clearedAt)}, before it was raised at ${raised.raisedAt}`
        );
        api.metric('device-silent-cleared-ms', clock().now() - backAt);
        cleared = alarm;
      },
    },
    {
      name: 'POST /cooks/{cookId}/stop stops the cook: 200, and it keeps the cleared Alarm',
      async run(api: AcceptanceApi) {
        const id = startedCook();
        if (cleared === undefined) {
          throw new Error('the Alarm was not cleared in an earlier proof');
        }
        const response = await stopCook(api, id);
        api.check(
          response,
          response.body?.status === 'completed',
          `cook.status is ${show(response.body?.status)}, not completed`
        );
        api.check(
          response,
          JSON.stringify(response.body.alarms) === JSON.stringify([cleared]),
          `the stopped cook's alarms are ${show(response.body.alarms)}, not ${show([cleared])}`
        );
      },
    },
    {
      name: 'no cook is left active on the simulated device',
      // Runs whatever failed before it, so a failed run still frees the device.
      always: true,
      async run(api: AcceptanceApi) {
        if (registered) {
          for (const cook of await activeCooks(api)) {
            await stopCook(api, cook.id);
          }
        }
      },
    },
  ];
});
