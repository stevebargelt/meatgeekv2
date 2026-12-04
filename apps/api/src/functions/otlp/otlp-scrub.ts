/**
 * #595 (#433 decision 9): what a signed-in client's telemetry may carry once it
 * reaches Azure Monitor. The client is not trusted to label itself or to keep
 * personal data out: every batch leaves here with `service.name` set by the
 * API and with only allow-listed attribute keys, at every level that carries
 * attributes (resource, scope, span, span event, span link, metric data point,
 * exemplar). A removed attribute is counted in the holder's
 * `droppedAttributesCount` where OTLP has one, so the loss is visible.
 *
 * Values of an allowed key are kept as sent, unless they nest a key-value list
 * (whose keys the allow-list never saw): then the attribute is removed. Free
 * text under an allowed key (`exception.message`) is kept. Span names, event names, metric
 * names and status messages are kept too: they are code-chosen labels, not
 * attributes.
 *
 * Works on the messages the protobuf codec decodes (otlp-codec.ts). A decoded
 * message's absent repeated field is a shared empty array on its prototype, so
 * nothing here mutates an array: each scrubbed list is a new one, assigned.
 */

/** What every client batch is labelled as, whatever it says. */
export const CLIENT_SERVICE_NAME = 'meatgeek-ios';

/**
 * The attribute keys a client may send. OpenTelemetry semantic conventions for
 * what the iOS app reports (#433 decision 9: URLSession spans, launch and
 * foreground timing, errors, Reading-to-screen latency), current and the older
 * HTTP names OpenTelemetry Swift's URLSession instrumentation still emits.
 * Left out on purpose: anything that can carry a query string or a person
 * (`url.full`, `http.url`, `http.target`, `url.query`, `enduser.*`,
 * `user.*`, `device.id`, `client.address`, `net.sock.*`).
 * @public Its spec loads this module with require(), which knip does not follow.
 */
export const ALLOWED_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([
  // Resource: the app and the phone.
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
  // HTTP client spans and metrics (current semantic conventions).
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
  // The same, in the older names.
  'http.method',
  'http.status_code',
  'http.scheme',
  'net.peer.name',
  'net.peer.port',
  // Errors.
  'error.type',
  'exception.type',
  'exception.message',
  'exception.escaped',
]);

/** The app's own attributes (`meatgeek.reading.lag_ms` and the like). */
const ALLOWED_ATTRIBUTE_PREFIX = 'meatgeek.';

const SERVICE_NAME = 'service.name';

/** @public Its spec loads this module with require(), which knip does not follow. */
export function isAllowedAttributeKey(key: string): boolean {
  return ALLOWED_ATTRIBUTE_KEYS.has(key) || key.startsWith(ALLOWED_ATTRIBUTE_PREFIX);
}

interface AnyValue {
  stringValue?: string | null;
  kvlistValue?: unknown;
  arrayValue?: { values?: AnyValue[] | null } | null;
}

export interface KeyValue {
  key?: string | null;
  value?: AnyValue | null;
}

/** A scalar, or a list of scalars. A key-value list carries keys of its own
 *  that the allow-list never saw, so an attribute holding one, at any depth,
 *  is removed with the rest. */
function isFlat(value: AnyValue | null | undefined): boolean {
  if (value?.kvlistValue) return false;
  return (value?.arrayValue?.values ?? []).every(item => !item.kvlistValue && !item.arrayValue);
}

interface Attributed {
  attributes?: KeyValue[] | null;
  droppedAttributesCount?: number | null;
}

interface Resource extends Attributed {}

interface Scope extends Attributed {
  name?: string | null;
  version?: string | null;
}

interface Span extends Attributed {
  events?: Attributed[] | null;
  links?: Attributed[] | null;
}

interface ScopeSpans {
  scope?: Scope | null;
  spans?: Span[] | null;
}

interface ResourceSpans {
  resource?: Resource | null;
  scopeSpans?: ScopeSpans[] | null;
}

export interface TracesRequest {
  resourceSpans?: ResourceSpans[] | null;
}

interface Exemplar {
  filteredAttributes?: KeyValue[] | null;
}

interface DataPoint {
  attributes?: KeyValue[] | null;
  exemplars?: Exemplar[] | null;
}

interface WithDataPoints {
  dataPoints?: DataPoint[] | null;
}

interface Metric {
  gauge?: WithDataPoints | null;
  sum?: WithDataPoints | null;
  histogram?: WithDataPoints | null;
  exponentialHistogram?: WithDataPoints | null;
  summary?: WithDataPoints | null;
}

interface ScopeMetrics {
  scope?: Scope | null;
  metrics?: Metric[] | null;
}

interface ResourceMetrics {
  resource?: Resource | null;
  scopeMetrics?: ScopeMetrics[] | null;
}

export interface MetricsRequest {
  resourceMetrics?: ResourceMetrics[] | null;
}

/** How much a scrub took out, for the log line. */
export interface ScrubReport {
  /** Spans (traces) or data points (metrics) forwarded. */
  items: number;
  /** Attributes removed, `service.name` from the client included. */
  removedAttributes: number;
}

class Counter {
  removed = 0;

  keep(attributes: KeyValue[] | null | undefined): KeyValue[] {
    const list = attributes ?? [];
    const kept = list.filter(
      kv => typeof kv.key === 'string' && isAllowedAttributeKey(kv.key) && isFlat(kv.value)
    );
    this.removed += list.length - kept.length;
    return kept;
  }

  scrub(holder: Attributed): void {
    const before = this.removed;
    holder.attributes = this.keep(holder.attributes);
    // Adding 0 leaves the wire bytes as they were: 0 is the field's default.
    holder.droppedAttributesCount = (holder.droppedAttributesCount ?? 0) + (this.removed - before);
  }

  /** The resource with only allowed keys, labelled as the client service. */
  resource(resource: Resource | null | undefined): Resource {
    const scrubbed: Resource = resource ?? {};
    this.scrub(scrubbed);
    scrubbed.attributes = [
      ...(scrubbed.attributes ?? []),
      { key: SERVICE_NAME, value: { stringValue: CLIENT_SERVICE_NAME } },
    ];
    return scrubbed;
  }
}

/** Scrubs a decoded ExportTraceServiceRequest in place and reports what it did. */
export function scrubTraces(request: TracesRequest): ScrubReport {
  const counter = new Counter();
  let items = 0;
  for (const resourceSpans of request.resourceSpans ?? []) {
    resourceSpans.resource = counter.resource(resourceSpans.resource);
    for (const scopeSpans of resourceSpans.scopeSpans ?? []) {
      if (scopeSpans.scope) counter.scrub(scopeSpans.scope);
      for (const span of scopeSpans.spans ?? []) {
        items += 1;
        counter.scrub(span);
        for (const event of span.events ?? []) counter.scrub(event);
        for (const link of span.links ?? []) counter.scrub(link);
      }
    }
  }
  return { items, removedAttributes: counter.removed };
}

/** Scrubs a decoded ExportMetricsServiceRequest in place and reports what it did. */
export function scrubMetrics(request: MetricsRequest): ScrubReport {
  const counter = new Counter();
  let items = 0;
  for (const resourceMetrics of request.resourceMetrics ?? []) {
    resourceMetrics.resource = counter.resource(resourceMetrics.resource);
    for (const scopeMetrics of resourceMetrics.scopeMetrics ?? []) {
      if (scopeMetrics.scope) counter.scrub(scopeMetrics.scope);
      for (const metric of scopeMetrics.metrics ?? []) {
        const kinds = [
          metric.gauge,
          metric.sum,
          metric.histogram,
          metric.exponentialHistogram,
          metric.summary,
        ];
        for (const kind of kinds) {
          for (const point of kind?.dataPoints ?? []) {
            items += 1;
            point.attributes = counter.keep(point.attributes);
            for (const exemplar of point.exemplars ?? []) {
              exemplar.filteredAttributes = counter.keep(exemplar.filteredAttributes);
            }
          }
        }
      }
    }
  }
  return { items, removedAttributes: counter.removed };
}
