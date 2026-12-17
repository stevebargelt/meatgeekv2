import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ApiProvider } from '../api/api-context';
import type { ApiClient, Cook } from '../api/client';
import { BRISKET_BOX, OFFSET, deferred, makeCook } from '../test/fakes';
import { InteractionRedirectError } from '../auth/token';
import { devicesForLabels, useActiveCooks, useDeviceList, type DeviceList } from './use-devices';

/** What openapi-fetch's GET resolves to: `data` on a 2xx, `error` otherwise. */
type Answer = { data?: unknown; error?: unknown; response: Response };

/**
 * An ApiClient whose every GET gets `answer` (a stand-in for openapi-fetch's
 * client, so a test can swap the client while an answer is outstanding).
 */
function clientAnswering(answer: () => Promise<Answer>): ApiClient {
  return { GET: jest.fn(answer) } as unknown as ApiClient;
}

const ok = (data: unknown): Promise<Answer> =>
  Promise.resolve({ data, response: new Response(null, { status: 200 }) });

/** Renders `hook` under an ApiProvider whose client the test can swap with `use`. */
function renderWithClient<T>(hook: () => T, first: ApiClient) {
  let client = first;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ApiProvider client={client}>{children}</ApiProvider>
  );
  const rendered = renderHook(hook, { wrapper });
  return {
    ...rendered,
    use(next: ApiClient) {
      client = next;
      rendered.rerender();
    },
  };
}

/** Settles a late answer and lets every reaction to it run. */
async function land(settle: () => void, promise: Promise<unknown>) {
  await act(async () => {
    settle();
    await promise.catch(() => undefined);
  });
}

describe('useDeviceList', () => {
  it('reads GET /devices: loading, then the devices', async () => {
    const { result } = renderWithClient(
      useDeviceList,
      clientAnswering(() => ok({ devices: [OFFSET] }))
    );
    expect(result.current).toEqual({ status: 'loading' });
    await waitFor(() => expect(result.current).toEqual({ status: 'loaded', devices: [OFFSET] }));
  });

  it('is an error when GET /devices cannot reach the API', async () => {
    const { result } = renderWithClient(
      useDeviceList,
      clientAnswering(() => Promise.reject(new TypeError('Failed to fetch')))
    );
    await waitFor(() => expect(result.current.status).toBe('error'));
  });

  it.each([
    [
      'answers',
      (late: ReturnType<typeof deferred<Answer>>) => () =>
        late.resolve({
          data: { devices: [BRISKET_BOX] },
          response: new Response(null, { status: 200 }),
        }),
    ],
    [
      'fails',
      (late: ReturnType<typeof deferred<Answer>>) => () =>
        late.reject(new TypeError('Failed to fetch')),
    ],
  ] as const)(
    'asks the new client when the client changes, and ignores the old one when it %s late',
    async (_, settle) => {
      const late = deferred<Answer>();
      const { result, use } = renderWithClient(
        useDeviceList,
        clientAnswering(() => late.promise)
      );

      use(clientAnswering(() => ok({ devices: [OFFSET] })));
      await waitFor(() => expect(result.current).toEqual({ status: 'loaded', devices: [OFFSET] }));

      await land(settle(late), late.promise);
      expect(result.current).toEqual({ status: 'loaded', devices: [OFFSET] });
    }
  );
});

describe('devicesForLabels', () => {
  it('is undefined while loading, the devices once read, and empty when they could not be', () => {
    expect(devicesForLabels({ status: 'loading' })).toBeUndefined();
    expect(devicesForLabels({ status: 'loaded', devices: [OFFSET] })).toEqual([OFFSET]);
    const failed: DeviceList = {
      status: 'error',
      problem: { status: 500, code: 'INTERNAL_SERVER_ERROR', message: 'boom' },
    };
    expect(devicesForLabels(failed)).toEqual([]);
  });
});

describe('useActiveCooks', () => {
  const cooking = (cooks: Cook[], hasMore = false) => ok({ cooks, limit: 100, hasMore });
  const onBrisketBox = makeCook({ deviceId: BRISKET_BOX.id });

  it('asks for the active cooks, one largest page, and gives them by device', async () => {
    const client = clientAnswering(() => cooking([onBrisketBox]));
    const { result } = renderWithClient(useActiveCooks, client);
    expect(result.current).toEqual({ status: 'loading' });
    await waitFor(() =>
      expect(result.current).toEqual({
        status: 'read',
        byDevice: new Map([[BRISKET_BOX.id, onBrisketBox]]),
      })
    );
    expect(client.GET).toHaveBeenCalledWith('/cooks', {
      params: { query: { status: 'active', limit: 100 } },
    });
  });

  it('is incomplete when the API reports more pages: a Device not on the page may be busy', async () => {
    const { result } = renderWithClient(
      useActiveCooks,
      clientAnswering(() => cooking([onBrisketBox], true))
    );
    await waitFor(() => expect(result.current).toEqual({ status: 'incomplete' }));
  });

  it('hands the caller the Problem when the API answers an error', async () => {
    const { result } = renderWithClient(
      useActiveCooks,
      clientAnswering(() =>
        Promise.resolve({
          error: { error: 'INTERNAL_SERVER_ERROR', message: 'boom', requestId: 'req-x' },
          response: new Response(null, { status: 500 }),
        })
      )
    );
    await waitFor(() =>
      expect(result.current).toEqual({
        status: 'failed',
        problem: {
          status: 500,
          code: 'INTERNAL_SERVER_ERROR',
          message: 'boom',
          requestId: 'req-x',
        },
      })
    );
  });

  it('hands the caller the Problem when it cannot reach the API', async () => {
    const { result } = renderWithClient(
      useActiveCooks,
      clientAnswering(() => Promise.reject(new TypeError('Failed to fetch')))
    );
    await waitFor(() =>
      expect(result.current).toEqual({ status: 'failed', problem: { message: 'Failed to fetch' } })
    );
  });

  it('hands the caller a redirecting Problem when the page leaves for sign-in', async () => {
    const { result } = renderWithClient(
      useActiveCooks,
      clientAnswering(() => Promise.reject(new InteractionRedirectError()))
    );
    await waitFor(() =>
      expect(result.current).toEqual({
        status: 'failed',
        problem: {
          message: 'Your session needs you to sign in again. Redirecting to Microsoft…',
          redirecting: true,
        },
      })
    );
  });

  it.each([
    [
      'answers',
      (late: ReturnType<typeof deferred<Answer>>) => () =>
        late.resolve({
          data: { cooks: [onBrisketBox], limit: 100, hasMore: false },
          response: new Response(null, { status: 200 }),
        }),
    ],
    [
      'fails',
      (late: ReturnType<typeof deferred<Answer>>) => () =>
        late.reject(new TypeError('Failed to fetch')),
    ],
  ] as const)(
    'asks the new client when the client changes, and ignores the old one when it %s late',
    async (_, settle) => {
      const late = deferred<Answer>();
      const { result, use } = renderWithClient(
        useActiveCooks,
        clientAnswering(() => late.promise)
      );

      use(clientAnswering(() => cooking([])));
      const none = { status: 'read', byDevice: new Map() };
      await waitFor(() => expect(result.current).toEqual(none));

      await land(settle(late), late.promise);
      expect(result.current).toEqual(none);
    }
  );
});
