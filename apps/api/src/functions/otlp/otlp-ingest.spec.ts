import { gzipSync } from 'node:zlib';

import { HttpRequest, InvocationContext } from '@azure/functions';

import { principalFromRequest } from '../../shared/auth/principal';
import { metricsCodec, tracesCodec } from './otlp-codec';
import type { ForwardResult } from './otlp-forwarder';
import {
  OTLP_MAX_BODY_BYTES,
  OTLP_RATE_LIMIT,
  OTLP_RATE_WINDOW_MS,
  defaultOtlpIngestDeps,
  otlpIngestHandler,
  type OtlpIngestDeps,
  type OtlpSignal,
} from './otlp-ingest';
import { CLIENT_SERVICE_NAME } from './otlp-scrub';
import { FixedWindowRateLimiter } from './rate-limiter';

const TID = '00000000-0000-0000-0000-0000000000aa';
const OID = '11111111-1111-1111-1111-111111111111';
const TRACES_URL =
  'https://dce.example/dataCollectionRules/dcr/streams/Microsoft-OTLP-Traces/otlp/v1/traces';
const METRICS_URL =
  'https://dce.example/datacollectionRules/dcr/streams/Custom-Metrics-Otel/otlp/v1/metrics';

function principalHeader(oid: string): string {
  const claims = [
    { typ: 'http://schemas.microsoft.com/identity/claims/objectidentifier', val: oid },
    { typ: 'http://schemas.microsoft.com/identity/claims/tenantid', val: TID },
  ];
  return Buffer.from(JSON.stringify({ claims }), 'utf8').toString('base64');
}

const str = (key: string, value: string) => ({ key, value: { stringValue: value } });

function traceBatch(
  spanAttributes = [str('http.request.method', 'GET'), str('user.email', 'pat@example.com')]
) {
  return tracesCodec
    .encode({
      resourceSpans: [
        {
          resource: {
            attributes: [
              str('service.name', 'evil'),
              str('os.name', 'iOS'),
              str('device.id', 'ABC'),
            ],
          },
          scopeSpans: [
            {
              scope: { name: 'URLSession', attributes: [str('host.name', 'pats-phone')] },
              spans: [
                {
                  traceId: Buffer.alloc(16, 1),
                  spanId: Buffer.alloc(8, 2),
                  name: 'GET',
                  kind: 3,
                  startTimeUnixNano: 1_700_000_000_000_000_000,
                  endTimeUnixNano: 1_700_000_000_500_000_000,
                  attributes: spanAttributes,
                  events: [
                    {
                      name: 'exception',
                      attributes: [
                        str('exception.type', 'URLError'),
                        str('exception.stacktrace', 'at Pat'),
                      ],
                    },
                  ],
                  links: [
                    {
                      traceId: Buffer.alloc(16, 3),
                      spanId: Buffer.alloc(8, 4),
                      attributes: [str('enduser.id', 'pat')],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    .finish();
}

function metricBatch() {
  return metricsCodec
    .encode({
      resourceMetrics: [
        {
          resource: { attributes: [str('service.version', '1.2.3')] },
          scopeMetrics: [
            {
              scope: { name: 'meatgeek' },
              metrics: [
                {
                  name: 'meatgeek.reading_to_screen',
                  unit: 'ms',
                  histogram: {
                    aggregationTemporality: 1,
                    dataPoints: [
                      {
                        count: 1,
                        sum: 900,
                        bucketCounts: [0, 1],
                        explicitBounds: [500],
                        attributes: [str('meatgeek.screen', 'cook'), str('user.name', 'Pat')],
                        exemplars: [
                          {
                            asDouble: 900,
                            filteredAttributes: [str('user.email', 'pat@example.com')],
                          },
                        ],
                      },
                    ],
                  },
                },
                {
                  name: 'app.launches',
                  sum: {
                    aggregationTemporality: 1,
                    isMonotonic: true,
                    dataPoints: [{ asInt: 1, attributes: [str('os.version', '26.1')] }],
                  },
                },
              ],
            },
          ],
        },
      ],
    })
    .finish();
}

interface Call {
  endpoint: string;
  body: Uint8Array;
}

class Harness {
  now = 1_000_000;
  forwarded: Call[] = [];
  forwardResult: ForwardResult = { ok: true };
  /** The handler under test; a test that loads the module itself swaps in its own. */
  handler = otlpIngestHandler;
  endpoints: Partial<Record<OtlpSignal, string>> = { traces: TRACES_URL, metrics: METRICS_URL };
  readonly limiter = new FixedWindowRateLimiter({
    limit: OTLP_RATE_LIMIT,
    windowMs: OTLP_RATE_WINDOW_MS,
    now: () => this.now,
    maxTrackedUsers: 100,
  });
  readonly deps: OtlpIngestDeps = {
    resolvePrincipal: principalFromRequest,
    takeRequest: userId => this.limiter.take(userId),
    endpointFor: signal => this.endpoints[signal],
    forward: async (endpoint, body) => {
      this.forwarded.push({ endpoint, body });
      return this.forwardResult;
    },
  };
  logs: string[] = [];

  context(): InvocationContext {
    return new InvocationContext({
      invocationId: 'inv-1',
      logHandler: (_level, ...args) => this.logs.push(args.map(String).join(' ')),
    });
  }

  async post(
    signal: OtlpSignal,
    body: Uint8Array,
    options: {
      oid?: string | null;
      contentType?: string;
      encoding?: string;
      headers?: Record<string, string>;
    } = {}
  ) {
    const headers: Record<string, string> = {
      'content-type': options.contentType ?? 'application/x-protobuf',
      ...options.headers,
    };
    if (options.oid !== null)
      headers['x-ms-client-principal'] = principalHeader(options.oid ?? OID);
    if (options.encoding) headers['content-encoding'] = options.encoding;
    const request = new HttpRequest({
      method: 'POST',
      url: `http://localhost:7071/api/otlp/v1/${signal}`,
      headers,
      body: { bytes: body },
    });
    return this.handler(signal, request, this.context(), this.deps);
  }

  forwardedTraces() {
    return tracesCodec.decode(this.forwarded[0].body);
  }
}

/** A field of a decoded message the scrubber's types leave out; bytes as a Buffer. */
function field(message: unknown, name: string): unknown {
  const value: unknown =
    typeof message === 'object' && message !== null ? Reflect.get(message, name) : undefined;
  return value instanceof Uint8Array ? Buffer.from(value) : value;
}

const keysOf = (attributes: Array<{ key?: string | null }> | null | undefined) =>
  (attributes ?? []).map(kv => kv.key);

describe('POST /otlp/v1/{traces,metrics} (#595)', () => {
  it("forwards a signed-in caller's traces, scrubbed, to the traces URL, and answers an empty 200", async () => {
    const h = new Harness();
    const response = await h.post('traces', traceBatch());

    expect(response.status).toBe(200);
    expect(response.body).toBeUndefined();
    expect(response.headers).toMatchObject({ 'Content-Type': 'application/x-protobuf' });
    expect(h.forwarded.map(call => call.endpoint)).toEqual([TRACES_URL]);

    const resourceSpans = h.forwardedTraces().resourceSpans ?? [];
    const resource = resourceSpans[0].resource;
    expect(resource?.attributes).toEqual([
      str('os.name', 'iOS'),
      str('service.name', CLIENT_SERVICE_NAME),
    ]);
    const scopeSpans = resourceSpans[0].scopeSpans ?? [];
    expect(keysOf(scopeSpans[0].scope?.attributes)).toEqual([]);
    const span = (scopeSpans[0].spans ?? [])[0];
    expect(keysOf(span.attributes)).toEqual(['http.request.method']);
    expect(span.droppedAttributesCount).toBe(1);
    expect(keysOf((span.events ?? [])[0].attributes)).toEqual(['exception.type']);
    expect(keysOf((span.links ?? [])[0].attributes)).toEqual([]);
    expect(h.logs).toContain('otlp traces forwarded: items=1 removedAttributes=6');
  });

  it('keeps the span itself: ids, name and times arrive as sent', async () => {
    const h = new Harness();
    await h.post('traces', traceBatch());
    const span: unknown = ((h.forwardedTraces().resourceSpans ?? [])[0].scopeSpans ?? [])[0]
      .spans?.[0];
    expect(field(span, 'traceId')).toEqual(Buffer.alloc(16, 1));
    expect(field(span, 'spanId')).toEqual(Buffer.alloc(8, 2));
    expect(field(span, 'name')).toBe('GET');
    expect(String(field(span, 'endTimeUnixNano'))).toBe('1700000000500000000');
  });

  it('forwards metrics to the metrics URL with data point and exemplar attributes scrubbed', async () => {
    const h = new Harness();
    const response = await h.post('metrics', metricBatch());

    expect(response.status).toBe(200);
    expect(h.forwarded.map(call => call.endpoint)).toEqual([METRICS_URL]);
    const forwarded = metricsCodec.decode(h.forwarded[0].body);
    const resourceMetrics = forwarded.resourceMetrics ?? [];
    expect(resourceMetrics[0].resource?.attributes).toEqual([
      str('service.version', '1.2.3'),
      str('service.name', CLIENT_SERVICE_NAME),
    ]);
    const [histogram, sum] = (resourceMetrics[0].scopeMetrics ?? [])[0].metrics ?? [];
    const point = (histogram.histogram?.dataPoints ?? [])[0];
    expect(keysOf(point.attributes)).toEqual(['meatgeek.screen']);
    expect(keysOf((point.exemplars ?? [])[0].filteredAttributes)).toEqual([]);
    expect(keysOf((sum.sum?.dataPoints ?? [])[0].attributes)).toEqual(['os.version']);
    expect(h.logs).toContain('otlp metrics forwarded: items=2 removedAttributes=2');
  });

  it('labels a batch that sent no resource at all as the client service', async () => {
    const h = new Harness();
    const body = tracesCodec.encode({ resourceSpans: [{ scopeSpans: [] }] }).finish();
    await h.post('traces', body);
    expect((h.forwardedTraces().resourceSpans ?? [])[0].resource?.attributes).toEqual([
      str('service.name', CLIENT_SERVICE_NAME),
    ]);
  });

  describe('sign-in', () => {
    it('answers 401 without a principal and forwards nothing', async () => {
      const h = new Harness();
      const response = await h.post('traces', traceBatch(), { oid: null });
      expect(response.status).toBe(401);
      expect(response.jsonBody).toMatchObject({
        error: 'UNAUTHENTICATED',
        reason: 'principal_header_missing',
      });
      expect(h.forwarded).toEqual([]);
    });

    it('does not count an unsigned request against anyone', async () => {
      const h = new Harness();
      await h.post('traces', traceBatch(), { oid: null });
      expect(h.limiter.trackedUsers).toBe(0);
    });
  });

  describe('per-User rate limit', () => {
    it(`allows ${OTLP_RATE_LIMIT} requests a minute, then answers 429 with Retry-After`, async () => {
      const h = new Harness();
      for (let i = 0; i < OTLP_RATE_LIMIT; i += 1) {
        expect((await h.post('traces', traceBatch())).status).toBe(200);
      }
      h.now += 15_000;
      const refused = await h.post('metrics', metricBatch());
      expect(refused.status).toBe(429);
      expect(refused.headers).toMatchObject({ 'Retry-After': '45' });
      expect(refused.jsonBody).toMatchObject({ error: 'RATE_LIMITED', requestId: 'inv-1' });
      expect(h.forwarded).toHaveLength(OTLP_RATE_LIMIT);
    });

    it('limits each User on their own', async () => {
      const h = new Harness();
      for (let i = 0; i < OTLP_RATE_LIMIT; i += 1) await h.post('traces', traceBatch());
      const other = await h.post('traces', traceBatch(), {
        oid: '22222222-2222-2222-2222-222222222222',
      });
      expect(other.status).toBe(200);
    });

    it('lets the User in again once the window has passed', async () => {
      const h = new Harness();
      for (let i = 0; i < OTLP_RATE_LIMIT; i += 1) await h.post('traces', traceBatch());
      h.now += OTLP_RATE_WINDOW_MS;
      expect((await h.post('traces', traceBatch())).status).toBe(200);
    });
  });

  describe('body', () => {
    it('accepts a gzipped batch and forwards it unzipped', async () => {
      const h = new Harness();
      const response = await h.post('traces', gzipSync(traceBatch()), { encoding: 'gzip' });
      expect(response.status).toBe(200);
      expect(
        keysOf(
          ((h.forwardedTraces().resourceSpans ?? [])[0].scopeSpans ?? [])[0].spans?.[0].attributes
        )
      ).toEqual(['http.request.method']);
    });

    it('answers 413 for a body over the cap and forwards nothing', async () => {
      const h = new Harness();
      const response = await h.post('traces', new Uint8Array(OTLP_MAX_BODY_BYTES + 1));
      expect(response.status).toBe(413);
      expect(response.jsonBody).toMatchObject({ error: 'PAYLOAD_TOO_LARGE' });
      expect(h.forwarded).toEqual([]);
    });

    it('answers 413 when Content-Length declares more than the cap', async () => {
      const h = new Harness();
      const response = await h.post('traces', traceBatch(), {
        headers: { 'content-length': String(OTLP_MAX_BODY_BYTES + 1) },
      });
      expect(response.status).toBe(413);
    });

    it('accepts a body of exactly the cap (then judges what it is)', async () => {
      const h = new Harness();
      const padding = OTLP_MAX_BODY_BYTES - traceBatch([]).length;
      // A span attribute long enough to bring the batch to the cap exactly.
      let body = traceBatch([str('meatgeek.pad', 'x'.repeat(padding))]);
      body = traceBatch([
        str('meatgeek.pad', 'x'.repeat(padding - (body.length - OTLP_MAX_BODY_BYTES))),
      ]);
      expect(body.length).toBe(OTLP_MAX_BODY_BYTES);
      expect((await h.post('traces', body)).status).toBe(200);
    });

    it('answers 413 for a small gzip that unzips past the cap', async () => {
      const h = new Harness();
      const bomb = gzipSync(new Uint8Array(OTLP_MAX_BODY_BYTES + 1));
      expect(bomb.length).toBeLessThan(OTLP_MAX_BODY_BYTES);
      const response = await h.post('traces', bomb, { encoding: 'gzip' });
      expect(response.status).toBe(413);
      expect(h.forwarded).toEqual([]);
    });

    it('answers 400 for a body marked gzip that is not', async () => {
      const h = new Harness();
      expect((await h.post('traces', traceBatch(), { encoding: 'gzip' })).status).toBe(400);
    });

    it('answers 415 for JSON or another encoding', async () => {
      const h = new Harness();
      const json = await h.post('traces', Buffer.from('{}'), { contentType: 'application/json' });
      expect(json.status).toBe(415);
      expect(json.jsonBody).toMatchObject({ error: 'UNSUPPORTED_MEDIA_TYPE' });
      expect((await h.post('traces', traceBatch(), { encoding: 'br' })).status).toBe(415);
      expect(h.forwarded).toEqual([]);
    });

    it('accepts a content type with parameters', async () => {
      const h = new Harness();
      const response = await h.post('traces', traceBatch(), {
        contentType: 'application/x-protobuf; charset=binary',
      });
      expect(response.status).toBe(200);
    });

    it('answers 400 VALIDATION_ERROR for bytes that are not an OTLP request', async () => {
      const h = new Harness();
      const response = await h.post('traces', Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0x0f]));
      expect(response.status).toBe(400);
      expect(response.jsonBody).toMatchObject({ error: 'VALIDATION_ERROR' });
      expect(h.forwarded).toEqual([]);
    });
  });

  describe('what a refusal says', () => {
    it('429 names the code and message, and logs the refusal without the User', async () => {
      const h = new Harness();
      for (let i = 0; i < OTLP_RATE_LIMIT; i += 1) await h.post('traces', traceBatch());
      const refused = await h.post('traces', traceBatch());
      expect(refused.jsonBody).toEqual({
        error: 'RATE_LIMITED',
        message: 'Too many telemetry exports; retry after the Retry-After seconds.',
        requestId: 'inv-1',
      });
      expect(h.logs).toContain('otlp traces refused: rate_limited');
      expect(h.logs.join('\n')).not.toContain(OID);
    });

    it('a body refusal logs its code', async () => {
      const h = new Harness();
      await h.post('metrics', Buffer.from('{}'), { contentType: 'application/json' });
      expect(h.logs).toContain('otlp metrics refused: UNSUPPORTED_MEDIA_TYPE');
    });

    it('503s say whether ingestion is missing or did not take the batch', async () => {
      const h = new Harness();
      h.endpoints = {};
      expect((await h.post('traces', traceBatch())).jsonBody).toEqual({
        error: 'TELEMETRY_UNAVAILABLE',
        message: 'Telemetry ingestion is not configured here.',
        requestId: 'inv-1',
      });
      h.endpoints = { traces: TRACES_URL };
      h.forwardResult = { ok: false, kind: 'unavailable', reason: 'token_failed' };
      expect((await h.post('traces', traceBatch())).jsonBody).toEqual({
        error: 'TELEMETRY_UNAVAILABLE',
        message: 'Telemetry ingestion did not take the batch; retry later.',
        requestId: 'inv-1',
      });
    });

    it('a batch Azure Monitor refuses is logged with its status', async () => {
      const h = new Harness();
      h.forwardResult = { ok: false, kind: 'rejected', status: 413 };
      const response = await h.post('traces', traceBatch());
      expect(response.jsonBody).toEqual({
        error: 'VALIDATION_ERROR',
        message: 'Azure Monitor refused this batch.',
        requestId: 'inv-1',
      });
      expect(h.logs).toContain('otlp traces refused by Azure Monitor: status 413');
    });
  });

  describe('headers, read leniently', () => {
    it('accepts a content type and encoding in any case and with spaces', async () => {
      const h = new Harness();
      const response = await h.post('traces', gzipSync(traceBatch()), {
        contentType: 'Application/X-Protobuf ; charset=binary',
        encoding: ' GZIP ',
      });
      expect(response.status).toBe(200);
    });

    it('answers 415 when there is no content type', async () => {
      const h = new Harness();
      const request = new HttpRequest({
        method: 'POST',
        url: 'http://localhost:7071/api/otlp/v1/traces',
        headers: { 'x-ms-client-principal': principalHeader(OID) },
      });
      const response = await otlpIngestHandler('traces', request, h.context(), h.deps);
      expect(response.status).toBe(415);
    });

    it('forwards, rather than crashes on, a protobuf request with no body', async () => {
      const h = new Harness();
      const request = new HttpRequest({
        method: 'POST',
        url: 'http://localhost:7071/api/otlp/v1/traces',
        headers: {
          'x-ms-client-principal': principalHeader(OID),
          'content-type': 'application/x-protobuf',
        },
      });
      const response = await otlpIngestHandler('traces', request, h.context(), h.deps);
      // An empty body decodes as an empty export request, which is forwarded.
      expect(response.status).toBe(200);
    });

    it('lets a Content-Length of exactly the cap through to be judged', async () => {
      const h = new Harness();
      const response = await h.post('traces', traceBatch(), {
        headers: { 'content-length': String(OTLP_MAX_BODY_BYTES) },
      });
      expect(response.status).not.toBe(413);
    });
  });

  // Loaded inside the test, not when this file loads. StrykerJS credits a
  // module-level constant only to the tests that load its module; loaded at
  // file load, these would count as covered only by the suites that load
  // main.ts in a test, and no test here would run against their mutants.
  describe('its constants, as a fresh load of the module has them', () => {
    let fresh: typeof import('./otlp-ingest');
    beforeEach(() => {
      jest.isolateModules(() => {
        fresh = require('./otlp-ingest');
      });
    });

    it('caps a body at 512 KiB and reads each URL from its own app setting', () => {
      expect(fresh.OTLP_MAX_BODY_BYTES).toBe(524_288);
      expect(fresh.OTLP_ENDPOINT_SETTINGS).toEqual({
        traces: 'MEATGEEK_OTLP_TRACES_ENDPOINT',
        metrics: 'MEATGEEK_OTLP_METRICS_ENDPOINT',
      });
    });

    it('takes application/x-protobuf and answers in it', async () => {
      const h = new Harness();
      h.handler = fresh.otlpIngestHandler;
      const response = await h.post('traces', traceBatch());
      expect(response.status).toBe(200);
      expect(response.headers).toMatchObject({ 'Content-Type': 'application/x-protobuf' });
    });
  });

  describe('the default dependencies', () => {
    const saved = { ...process.env };
    afterEach(() => {
      process.env = { ...saved };
    });

    // First in the file to call defaultOtlpIngestDeps(): the deps are built
    // once, so StrykerJS's per-test coverage credits their closures to the
    // test that builds them, and this is the test that reads them.
    it("read each signal's ingestion URL from its app setting; empty is none", () => {
      process.env['MEATGEEK_OTLP_TRACES_ENDPOINT'] = TRACES_URL;
      process.env['MEATGEEK_OTLP_METRICS_ENDPOINT'] = '';
      expect(defaultOtlpIngestDeps().endpointFor('traces')).toBe(TRACES_URL);
      expect(defaultOtlpIngestDeps().endpointFor('metrics')).toBeUndefined();
    });

    it('are built once per instance', () => {
      expect(defaultOtlpIngestDeps()).toBe(defaultOtlpIngestDeps());
    });
  });

  describe('forwarding', () => {
    it('answers 503 TELEMETRY_UNAVAILABLE where no ingestion URL is configured', async () => {
      const h = new Harness();
      h.endpoints = { traces: TRACES_URL };
      const response = await h.post('metrics', metricBatch());
      expect(response.status).toBe(503);
      expect(response.jsonBody).toMatchObject({ error: 'TELEMETRY_UNAVAILABLE' });
      expect(h.forwarded).toEqual([]);
      expect(h.logs).toContain(
        'otlp metrics not forwarded: MEATGEEK_OTLP_METRICS_ENDPOINT is not set'
      );
    });

    it('answers 503 when Azure Monitor does not take the batch, so the exporter retries', async () => {
      const h = new Harness();
      h.forwardResult = { ok: false, kind: 'unavailable', reason: 'ingestion_status_403' };
      const response = await h.post('traces', traceBatch());
      expect(response.status).toBe(503);
      expect(h.logs).toContain('otlp traces not forwarded: ingestion_status_403');
    });

    it('answers 400 when Azure Monitor refuses the batch itself, so the exporter drops it', async () => {
      const h = new Harness();
      h.forwardResult = { ok: false, kind: 'rejected', status: 400 };
      const response = await h.post('traces', traceBatch());
      expect(response.status).toBe(400);
      expect(response.jsonBody).toMatchObject({ error: 'VALIDATION_ERROR' });
    });
  });
});
