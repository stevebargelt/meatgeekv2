import { metricsCodec } from './otlp-codec';
import type { KeyValue, MetricsRequest, TracesRequest } from './otlp-scrub';

// The module is loaded inside each test (beforeEach), not when this file loads.
// StrykerJS credits a module-level constant (the allow-list, the service name)
// only to the tests that load its module; loaded at file load, those constants
// would count as covered only by the suites that load main.ts in a test, and
// these tests would never run against their mutants.
let subject: typeof import('./otlp-scrub');
beforeEach(() => {
  jest.isolateModules(() => {
    subject = require('./otlp-scrub');
  });
});
const isAllowedAttributeKey = (key: string) => subject.isAllowedAttributeKey(key);
const scrubTraces = (request: TracesRequest) => subject.scrubTraces(request);
const scrubMetrics = (request: MetricsRequest) => subject.scrubMetrics(request);

const str = (key: string, value: string) => ({ key, value: { stringValue: value } });
const keysOf = (attributes: KeyValue[] | null | undefined) => (attributes ?? []).map(kv => kv.key);

describe('otlp-scrub (#595)', () => {
  // Spelled out, not read from the module: a key added to or taken off the
  // allow-list changes what reaches Azure Monitor, so it changes this test too.
  it('allows exactly these attribute keys, plus the meatgeek. prefix', () => {
    expect([...subject.ALLOWED_ATTRIBUTE_KEYS].sort()).toEqual(
      [
        'service.version',
        'telemetry.sdk.name',
        'telemetry.sdk.language',
        'telemetry.sdk.version',
        'os.type',
        'os.name',
        'os.version',
        'os.description',
        'device.model.identifier',
        'device.model.name',
        'device.manufacturer',
        'session.id',
        'http.request.method',
        'http.response.status_code',
        'http.route',
        'url.scheme',
        'url.path',
        'server.address',
        'server.port',
        'network.protocol.name',
        'network.protocol.version',
        'network.connection.type',
        'http.method',
        'http.status_code',
        'http.scheme',
        'net.peer.name',
        'net.peer.port',
        'error.type',
        'exception.type',
        'exception.message',
        'exception.escaped',
      ].sort()
    );
    for (const key of subject.ALLOWED_ATTRIBUTE_KEYS) expect(isAllowedAttributeKey(key)).toBe(true);
    expect(isAllowedAttributeKey('meatgeek.reading.lag_ms')).toBe(true);
    expect(isAllowedAttributeKey('url.full')).toBe(false);
    expect(isAllowedAttributeKey('service.name')).toBe(false);
  });

  it('labels every batch meatgeek-ios', () => {
    expect(subject.CLIENT_SERVICE_NAME).toBe('meatgeek-ios');
    const request = {
      resourceSpans: [{ resource: { attributes: [str('service.name', 'evil')] } }],
    };
    scrubTraces(request);
    expect(request.resourceSpans[0].resource.attributes).toEqual([
      str('service.name', 'meatgeek-ios'),
    ]);
  });

  it('removes an allowed key whose value nests a key-value list, at any depth', () => {
    const nested = { kvlistValue: { values: [str('user.email', 'pat@example.com')] } };
    const attributes: KeyValue[] = [
      str('meatgeek.screen', 'cook'),
      { key: 'meatgeek.context', value: nested },
      { key: 'meatgeek.list', value: { arrayValue: { values: [nested] } } },
      {
        key: 'meatgeek.deep',
        value: { arrayValue: { values: [{ arrayValue: { values: [nested] } }] } },
      },
      {
        key: 'meatgeek.tags',
        value: { arrayValue: { values: [{ stringValue: 'a' }, { stringValue: 'b' }] } },
      },
    ];
    const span = {
      attributes,
      droppedAttributesCount: 0,
    };
    const report = scrubTraces({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] });
    expect(keysOf(span.attributes)).toEqual(['meatgeek.screen', 'meatgeek.tags']);
    expect(span.droppedAttributesCount).toBe(3);
    expect(report).toEqual({ items: 1, removedAttributes: 3 });
  });

  it('scrubs the data points of every metric kind', () => {
    const point = () => ({
      attributes: [str('meatgeek.probe', '1'), str('user.email', 'pat@example.com')],
      exemplars: [{ filteredAttributes: [str('enduser.id', 'pat'), str('os.name', 'iOS')] }],
    });
    // Decoded, as the handler scrubs it: the codec fills in what each kind holds.
    const request = metricsCodec.decode(
      metricsCodec
        .encode({
          resourceMetrics: [
            {
              scopeMetrics: [
                {
                  metrics: [
                    { name: 'g', gauge: { dataPoints: [point()] } },
                    { name: 's', sum: { dataPoints: [point()] } },
                    { name: 'h', histogram: { dataPoints: [point()] } },
                    { name: 'e', exponentialHistogram: { dataPoints: [point()] } },
                    { name: 'q', summary: { dataPoints: [{ attributes: point().attributes }] } },
                  ],
                },
              ],
            },
          ],
        })
        .finish()
    );
    const report = scrubMetrics(request);

    const metrics = (request.resourceMetrics ?? [])[0].scopeMetrics?.[0].metrics ?? [];
    const kinds = [
      metrics[0].gauge,
      metrics[1].sum,
      metrics[2].histogram,
      metrics[3].exponentialHistogram,
      metrics[4].summary,
    ];
    for (const kind of kinds) {
      const scrubbed = (kind?.dataPoints ?? [])[0];
      expect(keysOf(scrubbed.attributes)).toEqual(['meatgeek.probe']);
      for (const exemplar of scrubbed.exemplars ?? []) {
        expect(keysOf(exemplar.filteredAttributes)).toEqual(['os.name']);
      }
    }
    // 5 data points lose user.email; 4 exemplars (summary has none) lose enduser.id.
    expect(report).toEqual({ items: 5, removedAttributes: 9 });
  });
});
