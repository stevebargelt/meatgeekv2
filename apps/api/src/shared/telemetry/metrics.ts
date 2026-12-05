import { metrics, ValueType, type Attributes, type Meter } from '@opentelemetry/api';

/**
 * #578 — every OpenTelemetry metric the API emits, in one place: its name,
 * instrument, unit and the attributes it may carry. App Insights stores each in
 * `customMetrics` under `name`, with the attributes in `customDimensions`.
 *
 * Metrics are aggregated in the worker and exported whole; trace sampling
 * (`samplingRatio` in setup.ts) never drops a measurement, so the counts are
 * exact at any sampling rate (#433 decision 1). No attribute ever carries a
 * device token, a channel id, a User id or a Device id.
 *
 * RED (#433, #578):
 * - each non-HTTP trigger, through {@link withTriggerMetrics}: one
 *   `meatgeek.trigger.invocations` and one `meatgeek.trigger.duration_ms` per
 *   invocation, tagged with the Function's name and `success` or `error` (the
 *   handler threw, so the host counts a failure and may retry);
 * - each APNs push, through {@link recordApnsPush} from the APNs client: one
 *   `meatgeek.apns.pushes` and one `meatgeek.apns.push_duration_ms`, tagged
 *   `accepted` (200), `rejected` (any other answer, with Apple's `reason` and
 *   the HTTP status) or `error` (no answer, or no provider token). The
 *   duration includes getting the provider token.
 *
 * The three lag histograms (HAR-150, #244) are listed here too; their
 * recording stays with the code that measures them.
 */


export interface MetricDefinition {
  readonly name: string;
  readonly instrument: 'counter' | 'histogram';
  readonly unit: string;
  readonly description: string;
  /** Every attribute key the metric may carry. */
  readonly attributes: readonly string[];
}

export const API_METRICS = {
  triggerInvocations: {
    name: 'meatgeek.trigger.invocations',
    instrument: 'counter',
    unit: '{invocation}',
    description: 'Invocations of a non-HTTP trigger, by Function and outcome',
    attributes: ['trigger', 'outcome'],
  },
  triggerDuration: {
    name: 'meatgeek.trigger.duration_ms',
    instrument: 'histogram',
    unit: 'ms',
    description: 'Duration of a non-HTTP trigger invocation, by Function and outcome',
    attributes: ['trigger', 'outcome'],
  },
  apnsPushes: {
    name: 'meatgeek.apns.pushes',
    instrument: 'counter',
    unit: '{push}',
    description: 'Pushes sent to APNs, by delivery, push type and outcome',
    attributes: ['delivery', 'push_type', 'outcome', 'reason', 'status'],
  },
  apnsPushDuration: {
    name: 'meatgeek.apns.push_duration_ms',
    instrument: 'histogram',
    unit: 'ms',
    description: 'Time from starting a push (provider token included) to APNs answering',
    attributes: ['delivery', 'push_type', 'outcome', 'reason', 'status'],
  },
  readingPushLag: {
    name: 'meatgeek.reading.push_lag_ms',
    instrument: 'histogram',
    unit: 'ms',
    description: 'Time from the reading timestamp (device clock) to its push to the owner',
    attributes: ['negative', 'late'],
  },
  readingHubLag: {
    name: 'meatgeek.reading.hub_lag_ms',
    instrument: 'histogram',
    unit: 'ms',
    description: 'Time from the reading timestamp (device clock) to IoT Hub enqueuing it',
    attributes: ['negative'],
  },
  alertAcceptLag: {
    name: 'meatgeek.alert.accept_lag_ms',
    instrument: 'histogram',
    unit: 'ms',
    description: 'Time from a target being reached (device clock) to APNs accepting its alert',
    attributes: ['late'],
  },
} as const satisfies Record<string, MetricDefinition>;

/** The meter and the clock RED durations are measured with. */
export interface MetricsDeps {
  readonly meter: Meter;
  /** A monotonic time in ms; only differences are used. */
  now(): number;
}

export const defaultMetricsDeps: MetricsDeps = {
  // Read at call time, not at import: the metrics API has no proxy provider, so
  // a meter taken before useAzureMonitor registers the global one stays a no-op.
  // The same meter name the lag histograms use (broadcast-temperature.ts,
  // cooks/notifications/notifications.ts, which reads it from here); its spec pins it.
  get meter() {
    return metrics.getMeter('meatgeek-api');
  },
  now: () => performance.now(),
};

function counter(meter: Meter, definition: MetricDefinition) {
  return meter.createCounter(definition.name, {
    description: definition.description,
    unit: definition.unit,
    valueType: ValueType.INT,
  });
}

function histogram(meter: Meter, definition: MetricDefinition) {
  return meter.createHistogram(definition.name, {
    description: definition.description,
    unit: definition.unit,
    valueType: ValueType.INT,
  });
}

/** One count and one duration. Never throws: a failing meter costs the
 *  measurement, not the work measured. The count does not depend on the clock;
 *  with no start time (see {@link startTimer}) or a failing clock, the
 *  duration is left out rather than made up. */
function recordRed(
  deps: MetricsDeps,
  count: MetricDefinition,
  duration: MetricDefinition,
  startedAt: StartedAt,
  attributes: Attributes
): void {
  try {
    counter(deps.meter, count).add(1, attributes);
  } catch {
    // Measurement only.
  }
  if (startedAt === undefined) {
    return;
  }
  try {
    const elapsed = Math.max(0, Math.round(deps.now() - startedAt));
    histogram(deps.meter, duration).record(elapsed, attributes);
  } catch {
    // Measurement only.
  }
}

/** When a measurement started; `undefined` when the clock could not say. */
export type StartedAt = number | undefined;

/** Starts a measurement; `undefined` when the clock fails, so the caller never
 *  throws and no duration is recorded against a made-up start. */
export function startTimer(deps: MetricsDeps): StartedAt {
  try {
    return deps.now();
  } catch {
    return undefined;
  }
}

type TriggerOutcome = 'success' | 'error';

/**
 * Wraps a non-HTTP trigger's handler so each invocation is counted and timed,
 * tagged with `trigger` (the registered Function name) and its outcome. The
 * handler's result and error pass through unchanged.
 */
export function withTriggerMetrics<A extends unknown[], R>(
  trigger: string,
  handler: (...args: A) => Promise<R>,
  deps: MetricsDeps = defaultMetricsDeps
): (...args: A) => Promise<R> {
  const measured = async (...args: A): Promise<R> => {
    const startedAt = startTimer(deps);
    let outcome: TriggerOutcome = 'error';
    try {
      const result = await handler(...args);
      outcome = 'success';
      return result;
    } finally {
      recordRed(deps, API_METRICS.triggerInvocations, API_METRICS.triggerDuration, startedAt, {
        trigger,
        outcome,
      });
    }
  };
  measuredTriggers.set(measured, { trigger, handler });
  return measured;
}

/** Each wrapped handler's trigger name and the handler it wraps. */
const measuredTriggers = new WeakMap<
  (...args: never[]) => unknown,
  { readonly trigger: string; readonly handler: (...args: never[]) => unknown }
>();

/**
 * The trigger name and inner handler of a handler {@link withTriggerMetrics}
 * returned; `undefined` for any other function. For the registration tests.
 */
export function triggerMetricsOf(
  handler: unknown
): { readonly trigger: string; readonly handler: unknown } | undefined {
  // A WeakMap answers undefined for any key it lacks, a non-function included.
  return measuredTriggers.get(handler as (...args: never[]) => unknown);
}

/** `device`: one phone, by its token. `broadcast`: every Live Activity on a channel. */
export type ApnsDelivery = 'device' | 'broadcast';

export type ApnsPushOutcome =
  | { readonly outcome: 'accepted' }
  | { readonly outcome: 'rejected'; readonly status: number; readonly reason?: string }
  | { readonly outcome: 'error' };

/** Records one APNs push, timed from `startedAt` (see {@link startTimer}). */
export function recordApnsPush(
  deps: MetricsDeps,
  startedAt: StartedAt,
  push: { readonly delivery: ApnsDelivery; readonly pushType: string },
  result: ApnsPushOutcome
): void {
  const attributes: Attributes = {
    delivery: push.delivery,
    push_type: push.pushType,
    outcome: result.outcome,
  };
  if (result.outcome === 'rejected') {
    attributes['status'] = result.status;
    if (result.reason !== undefined) {
      attributes['reason'] = result.reason;
    }
  }
  recordRed(deps, API_METRICS.apnsPushes, API_METRICS.apnsPushDuration, startedAt, attributes);
}
