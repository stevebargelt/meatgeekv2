import type { TemperatureHistoryResponse, TemperatureReading } from '@meatgeekv2/api-interfaces';

import type { AcceptanceApi, AcceptanceResponse } from '../lib/proof';
import { expectErrorCode, expectNoSystemProperties } from '../lib/checks';
import { clock } from '../lib/clock';
import { defineProofs, ProofFailure } from '../lib/proof';
import type { SentReading } from '../lib/telemetry';
import { registerSimulatedDevice, sameInstant, sendOneReading } from '../lib/telemetry';

/**
 * HAR-44 (MG-79, the live criterion) — a reading sent to IoT Hub the way the Pi
 * sends it comes back through the API in its mapped contract shape, and the run
 * records how long that took.
 *
 *   1. the standing simulated device (`api.simulatedDeviceId`) is registered to
 *      the caller: `201`, or `409 DEVICE_CONFLICT` and then `GET /devices/{id}`
 *      `200` (that route answers `404` for a device someone else owns);
 *   2. `simdevice --count 1` sends one reading through IoT Hub, as that device,
 *      using data-pusher's own payload and property code (the runner starts it
 *      and hands it the credential; this file never sees it);
 *   3. `GET /temperatures/current/{deviceId}` is polled until it returns that
 *      reading, matched on its body `timestamp` as an instant, then `METRIC roundtrip-ms` is
 *      printed: send acknowledgement (`sentAt`) to that `200`;
 *   4. `GET /temperatures/history` from `sentAt − 5 min` (the window is on the
 *      hub's enqueued time, never before the send) holds the same reading,
 *      paged by continuation token (HAR-75).
 *
 * Readings are not cleaned up: they expire on the temperatures container TTL.
 */

/** Poll pacing for step 3, on the injected clock (../lib/clock). */
export const ROUNDTRIP_POLL: { readonly intervalMs: number; readonly capMs: number } = {
  intervalMs: 1_000,
  capMs: 120_000,
};

/** How far before `sentAt` the history window opens. */
const HISTORY_LOOKBACK_MS = 5 * 60 * 1000;

/** Fail unless `value` is the sent reading in its contract shape. */
function expectSentReading(
  api: AcceptanceApi,
  response: AcceptanceResponse,
  value: unknown,
  deviceId: string
): void {
  const reading = value as Partial<TemperatureReading>;
  api.check(
    response,
    reading.deviceId === deviceId,
    `reading.deviceId is ${JSON.stringify(reading.deviceId)}, not ${deviceId}`
  );
  api.check(
    response,
    typeof reading.smokerTemp === 'number' && Number.isFinite(reading.smokerTemp),
    `reading.smokerTemp is ${JSON.stringify(reading.smokerTemp)}, not a number`
  );
  expectNoSystemProperties(api, response);
}

export default defineProofs('telemetry round-trip', () => {
  let registered = false;
  let sent: SentReading | undefined;

  const sentReading = (): SentReading => {
    if (!sent) {
      throw new Error('no reading was sent by an earlier proof');
    }
    return sent;
  };

  return [
    {
      name: 'POST /devices/claim claims the simulated device for the caller',
      async run(api: AcceptanceApi) {
        await registerSimulatedDevice(api);
        registered = true;
      },
    },
    {
      name: 'simdevice --count 1 sends one reading through IoT Hub',
      async run(api: AcceptanceApi) {
        if (!registered) {
          throw new Error('the simulated device was not registered by an earlier proof');
        }
        sent = await sendOneReading(api);
      },
    },
    {
      name: 'GET /temperatures/current/{deviceId} returns the sent reading',
      async run(api: AcceptanceApi) {
        const { timestamp, sentAt } = sentReading();
        const deviceId = api.simulatedDeviceId;
        const deadline = clock().now() + ROUNDTRIP_POLL.capMs;
        let last: AcceptanceResponse<Partial<TemperatureReading>> | undefined;

        for (;;) {
          const response = await api.request<Partial<TemperatureReading>>({
            method: 'GET',
            path: `/temperatures/current/${encodeURIComponent(deviceId)}`,
            route: '/temperatures/current/{deviceId}',
          });
          const arrivedAt = clock().now();
          last = response;
          if (response.status === 200 && sameInstant(response.body?.timestamp, timestamp)) {
            expectSentReading(api, response, response.body, deviceId);
            api.metric('roundtrip-ms', arrivedAt - Date.parse(sentAt));
            return;
          }
          // Not routed yet (404 NO_READINGS) or an older reading: keep polling.
          // Anything else is a failure now.
          if (response.status === 404) {
            expectErrorCode(api, response, 'NO_READINGS');
          } else {
            api.expectStatus(response, 200);
          }
          if (arrivedAt + ROUNDTRIP_POLL.intervalMs > deadline) {
            break;
          }
          await clock().sleep(ROUNDTRIP_POLL.intervalMs);
        }

        const seen = last.status === 200 ? last.body?.timestamp : undefined;
        throw new ProofFailure(
          `the reading sent at ${sentAt} (timestamp ${timestamp}) was not readable within the ` +
            `${ROUNDTRIP_POLL.capMs / 1000} s cap; last status ${last.status}, ` +
            `last timestamp seen ${seen === undefined ? 'none' : JSON.stringify(seen)}`,
          last
        );
      },
    },
    {
      name: 'GET /temperatures/history holds the sent reading',
      async run(api: AcceptanceApi) {
        const { timestamp, sentAt } = sentReading();
        const deviceId = api.simulatedDeviceId;
        const startTime = new Date(Date.parse(sentAt) - HISTORY_LOOKBACK_MS).toISOString();
        let read = 0;
        let continuationToken: string | undefined;

        for (;;) {
          const response = await api.request<TemperatureHistoryResponse>({
            method: 'GET',
            path:
              `/temperatures/history?deviceId=${encodeURIComponent(deviceId)}` +
              `&startTime=${encodeURIComponent(startTime)}` +
              (continuationToken !== undefined
                ? `&continuationToken=${encodeURIComponent(continuationToken)}`
                : ''),
            route: '/temperatures/history',
          });
          api.expectStatus(response, 200);
          const readings = response.body?.readings;
          api.check(response, Array.isArray(readings), 'body.readings is not an array');
          const match = readings.find(reading => sameInstant(reading?.timestamp, timestamp));
          if (match) {
            expectSentReading(api, response, match, deviceId);
            return;
          }
          read += readings.length;
          if (response.body.hasMore !== true) {
            throw new ProofFailure(
              `no reading with timestamp ${timestamp} in the ${read} reading(s) since ${startTime}`,
              response
            );
          }
          // HAR-75: the next page resumes from the token, never an offset.
          api.check(
            response,
            typeof response.body.continuationToken === 'string' &&
              response.body.continuationToken.length > 0,
            'hasMore is true without a continuationToken'
          );
          continuationToken = response.body.continuationToken;
        }
      },
    },
  ];
});
