import { randomBytes } from 'crypto';

import type { AcceptanceApi, AcceptanceResponse } from '../lib/proof';
import { defineProofs } from '../lib/proof';

/**
 * #686 (#645 owner checks 433.4 and 433.5): the deployed API's `X-Request-ID`
 * is the trace id of the request's trace (#433 decision 3), for a signed-in
 * caller's request.
 *
 * 1. `GET /devices` with `traceparent: 00-<new id>-<parent>-01` answers with
 *    `X-Request-ID` equal to that id.
 * 2. The same request without a `traceparent` answers with a new 32-hex id:
 *    not the one step 1 sent.
 * 3. With a new id and flags `-00` (not sampled), `X-Request-ID` is still that
 *    id: the host continues the trace whether or not it records it.
 *
 * Steps 1 and 3 print their id as `METRIC traceparent-sampled-id` and
 * `METRIC traceparent-unsampled-id`. App Insights is not queried here: after
 * the run, `union requests, dependencies, traces | where operation_Id ==
 * "<id>"` must find the sampled request with its Cosmos dependencies, and no
 * API-worker dependency rows for the unsampled one.
 */

/** The parent span id every request names; only the trace id matters. */
export const PARENT_SPAN_ID = '00f067aa0ba902b7';

const TRACE_ID = /^[0-9a-f]{32}$/;

/** A new random W3C trace id: 32 lowercase hex, not all zeros. */
function newTraceId(): string {
  for (;;) {
    const id = randomBytes(16).toString('hex');
    if (!/^0+$/.test(id)) return id;
  }
}

async function listDevices(
  api: AcceptanceApi,
  traceparent: string | undefined
): Promise<{ response: AcceptanceResponse; requestId: string | null }> {
  const response = await api.request({
    method: 'GET',
    path: '/devices',
    ...(traceparent === undefined ? {} : { headers: { traceparent } }),
  });
  api.expectStatus(response, 200);
  return { response, requestId: response.headers.get('X-Request-ID') };
}

export default defineProofs('traceparent', () => {
  let sampledId: string | undefined;

  /** Send `GET /devices` with a new trace id and `flags`; fail unless the
   *  response's X-Request-ID is that id. Resolves to the id. */
  const continued = async (api: AcceptanceApi, flags: '01' | '00'): Promise<string> => {
    const id = newTraceId();
    const { response, requestId } = await listDevices(api, `00-${id}-${PARENT_SPAN_ID}-${flags}`);
    api.check(
      response,
      requestId === id,
      `X-Request-ID ${String(requestId)} is not the trace id sent, ${id}`
    );
    return id;
  };

  return [
    {
      name: 'X-Request-ID is the sampled trace id',
      async run(api: AcceptanceApi) {
        sampledId = await continued(api, '01');
        api.metric('traceparent-sampled-id', sampledId);
      },
    },
    {
      name: 'X-Request-ID without a traceparent is a new trace id',
      async run(api: AcceptanceApi) {
        const { response, requestId } = await listDevices(api, undefined);
        api.check(
          response,
          requestId !== null && TRACE_ID.test(requestId),
          `X-Request-ID ${String(requestId)} is not a 32-hex trace id`
        );
        api.check(
          response,
          requestId !== sampledId,
          `X-Request-ID ${requestId} is the trace id the sampled request sent`
        );
      },
    },
    {
      name: 'X-Request-ID is the unsampled trace id',
      async run(api: AcceptanceApi) {
        api.metric('traceparent-unsampled-id', await continued(api, '00'));
      },
    },
  ];
});
