import type { Attributes } from '@opentelemetry/api';
import {
  DataPointType,
  MeterProvider,
  MetricReader,
  type DataPoint,
  type Histogram,
} from '@opentelemetry/sdk-metrics';

import { METER_NAME, type MetricsDeps } from './metrics';

/** A reader that exports nothing; tests call {@link collectPoints}. */
class InMemoryReader extends MetricReader {
  protected onShutdown(): Promise<void> {
    return Promise.resolve();
  }
  protected onForceFlush(): Promise<void> {
    return Promise.resolve();
  }
}

/** One collected data point: a counter's sum, or a histogram's count and sum. */
export interface CollectedPoint {
  readonly name: string;
  readonly unit: string;
  readonly attributes: Attributes;
  /** A counter's value. */
  readonly value?: number;
  /** A histogram's count and sum. */
  readonly count?: number;
  readonly sum?: number;
}

/**
 * A real OpenTelemetry SDK meter with an in-memory reader, and a clock the
 * test sets. `collect()` answers every data point recorded so far.
 */
export function inMemoryMetrics(): {
  deps: MetricsDeps & { time: number };
  collect(): Promise<CollectedPoint[]>;
} {
  const reader = new InMemoryReader();
  const provider = new MeterProvider({ readers: [reader] });
  const deps = {
    meter: provider.getMeter(METER_NAME),
    time: 0,
    now(): number {
      return deps.time;
    },
  };
  return {
    deps,
    async collect() {
      const { resourceMetrics } = await reader.collect();
      const points: CollectedPoint[] = [];
      for (const scope of resourceMetrics.scopeMetrics) {
        for (const metric of scope.metrics) {
          for (const point of metric.dataPoints as DataPoint<number | Histogram>[]) {
            const base = {
              name: metric.descriptor.name,
              unit: metric.descriptor.unit,
              attributes: point.attributes,
            };
            if (metric.dataPointType === DataPointType.HISTOGRAM) {
              const value = point.value as Histogram;
              points.push({ ...base, count: value.count, sum: value.sum });
            } else {
              points.push({ ...base, value: point.value as number });
            }
          }
        }
      }
      return points;
    },
  };
}
