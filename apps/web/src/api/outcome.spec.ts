import { InteractionRedirectError } from '../auth/token';
import {
  BRISKET_BOX,
  TEST_CONFIG,
  errorResponse,
  installFetch,
  jsonResponse,
  makeCook,
} from '../test/fakes';
import { createTestClient } from '../test/render';
import { createApiClient } from './client';
import { callApi, callList, type DeviceAction } from './outcome';

// The API returns the request's trace id as X-Request-ID (#433 decision 3);
// the body's requestId is the Functions invocation id.
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

/** Every call goes through the real openapi-fetch client; `answer` is what fetch returns. */
function answering(answer: () => Response | Promise<Response>) {
  installFetch(answer);
  return createTestClient();
}

describe('callApi: success is the operation’s 2xx', () => {
  it('200: the data and the response', async () => {
    const api = answering(() => jsonResponse(200, BRISKET_BOX));

    const outcome = await callApi(() =>
      api.GET('/devices/{id}', { params: { path: { id: BRISKET_BOX.id } } })
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.data).toEqual(BRISKET_BOX);
    expect(outcome.response.status).toBe(200);
  });

  it('201: the created resource', async () => {
    const cook = makeCook();
    const api = answering(() => jsonResponse(201, cook));

    const outcome = await callApi(() =>
      api.POST('/cooks', { body: { id: cook.id, deviceId: BRISKET_BOX.id, name: cook.name } })
    );

    expect(outcome).toMatchObject({ ok: true, data: cook });
  });

  it('204: ok, with no data', async () => {
    const api = answering(() => new Response(null, { status: 204 }));

    const outcome = await callApi(() =>
      api.DELETE('/devices/{id}', { params: { path: { id: BRISKET_BOX.id } } })
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // Typed `undefined`: a 204 has no body to read.
    const data: undefined = outcome.data;
    expect(data).toBeUndefined();
    expect(outcome.response.status).toBe(204);
  });
});

describe('callApi: refusals come from the error code', () => {
  /** The API's own message, which a refusal with no words of MeatGeek's keeps. */
  const API_SAYS = 'what the API said';
  const twinFailed = () =>
    errorResponse(503, 'DEVICE_TWIN_UPDATE_FAILED', 'twin update failed', 'inv-503');

  it.each([
    [404, 'NOT_FOUND', 'notFound', API_SAYS],
    [404, 'DEVICE_NOT_FOUND', 'notFound', API_SAYS],
    [404, 'USER_NOT_FOUND', 'notFound', API_SAYS],
    [404, 'RECIPE_NOT_FOUND', 'notFound', API_SAYS],
    [409, 'COOK_ACTIVE', 'cookActive', 'Stop the active cook on this device before releasing it.'],
    [
      409,
      'COOK_NOT_ACTIVE',
      'cookNotActive',
      'This cook has ended, so it can no longer be changed.',
    ],
    [
      403,
      'CLAIM_REFUSED',
      'claimRefused',
      "That code doesn't match this device, or it has expired or been used. " +
        'Run the setup command on the device again to get a fresh code.',
    ],
    [409, 'DEVICE_CONFLICT', 'deviceConflict', 'You already have a device with that name.'],
    [400, 'VALIDATION_ERROR', 'validation', API_SAYS],
  ])('%i %s is %s, worded "%s"', async (status, code, kind, words) => {
    const api = answering(() => errorResponse(status, code, API_SAYS, 'inv-1'));
    // An action changes only the device-twin refusal's words, never these.
    const outcome = await callApi(() => api.GET('/devices'), { action: 'releaseDevice' });

    expect(outcome).toEqual({
      ok: false,
      problem: {
        status,
        code,
        message: words,
        requestId: 'inv-1',
        refusal: { kind },
      },
    });
  });

  it('409 COOK_ALREADY_ACTIVE carries the active Cook’s id', async () => {
    const api = answering(() =>
      jsonResponse(409, {
        error: 'COOK_ALREADY_ACTIVE',
        message: 'Device already has an active cook',
        requestId: 'inv-409',
        activeCookId: 'cook-9',
      })
    );

    const outcome = await callApi(() => api.GET('/devices'));

    expect(outcome).toEqual({
      ok: false,
      problem: {
        status: 409,
        code: 'COOK_ALREADY_ACTIVE',
        message: 'Device already has an active cook',
        requestId: 'inv-409',
        refusal: { kind: 'cookAlreadyActive', activeCookId: 'cook-9' },
      },
    });
  });

  it.each([[{ activeCookId: '' }], [{ activeCookId: 7 }], [{}]])(
    '409 COOK_ALREADY_ACTIVE with no usable activeCookId (%j) has none',
    async extra => {
      const api = answering(() =>
        jsonResponse(409, { error: 'COOK_ALREADY_ACTIVE', message: 'm', requestId: 'r', ...extra })
      );

      const outcome = await callApi(() => api.GET('/devices'));

      expect(!outcome.ok && outcome.problem.refusal).toEqual({
        kind: 'cookAlreadyActive',
        activeCookId: undefined,
      });
    }
  );

  it.each<[DeviceAction, string]>([
    [
      'startCook',
      'The cook was saved, but the device was not told about it. Retry to tell the device.',
    ],
    ['stopCook', 'The cook was stopped, but the device was not told. Retry to tell the device.'],
    ['claimDevice', 'MeatGeek could not reach the device to finish claiming it. Retry.'],
    [
      'releaseDevice',
      'MeatGeek could not reach the device, so it is still yours. Retry to release it.',
    ],
  ])('503 DEVICE_TWIN_UPDATE_FAILED on %s says "%s"', async (action, words) => {
    const api = answering(twinFailed);

    const outcome = await callApi(() => api.GET('/devices'), { action });

    expect(outcome).toEqual({
      ok: false,
      problem: {
        status: 503,
        code: 'DEVICE_TWIN_UPDATE_FAILED',
        message: words,
        requestId: 'inv-503',
        refusal: { kind: 'deviceTwinFailed' },
      },
    });
  });

  it('503 DEVICE_TWIN_UPDATE_FAILED with no action keeps the API’s message', async () => {
    const api = answering(twinFailed);

    const outcome = await callApi(() => api.GET('/devices'));

    expect(!outcome.ok && outcome.problem).toMatchObject({
      message: 'twin update failed',
      refusal: { kind: 'deviceTwinFailed' },
    });
  });

  it('a code the table does not know stays a plain Problem with the API’s words', async () => {
    const api = answering(() => errorResponse(429, 'RATE_LIMITED', 'Slow down', 'inv-429'));

    const outcome = await callApi(() => api.GET('/devices'), { action: 'claimDevice' });

    expect(outcome).toEqual({
      ok: false,
      problem: { status: 429, code: 'RATE_LIMITED', message: 'Slow down', requestId: 'inv-429' },
    });
  });

  it('a code that is a property of every object is still not a refusal', async () => {
    const api = answering(() => errorResponse(500, 'toString', 'odd', 'r'));

    const outcome = await callApi(() => api.GET('/devices'));

    expect(!outcome.ok && outcome.problem.refusal).toBeUndefined();
  });

  it('a 503 with no code is not "busy": the server’s message and trace id', async () => {
    const api = answering(
      () =>
        new Response(JSON.stringify({ message: 'Service Unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json', 'X-Request-ID': TRACE_ID },
        })
    );

    const outcome = await callApi(() => api.GET('/devices'), { action: 'releaseDevice' });

    expect(outcome).toEqual({
      ok: false,
      problem: { status: 503, code: undefined, message: 'Service Unavailable', traceId: TRACE_ID },
    });
  });

  it('a non-JSON error body falls back to the HTTP status', async () => {
    const api = answering(
      () =>
        new Response('<html>Bad Gateway</html>', {
          status: 502,
          headers: { 'Content-Type': 'text/html' },
        })
    );

    const outcome = await callApi(() => api.GET('/devices'));

    expect(outcome).toEqual({
      ok: false,
      problem: {
        status: 502,
        code: undefined,
        message: 'The request failed with HTTP 502.',
        requestId: undefined,
      },
    });
  });

  it('a 401 is explained with its reason', async () => {
    const api = answering(() =>
      jsonResponse(401, { error: 'UNAUTHENTICATED', reason: 'NO_PRINCIPAL', requestId: 'r' })
    );

    const outcome = await callApi(() => api.GET('/devices'));

    expect(!outcome.ok && outcome.problem.message).toBe(
      'You are not authorized (NO_PRINCIPAL). Try signing out and in again.'
    );
  });
});

describe('callApi: the id a User quotes', () => {
  it('takes the trace id from X-Request-ID, in place of the body’s requestId', async () => {
    const api = answering(
      () =>
        new Response(
          JSON.stringify({ error: 'INTERNAL_SERVER_ERROR', message: 'boom', requestId: 'inv-1' }),
          {
            status: 500,
            headers: { 'Content-Type': 'application/json', 'X-Request-ID': TRACE_ID },
          }
        )
    );

    const outcome = await callApi(() => api.GET('/devices'));

    expect(!outcome.ok && outcome.problem).toEqual({
      status: 500,
      code: 'INTERNAL_SERVER_ERROR',
      message: 'boom',
      traceId: TRACE_ID,
    });
  });

  it('takes the trace id from a response with no body', async () => {
    const api = answering(
      () => new Response(null, { status: 503, headers: { 'X-Request-ID': TRACE_ID } })
    );

    const outcome = await callApi(() => api.GET('/devices'));

    expect(!outcome.ok && outcome.problem.traceId).toBe(TRACE_ID);
  });

  it('a failure with Content-Length 0 (openapi-fetch leaves error undefined) is still a failure', async () => {
    const api = answering(
      () => new Response(null, { status: 503, headers: { 'Content-Length': '0' } })
    );

    const outcome = await callApi(() => api.GET('/devices'));

    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.problem.status).toBe(503);
  });

  it('keeps the body’s requestId when the header is absent or empty', async () => {
    const absentOrEmpty: Record<string, string>[] = [{}, { 'X-Request-ID': '' }];
    for (const headers of absentOrEmpty) {
      const api = answering(
        () =>
          new Response(JSON.stringify({ error: 'INTERNAL_SERVER_ERROR', requestId: 'inv-2' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...headers },
          })
      );

      const outcome = await callApi(() => api.GET('/devices'));

      expect(!outcome.ok && outcome.problem).toEqual({
        status: 500,
        code: 'INTERNAL_SERVER_ERROR',
        message: 'The request failed with HTTP 500.',
        requestId: 'inv-2',
      });
    }
  });
});

describe('callApi: a throw becomes a Problem', () => {
  it('a network failure', async () => {
    const api = answering(() => {
      throw new TypeError('Failed to fetch');
    });

    const outcome = await callApi(() => api.GET('/devices'));

    expect(outcome).toEqual({ ok: false, problem: { message: 'Failed to fetch' } });
  });

  it('the page leaving for sign-in is a redirecting Problem', async () => {
    installFetch(() => jsonResponse(200, { devices: [] }));
    const api = createApiClient({
      baseUrl: TEST_CONFIG.apiBaseUrl,
      getToken: () => Promise.reject(new InteractionRedirectError()),
    });

    const outcome = await callApi(() => api.GET('/devices'));

    expect(outcome).toEqual({
      ok: false,
      problem: {
        message: 'Your session needs you to sign in again. Redirecting to Microsoft…',
        redirecting: true,
      },
    });
  });
});

describe('callList: a list read in one page is every item, or incomplete', () => {
  const onBrisketBox = makeCook({ deviceId: BRISKET_BOX.id });
  const activeCooks = (api: ReturnType<typeof answering>) =>
    callList(
      () => api.GET('/cooks', { params: { query: { status: 'active', limit: 100 } } }),
      page => page.cooks
    );

  it('hasMore false: every item', async () => {
    const api = answering(() =>
      jsonResponse(200, { cooks: [onBrisketBox], limit: 100, hasMore: false })
    );

    const outcome = await activeCooks(api);

    expect(outcome).toMatchObject({ ok: true, data: { complete: true, items: [onBrisketBox] } });
  });

  it('hasMore true: incomplete, with no items to mistake for the whole list', async () => {
    // A later page may hold the item a caller looks for, so the first page is
    // not offered as the list: a Device not on it may still be busy.
    const api = answering(() =>
      jsonResponse(200, {
        cooks: [onBrisketBox],
        limit: 100,
        hasMore: true,
        continuationToken: 'next',
      })
    );

    const outcome = await activeCooks(api);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.data).toEqual({ complete: false });
  });

  it('a failure is the same Problem callApi gives', async () => {
    const api = answering(() => errorResponse(500, 'INTERNAL_SERVER_ERROR', 'boom', 'inv-1'));

    const outcome = await activeCooks(api);

    expect(outcome).toEqual({
      ok: false,
      problem: { status: 500, code: 'INTERNAL_SERVER_ERROR', message: 'boom', requestId: 'inv-1' },
    });
  });
});
