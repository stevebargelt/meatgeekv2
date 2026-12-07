/**
 * #819 — every outbound fetch the API makes becomes a client span, which the
 * Azure Monitor exporter turns into a `dependencies` row. Read back through a
 * real OpenTelemetry tracer with an in-memory exporter and the AsyncLocalStorage
 * context manager the distro uses, so "parent from the active context" is the
 * real propagation across awaits.
 */
import { context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace-base';
import type { TokenCredential } from '@azure/core-auth';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { DeviceTwinClient } from '../iothub/device-twin';
import { SignalRManagementClient, signalRPathTemplate } from '../signalr/signalr-management';
import { tracedFetch } from './traced-fetch';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
const contextManager = new AsyncLocalStorageContextManager();

beforeAll(() => {
  context.setGlobalContextManager(contextManager.enable());
  trace.setGlobalTracerProvider(provider);
});

afterAll(() => {
  trace.disable();
  context.disable();
});

beforeEach(() => exporter.reset());

const credential: TokenCredential = {
  getToken: () => Promise.resolve({ token: 'secret-token', expiresOnTimestamp: 0 }),
};

const USER_ID = '72f988bf-86f1-41af-91ab-2d7cd011db47:0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const USER_OID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';

function respond(status: number, body: unknown) {
  return jest.fn((_input: Parameters<typeof fetch>[0], _init?: RequestInit) =>
    Promise.resolve(new Response(JSON.stringify(body), { status }))
  );
}

/** Runs `fn` inside a parent span, as a request or trigger span would be. */
async function underParent<T>(fn: () => Promise<T>): Promise<{ parent: string; result: T }> {
  const tracer = trace.getTracer('test');
  return tracer.startActiveSpan('parent', async span => {
    try {
      const result = await fn();
      return { parent: span.spanContext().spanId, result };
    } finally {
      span.end();
    }
  });
}

function clientSpans(): ReadableSpan[] {
  return exporter.getFinishedSpans().filter(s => s.kind === SpanKind.CLIENT);
}

/** Everything a span carries that could reach App Insights, as one string. */
function everything(span: ReadableSpan): string {
  return JSON.stringify({ name: span.name, attributes: span.attributes, events: span.events });
}

describe('tracedFetch on the IoT Hub twin read', () => {
  it('records one client span with host, method and status under the active span', async () => {
    const inner = respond(200, { etag: 'AAAA', properties: { desired: {}, reported: {} } });
    const client = new DeviceTwinClient('meatgeek-dev.azure-devices.net', {
      credential,
      fetch: tracedFetch(inner),
    });

    const { parent } = await underParent(() => client.getTwin('pit-1'));

    const spans = clientSpans();
    expect(spans).toHaveLength(1);
    const [span] = spans;
    expect(span.parentSpanContext?.spanId).toBe(parent);
    expect(span.name).toBe('GET /twins/pit-1');
    expect(span.attributes).toEqual({
      'http.request.method': 'GET',
      'server.address': 'meatgeek-dev.azure-devices.net',
      'url.full': 'https://meatgeek-dev.azure-devices.net/twins/pit-1',
      'http.response.status_code': 200,
    });
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
    expect(everything(span)).not.toContain('secret-token');
  });

  it('marks a 504 from the hub as a failed dependency with its status', async () => {
    const client = new DeviceTwinClient('meatgeek-dev.azure-devices.net', {
      credential,
      fetch: tracedFetch(respond(504, { errorCode: 'GenericGatewayTimeout' })),
    });

    await expect(underParent(() => client.getTwin('pit-1'))).rejects.toThrow(
      'iothub_get_twin_status_504'
    );

    const [span] = clientSpans();
    expect(span.attributes['http.response.status_code']).toBe(504);
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
  });

  it('marks a network failure as failed with the error type and no message', async () => {
    const inner = jest.fn(() =>
      Promise.reject(new TypeError('fetch failed: meatgeek-dev.azure-devices.net?sig=x'))
    );
    const traced = tracedFetch(inner);

    await expect(
      underParent(() => traced('https://meatgeek-dev.azure-devices.net/twins/pit-1'))
    ).rejects.toThrow(TypeError);

    const [span] = clientSpans();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes['error.type']).toBe('TypeError');
    expect(span.attributes['http.response.status_code']).toBeUndefined();
    expect(everything(span)).not.toContain('sig=x');
  });
});

describe('tracedFetch on a SignalR management call', () => {
  it('records one client span for generateToken without the User id or token', async () => {
    const inner = respond(200, { token: 'client-access-token' });
    const client = new SignalRManagementClient(
      'https://meatgeek-dev.service.signalr.net',
      'meatgeek',
      {
        credential,
        fetch: tracedFetch(inner, { pathTemplate: signalRPathTemplate }),
      }
    );

    const { parent } = await underParent(() => client.generateClientToken(USER_ID));

    // The stub still received the real URL: the wrapper changes only what is recorded.
    expect(String(inner.mock.calls[0][0])).toContain(encodeURIComponent(USER_ID));
    const spans = clientSpans();
    expect(spans).toHaveLength(1);
    const [span] = spans;
    expect(span.parentSpanContext?.spanId).toBe(parent);
    expect(span.attributes).toEqual({
      'http.request.method': 'POST',
      'server.address': 'meatgeek-dev.service.signalr.net',
      'url.full': 'https://meatgeek-dev.service.signalr.net/api/hubs/meatgeek/:generateToken',
      'http.response.status_code': 200,
    });
    expect(everything(span)).not.toContain(USER_OID);
    expect(everything(span)).not.toContain('secret-token');
  });

  it('records a path that carries a User id as a template', async () => {
    const traced = tracedFetch(respond(202, {}), { pathTemplate: signalRPathTemplate });
    const url = `https://meatgeek-dev.service.signalr.net/api/hubs/meatgeek/users/${encodeURIComponent(USER_ID)}/groups/g1?api-version=2024-12-01`;

    await underParent(() => traced(url, { method: 'PUT' }));

    const [span] = clientSpans();
    expect(span.name).toBe('PUT /api/hubs/meatgeek/users/{userId}/groups/{group}');
    expect(span.attributes['url.full']).toBe(
      'https://meatgeek-dev.service.signalr.net/api/hubs/meatgeek/users/{userId}/groups/{group}'
    );
    expect(everything(span)).not.toContain(USER_OID);
  });
});

describe('signalRPathTemplate', () => {
  it.each([
    ['/api/hubs/meatgeek/:generateToken', '/api/hubs/meatgeek/:generateToken'],
    ['/api/hubs/meatgeek/users/a%3Ab', '/api/hubs/meatgeek/users/{userId}'],
    ['/api/hubs/meatgeek/users/a:b/:send', '/api/hubs/meatgeek/users/{userId}/:send'],
    ['/api/hubs/meatgeek/connections/c1', '/api/hubs/meatgeek/connections/{connectionId}'],
    ['/api/hubs/meatgeek/groups/g1/users/u1', '/api/hubs/meatgeek/groups/{group}/users/{userId}'],
    // An empty segment or an action after users/ or groups/ is not an id.
    ['/api/hubs/meatgeek/users/', '/api/hubs/meatgeek/users/'],
    ['/api/hubs/meatgeek/groups/:send', '/api/hubs/meatgeek/groups/:send'],
    // Only the three named segments, never an inherited object key.
    ['/constructor/x', '/constructor/x'],
    ['users/u1', 'users/{userId}'],
  ])('%s -> %s', (path, template) => {
    expect(signalRPathTemplate(path)).toBe(template);
  });
});

describe('tracedFetch', () => {
  it('drops the query and keeps a non-default port', async () => {
    const traced = tracedFetch(respond(200, {}));

    await traced(new URL('https://vault.example.net:8443/keys/k/sign?api-version=7.4&x=1'), {
      method: 'POST',
    });

    const [span] = clientSpans();
    expect(span.attributes['url.full']).toBe('https://vault.example.net:8443/keys/k/sign');
    expect(span.attributes['server.port']).toBe(8443);
    expect(span.attributes['http.request.method']).toBe('POST');
  });

  it('records no Authorization header and passes the request through unchanged', async () => {
    const inner = respond(200, {});
    const traced = tracedFetch(inner);
    const init = { method: 'GET', headers: { Authorization: 'Bearer secret-token' } };

    const response = await traced('https://h.example.net/a?b=c', init);

    expect(response.status).toBe(200);
    expect(inner).toHaveBeenCalledWith('https://h.example.net/a?b=c', init);
    expect(everything(clientSpans()[0])).not.toContain('secret-token');
  });

  it('starts a root span when no span is active', async () => {
    await tracedFetch(respond(200, {}))('https://h.example.net/a');

    expect(clientSpans()[0].parentSpanContext).toBeUndefined();
  });

  it('records GET when no method is given, under its own tracer name', async () => {
    await tracedFetch(respond(200, {}))('https://h.example.net/a');

    const [span] = clientSpans();
    expect(span.name).toBe('GET /a');
    expect(span.attributes['http.request.method']).toBe('GET');
    expect(span.instrumentationScope.name).toBe('meatgeek-api/fetch');
  });

  it('marks a 400 as failed and a 399 as not', async () => {
    await tracedFetch(respond(400, {}))('https://h.example.net/a');
    await tracedFetch(respond(399, {}))('https://h.example.net/b');

    expect(clientSpans().map(s => [s.name, s.status.code])).toEqual([
      ['GET /a', SpanStatusCode.ERROR],
      ['GET /b', SpanStatusCode.UNSET],
    ]);
  });

  it('records only the method when the URL does not parse', async () => {
    const inner = respond(200, {});

    await tracedFetch(inner)('not a url', { method: 'post' });

    const [span] = clientSpans();
    expect(span.name).toBe('POST');
    expect(span.attributes).toEqual({
      'http.request.method': 'POST',
      'http.response.status_code': 200,
    });
    expect(inner).toHaveBeenCalledWith('not a url', { method: 'post' });
  });

  it('records error.type unknown when the fetch rejects with a non-Error', async () => {
    const traced = tracedFetch(jest.fn(() => Promise.reject('boom')));

    await expect(traced('https://h.example.net/a')).rejects.toBe('boom');

    const [span] = clientSpans();
    expect(span.attributes['error.type']).toBe('unknown');
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
  });
});

// Stryker instruments source files in its sandbox, so the source-text test
// below would fail for reasons unrelated to a mutant (see #416).
const itOnSourceText = process.env['STRYKER_MUTATOR_WORKER'] ? it.skip : it;

const API_SRC = path.resolve(__dirname, '../..');

function productionSources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return productionSources(full);
    return /\.ts$/.test(entry.name) && !/\.(spec|testing)\.ts$/.test(entry.name) ? [full] : [];
  });
}

describe('the production fetch callers', () => {
  // The wiring a unit test cannot see: each default client builds its fetch
  // with tracedGlobalFetch, and traced-fetch.ts is the only reader of the
  // global fetch ("Global APIs have one owner").
  itOnSourceText('read the global fetch only through tracedGlobalFetch', () => {
    const readers: string[] = [];
    const callers: string[] = [];
    for (const file of productionSources(API_SRC)) {
      const relative = path.relative(API_SRC, file);
      const lines = fs
        .readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .filter(line => !/^\s*\/\//.test(line));
      for (const line of lines) {
        const callsGlobal = /(?<![.\w])fetch\(|globalThis\.fetch\b/.test(line);
        const passesGlobal = /(\?\?|=|return|:|\{|,)\s*fetch\s*[;,)}]/.test(line);
        if (callsGlobal || passesGlobal) readers.push(`${relative}: ${line.trim()}`);
        if (/tracedGlobalFetch\(/.test(line) && !/function tracedGlobalFetch/.test(line)) {
          callers.push(`${relative}: ${line.trim()}`);
        }
      }
    }
    expect(readers).toEqual([
      'shared/telemetry/traced-fetch.ts: return tracedFetch((input, init) => fetch(input, init), options);',
    ]);
    expect(callers.sort()).toEqual([
      'functions/otlp/otlp-ingest.ts: const fetchLike: FetchLike = tracedGlobalFetch();',
      'shared/apns/key-vault-signer.ts: this.fetchFn = options.fetchFn ?? tracedGlobalFetch();',
      'shared/iothub/device-twin.ts: fetch: tracedGlobalFetch(),',
      'shared/signalr/signalr-management.ts: fetch: tracedGlobalFetch({ pathTemplate: signalRPathTemplate }),',
    ]);
  });
});
