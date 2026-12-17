import { createApiClient } from './client';
import { problemFromError } from './problem';
import {
  boundedFetch,
  isSafeToRepeat,
  NoAnswerError,
  REQUEST_TIME_LIMIT_MS,
  RETRIES_WHEN_SAFE,
} from './request-policy';
import { installFetch, jsonResponse } from '../test/fakes';

const BASE = 'https://x.test/api';

/** A fetch whose first `drops` calls never answer; later calls answer `answer`. */
function droppingFetch(drops: number, answer: () => Response = () => jsonResponse(200, [])) {
  const calls: { request: Request; signal: AbortSignal | undefined; body: string }[] = [];
  const fetch = jest.fn(async (request: Request, init?: RequestInit) => {
    calls.push({ request, signal: init?.signal ?? undefined, body: await request.text() });
    if (calls.length <= drops) {
      return new Promise<Response>(() => undefined);
    }
    return answer();
  });
  return { fetch, calls };
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('the request policy', () => {
  it('is a time limit well under 60 s and one retry', () => {
    expect(REQUEST_TIME_LIMIT_MS).toBe(20_000);
    expect(RETRIES_WHEN_SAFE).toBe(1);
  });

  it.each([
    ['GET', '/devices', true],
    ['PUT', '/cooks/c1/targets', true],
    ['DELETE', '/devices/d1', true],
    ['POST', '/devices/claim', true],
    ['POST', '/cooks', false],
    ['POST', '/negotiate', false],
    ['PATCH', '/devices/d1', false],
    ['PATCH', '/devices/claim', false],
  ])('%s %s safe to repeat: %s', (method, path, safe) => {
    expect(isSafeToRepeat(new Request(`${BASE}${path}`, { method }))).toBe(safe);
  });
});

describe('boundedFetch', () => {
  it('sends a safe request with no answer once more, and returns the second answer', async () => {
    const { fetch, calls } = droppingFetch(1);
    const onRetry = jest.fn();
    const pending = boundedFetch({ fetch, onRetry })(new Request(`${BASE}/devices`));

    await jest.advanceTimersByTimeAsync(REQUEST_TIME_LIMIT_MS - 1);
    expect(calls).toHaveLength(1);
    expect(onRetry).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);

    const response = await pending;
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[0].signal?.aborted).toBe(true);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('sends the retry with credentials, so the browser opens a new connection for it (#1043)', async () => {
    const inits: (RequestInit | undefined)[] = [];
    const { fetch: dropping } = droppingFetch(1);
    const fetch = jest.fn((request: Request, init?: RequestInit) => {
      inits.push(init);
      return dropping(request, init);
    });
    const pending = boundedFetch({ fetch, onRetry: () => undefined })(
      new Request(`${BASE}/devices`)
    );

    await jest.advanceTimersByTimeAsync(REQUEST_TIME_LIMIT_MS);
    await pending;

    expect(inits.map(i => i?.credentials)).toEqual([undefined, 'include']);
  });

  it('fails with NoAnswerError when the retry gets no answer either', async () => {
    const { fetch, calls } = droppingFetch(2);
    const pending = boundedFetch({ fetch, onRetry: () => undefined })(
      new Request(`${BASE}/devices`)
    );
    const failed = expect(pending).rejects.toBeInstanceOf(NoAnswerError);

    await jest.advanceTimersByTimeAsync(2 * REQUEST_TIME_LIMIT_MS);
    await failed;
    await expect(pending).rejects.toHaveProperty('name', 'NoAnswerError');
    expect(calls).toHaveLength(2);
  });

  it('sends a claim with its body twice when the first gets no answer', async () => {
    const { fetch, calls } = droppingFetch(1, () => jsonResponse(200, { id: 'd1' }));
    const body = JSON.stringify({ deviceId: 'd1', claimCode: 'ABCD', name: 'Box' });
    const pending = boundedFetch({ fetch, onRetry: () => undefined })(
      new Request(`${BASE}/devices/claim`, { method: 'POST', body })
    );

    await jest.advanceTimersByTimeAsync(REQUEST_TIME_LIMIT_MS);
    expect((await pending).status).toBe(200);
    expect(calls.map(c => c.body)).toEqual([body, body]);
  });

  it('sends a POST that creates something once, and fails when it gets no answer', async () => {
    const { fetch, calls } = droppingFetch(1);
    const onRetry = jest.fn();
    const pending = boundedFetch({ fetch, onRetry })(
      new Request(`${BASE}/cooks`, { method: 'POST', body: '{}' })
    );
    const failed = expect(pending).rejects.toBeInstanceOf(NoAnswerError);

    await jest.advanceTimersByTimeAsync(REQUEST_TIME_LIMIT_MS);
    await failed;
    expect(calls).toHaveLength(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('throws a fast network failure as it came, with no retry', async () => {
    const failure = new TypeError('Failed to fetch');
    const fetch = jest.fn(async () => {
      throw failure;
    });
    await expect(boundedFetch({ fetch })(new Request(`${BASE}/devices`))).rejects.toBe(failure);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('never retries an HTTP error status: that is an answer', async () => {
    const fetch = jest.fn(async () => jsonResponse(503, { error: 'X' }));
    const response = await boundedFetch({ fetch })(new Request(`${BASE}/devices`));
    expect(response.status).toBe(503);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('never retries a request the caller aborted', async () => {
    const { fetch, calls } = droppingFetch(5);
    const caller = new AbortController();
    const pending = boundedFetch({ fetch, onRetry: () => undefined })(
      new Request(`${BASE}/devices`, { signal: caller.signal })
    );
    const reason = new Error('left the page');
    const failed = expect(pending).rejects.toBe(reason);
    await jest.advanceTimersByTimeAsync(0);
    caller.abort(reason);
    await failed;
    expect(calls).toHaveLength(1);
  });

  it('settles a request its caller aborted before sending, even when fetch ignores the signal', async () => {
    const fetch = jest.fn(() => new Promise<Response>(() => undefined));
    const caller = new AbortController();
    const reason = new Error('left the page');
    caller.abort(reason);
    const pending = boundedFetch({ fetch, onRetry: () => undefined })(
      new Request(`${BASE}/devices`, { signal: caller.signal })
    );
    const failed = expect(pending).rejects.toBe(reason);
    await jest.advanceTimersByTimeAsync(0);
    await failed;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('createApiClient with the policy', () => {
  it('retries a GET with no answer once, then fails with the app’s normal error', async () => {
    const { fetchMock } = installFetch(() => new Promise<Response>(() => undefined));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = createApiClient({ baseUrl: BASE, getToken: async () => 't' });

    const pending = client.GET('/devices');
    const failed = pending.then(
      () => undefined,
      (e: unknown) => e
    );
    await jest.advanceTimersByTimeAsync(2 * REQUEST_TIME_LIMIT_MS);
    const error = await failed;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(problemFromError(error).message).toBe(
      'The MeatGeek API did not answer within 20 seconds. Try again.'
    );
    expect(warn).toHaveBeenCalledWith(
      'MeatGeek API: GET /api/devices got no answer; sending it once more'
    );
    warn.mockRestore();
  });

  it('sends the Authorization header on the retry too', async () => {
    let n = 0;
    const { requests } = installFetch(() => {
      n++;
      return n === 1 ? new Promise<Response>(() => undefined) : jsonResponse(200, []);
    });
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = createApiClient({ baseUrl: BASE, getToken: async () => 'tok' });

    const pending = client.GET('/devices');
    await jest.advanceTimersByTimeAsync(REQUEST_TIME_LIMIT_MS);
    const { response } = await pending;

    expect(response.status).toBe(200);
    expect(requests.map(r => r.headers.get('Authorization'))).toEqual(['Bearer tok', 'Bearer tok']);
  });
});
