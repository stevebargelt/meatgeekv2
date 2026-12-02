import { createApiClient } from './client';
import { problemFromResponse } from './problem';
import { installFetch, jsonResponse } from '../test/fakes';

describe('createApiClient', () => {
  it('is typed by the OpenAPI spec: paths and methods it does not declare fail tsc', async () => {
    const { fetchMock } = installFetch(() => jsonResponse(404, {}));
    const client = createApiClient({ baseUrl: 'https://x.test/api', getToken: async () => 't' });

    // These lines exist for `tsc` (nx run web:typecheck, and ts-jest here):
    // if the generated types ever accepted them, the @ts-expect-error
    // directives would themselves become errors.
    // @ts-expect-error '/not-in-the-spec' is not a path in libs/api-specs/spec/openapi.yaml
    await client.GET('/not-in-the-spec');
    // @ts-expect-error /devices has no DELETE operation in the spec
    await client.DELETE('/devices');
    // @ts-expect-error ClaimDeviceRequest requires claimCode
    await client.POST('/devices/claim', { body: { deviceId: 'a', name: 'b' } });

    // A path the spec does declare type-checks.
    await client.GET('/devices');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe('problemFromResponse', () => {
  it('keeps the flat error body message, code and requestId', () => {
    const body = { error: 'DEVICE_CONFLICT', message: 'taken', requestId: 'req-1' };
    expect(problemFromResponse(body, new Response(null, { status: 409 }))).toEqual({
      status: 409,
      code: 'DEVICE_CONFLICT',
      message: 'taken',
      requestId: 'req-1',
    });
  });

  it('explains a 401 with its reason', () => {
    const problem = problemFromResponse(
      { error: 'UNAUTHENTICATED', reason: 'NO_PRINCIPAL' },
      new Response(null, { status: 401 })
    );
    expect(problem.message).toContain('NO_PRINCIPAL');
  });

  // The API returns the request's trace id as X-Request-ID (#433 decision 3);
  // the body's requestId is the Functions invocation id.
  const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

  it('takes the trace id from X-Request-ID, in place of the body requestId', () => {
    const response = new Response(null, { status: 500, headers: { 'X-Request-ID': TRACE_ID } });
    const problem = problemFromResponse(
      { error: 'INTERNAL_SERVER_ERROR', message: 'boom', requestId: 'invocation-1' },
      response
    );
    expect(problem.traceId).toBe(TRACE_ID);
    expect(problem.requestId).toBeUndefined();
  });

  it('takes the trace id from a response with no body', () => {
    const response = new Response(null, { status: 503, headers: { 'X-Request-ID': TRACE_ID } });
    expect(problemFromResponse(undefined, response).traceId).toBe(TRACE_ID);
  });

  it('has no trace id when the header is absent or empty', () => {
    expect(problemFromResponse({}, new Response(null, { status: 500 })).traceId).toBeUndefined();
    const empty = new Response(null, { status: 500, headers: { 'X-Request-ID': '' } });
    expect(problemFromResponse({}, empty).traceId).toBeUndefined();
  });

  it('falls back to the HTTP status for a non-JSON body', () => {
    expect(problemFromResponse('Bad Gateway', new Response(null, { status: 502 })).message).toBe(
      'The request failed with HTTP 502.'
    );
  });
});
