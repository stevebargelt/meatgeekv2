import type { TokenCredential } from '@azure/identity';

import type { FetchLike, ForwarderDeps } from './otlp-forwarder';

// The module is loaded inside each test (beforeEach), not when this file loads:
// StrykerJS credits a module-level constant (the token scope) only to the tests
// that load its module, so loaded at file load no test here would run against
// its mutants.
let subject: typeof import('./otlp-forwarder');
beforeEach(() => {
  jest.isolateModules(() => {
    subject = require('./otlp-forwarder');
  });
});
const forwardOtlp = (endpoint: string, body: Uint8Array, deps: ForwarderDeps) =>
  subject.forwardOtlp(endpoint, body, deps);
const MONITOR_INGESTION_SCOPE = 'https://monitor.azure.com/.default';

const URL =
  'https://dce.example/dataCollectionRules/dcr/streams/Microsoft-OTLP-Traces/otlp/v1/traces';
const BODY = new Uint8Array([1, 2, 3]);

function credential(getToken: TokenCredential['getToken']): TokenCredential {
  return { getToken };
}

const tokenFor = (scopes: string | string[]) =>
  Promise.resolve({ token: `token-for-${String(scopes)}`, expiresOnTimestamp: 0 });

describe('forwardOtlp (#595)', () => {
  it('posts the bytes as protobuf with a bearer token for Azure Monitor ingestion', async () => {
    const calls: Array<Parameters<FetchLike>> = [];
    const result = await forwardOtlp(URL, BODY, {
      credential: credential(tokenFor),
      fetch: async (...args) => {
        calls.push(args);
        return { status: 204 };
      },
    });
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([
      [
        URL,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer token-for-${MONITOR_INGESTION_SCOPE}`,
            'Content-Type': 'application/x-protobuf',
          },
          body: BODY,
        },
      ],
    ]);
  });

  it('asks for a token for https://monitor.azure.com/.default', async () => {
    const scopes: unknown[] = [];
    await forwardOtlp(URL, BODY, {
      credential: credential(scope => {
        scopes.push(scope);
        return tokenFor(scope);
      }),
      fetch: async () => ({ status: 200 }),
    });
    expect(scopes).toEqual(['https://monitor.azure.com/.default']);
  });

  it.each([200, 299])('reports %i as forwarded', async status => {
    const result = await forwardOtlp(URL, BODY, {
      credential: credential(tokenFor),
      fetch: async () => ({ status }),
    });
    expect(result).toEqual({ ok: true });
  });

  it.each([400, 413])('reports %i as rejected: the batch itself is refused', async status => {
    const result = await forwardOtlp(URL, BODY, {
      credential: credential(tokenFor),
      fetch: async () => ({ status }),
    });
    expect(result).toEqual({ ok: false, kind: 'rejected', status });
  });

  it.each([199, 300, 401, 403, 429, 500, 503])(
    'reports %i as unavailable, worth a retry',
    async status => {
      const result = await forwardOtlp(URL, BODY, {
        credential: credential(tokenFor),
        fetch: async () => ({ status }),
      });
      expect(result).toEqual({
        ok: false,
        kind: 'unavailable',
        reason: `ingestion_status_${status}`,
      });
    }
  );

  it('reports a failed or missing token with a fixed code and never calls ingestion', async () => {
    let called = false;
    const fetch: FetchLike = async () => {
      called = true;
      return { status: 200 };
    };
    const thrown = await forwardOtlp(URL, BODY, {
      credential: credential(() => Promise.reject(new Error('ManagedIdentity secret detail'))),
      fetch,
    });
    const missing = await forwardOtlp(URL, BODY, {
      credential: credential(() => Promise.resolve(null)),
      fetch,
    });
    expect(thrown).toEqual({ ok: false, kind: 'unavailable', reason: 'token_failed' });
    expect(missing).toEqual({ ok: false, kind: 'unavailable', reason: 'token_missing' });
    expect(called).toBe(false);
  });

  it.each([204, 400, 503])(
    'releases the ingestion response body after a %i, so no connection is held',
    async status => {
      let cancelled = 0;
      await forwardOtlp(URL, BODY, {
        credential: credential(tokenFor),
        fetch: async () => ({
          status,
          body: {
            cancel: async () => {
              cancelled += 1;
            },
          },
        }),
      });
      expect(cancelled).toBe(1);
    }
  );

  it('still reports the status when releasing the body fails', async () => {
    const result = await forwardOtlp(URL, BODY, {
      credential: credential(tokenFor),
      fetch: async () => ({
        status: 204,
        body: { cancel: () => Promise.reject(new Error('already closed')) },
      }),
    });
    expect(result).toEqual({ ok: true });
  });

  it('reports an unreachable ingestion URL as unavailable', async () => {
    const result = await forwardOtlp(URL, BODY, {
      credential: credential(tokenFor),
      fetch: () => Promise.reject(new TypeError('fetch failed')),
    });
    expect(result).toEqual({ ok: false, kind: 'unavailable', reason: 'ingestion_unreachable' });
  });
});
