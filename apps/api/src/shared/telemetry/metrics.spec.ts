/**
 * #578 — RED metrics, read back through a real OpenTelemetry SDK meter with an
 * in-memory reader. The clock is a variable the test sets.
 */
import { metrics, type Meter } from '@opentelemetry/api';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';

import {
  API_METRICS,
  recordApnsPush,
  startTimer,
  triggerMetricsOf,
  withTriggerMetrics,
  type MetricsDeps,
} from './metrics';
import { inMemoryMetrics, type CollectedPoint } from './metrics.testing';

const brokenMeter = {
  createCounter: () => {
    throw new Error('meter broken');
  },
  createHistogram: () => {
    throw new Error('meter broken');
  },
} as unknown as Meter;

/** A reader for the global provider; the test collects from it directly. */
class InMemoryMetricExporterReader extends MetricReader {
  protected onShutdown(): Promise<void> {
    return Promise.resolve();
  }
  protected onForceFlush(): Promise<void> {
    return Promise.resolve();
  }
}

function named(points: CollectedPoint[], name: string): CollectedPoint[] {
  return points.filter(p => p.name === name);
}

describe('API_METRICS', () => {
  it('names each metric once, under meatgeek.', () => {
    const names = Object.values(API_METRICS).map(m => m.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(name).toMatch(/^meatgeek\.[a-z_.]+$/);
    }
  });

  it('keeps durations in ms and the RED pairs on the same attributes', () => {
    expect(API_METRICS.triggerDuration.unit).toBe('ms');
    expect(API_METRICS.apnsPushDuration.unit).toBe('ms');
    expect(API_METRICS.triggerDuration.attributes).toEqual(
      API_METRICS.triggerInvocations.attributes
    );
    expect(API_METRICS.apnsPushDuration.attributes).toEqual(API_METRICS.apnsPushes.attributes);
  });
});

describe('withTriggerMetrics', () => {
  it('counts and times a successful invocation, tagged with the trigger', async () => {
    const telemetry = inMemoryMetrics();
    const handler = withTriggerMetrics(
      'deviceSilence',
      async (input: string) => {
        telemetry.deps.time += 42;
        return `done ${input}`;
      },
      telemetry.deps
    );
    telemetry.deps.time = 1000;

    await expect(handler('x')).resolves.toBe('done x');

    const points = await telemetry.collect();
    const attributes = { trigger: 'deviceSilence', outcome: 'success' };
    expect(named(points, API_METRICS.triggerInvocations.name)).toEqual([
      { name: 'meatgeek.trigger.invocations', unit: '{invocation}', attributes, value: 1 },
    ]);
    expect(named(points, API_METRICS.triggerDuration.name)).toEqual([
      { name: 'meatgeek.trigger.duration_ms', unit: 'ms', attributes, count: 1, sum: 42 },
    ]);
  });

  it('counts a throw as an error and rethrows it unchanged', async () => {
    const telemetry = inMemoryMetrics();
    const failure = new Error('cosmos down');
    const handler = withTriggerMetrics(
      'rollupTemperatures',
      async () => {
        telemetry.deps.time += 7;
        throw failure;
      },
      telemetry.deps
    );

    await expect(handler()).rejects.toBe(failure);

    const points = await telemetry.collect();
    const attributes = { trigger: 'rollupTemperatures', outcome: 'error' };
    expect(named(points, API_METRICS.triggerInvocations.name)).toEqual([
      expect.objectContaining({ attributes, value: 1 }),
    ]);
    expect(named(points, API_METRICS.triggerDuration.name)).toEqual([
      expect.objectContaining({ attributes, count: 1, sum: 7 }),
    ]);
  });

  it('keeps each trigger and outcome apart across invocations', async () => {
    const telemetry = inMemoryMetrics();
    let fail = false;
    const handler = withTriggerMetrics(
      'broadcastTemperature',
      async () => {
        if (fail) throw new Error('boom');
      },
      telemetry.deps
    );
    const other = withTriggerMetrics('deviceSilence', async () => undefined, telemetry.deps);

    await handler();
    await handler();
    fail = true;
    await expect(handler()).rejects.toThrow('boom');
    await other();

    const counts = named(await telemetry.collect(), API_METRICS.triggerInvocations.name).map(p => [
      p.attributes['trigger'],
      p.attributes['outcome'],
      p.value,
    ]);
    expect(counts).toEqual(
      expect.arrayContaining([
        ['broadcastTemperature', 'success', 2],
        ['broadcastTemperature', 'error', 1],
        ['deviceSilence', 'success', 1],
      ])
    );
    expect(counts).toHaveLength(3);
  });

  it('still runs the handler and returns its result when the meter and clock throw', async () => {
    const deps: MetricsDeps = {
      meter: brokenMeter,
      now: () => {
        throw new Error('clock broken');
      },
    };
    const handler = withTriggerMetrics('deviceSilence', async () => 'ok', deps);
    await expect(handler()).resolves.toBe('ok');
  });

  it('counts the invocation but records no duration when the clock fails at the start', async () => {
    const telemetry = inMemoryMetrics();
    let clockBroken = true;
    const deps: MetricsDeps = {
      meter: telemetry.deps.meter,
      now: () => {
        if (clockBroken) throw new Error('clock broken');
        return 5_000_000;
      },
    };
    const handler = withTriggerMetrics(
      'deviceSilence',
      async () => {
        clockBroken = false;
      },
      deps
    );

    await handler();

    const points = await telemetry.collect();
    expect(named(points, API_METRICS.triggerInvocations.name)).toEqual([
      expect.objectContaining({
        attributes: { trigger: 'deviceSilence', outcome: 'success' },
        value: 1,
      }),
    ]);
    expect(named(points, API_METRICS.triggerDuration.name)).toEqual([]);
  });

  it('records on the meatgeek-api meter, beside the lag histograms, by default', async () => {
    const reader = new InMemoryMetricExporterReader();
    const provider = new MeterProvider({ readers: [reader] });
    metrics.setGlobalMeterProvider(provider);
    try {
      await withTriggerMetrics('deviceSilence', async () => undefined)();
      const { resourceMetrics } = await reader.collect();
      expect(resourceMetrics.scopeMetrics.map(s => s.scope.name)).toEqual(['meatgeek-api']);
    } finally {
      metrics.disable();
    }
  });

  it('is found by its trigger and inner handler', () => {
    const inner = async () => undefined;
    const handler = withTriggerMetrics('deviceSilence', inner);
    expect(triggerMetricsOf(handler)).toEqual({ trigger: 'deviceSilence', handler: inner });
    expect(triggerMetricsOf(inner)).toBeUndefined();
    expect(triggerMetricsOf('deviceSilence')).toBeUndefined();
  });
});

describe('recordApnsPush', () => {
  it('tags an accepted push with delivery and push type only', async () => {
    const telemetry = inMemoryMetrics();
    telemetry.deps.time = 50;
    const startedAt = startTimer(telemetry.deps);
    telemetry.deps.time = 230;

    recordApnsPush(
      telemetry.deps,
      startedAt,
      { delivery: 'device', pushType: 'alert' },
      { outcome: 'accepted' }
    );

    const points = await telemetry.collect();
    const attributes = { delivery: 'device', push_type: 'alert', outcome: 'accepted' };
    expect(named(points, API_METRICS.apnsPushes.name)).toEqual([
      { name: 'meatgeek.apns.pushes', unit: '{push}', attributes, value: 1 },
    ]);
    expect(named(points, API_METRICS.apnsPushDuration.name)).toEqual([
      { name: 'meatgeek.apns.push_duration_ms', unit: 'ms', attributes, count: 1, sum: 180 },
    ]);
  });

  it("tags a rejection with Apple's status and reason", async () => {
    const telemetry = inMemoryMetrics();
    recordApnsPush(
      telemetry.deps,
      startTimer(telemetry.deps),
      { delivery: 'broadcast', pushType: 'liveactivity' },
      { outcome: 'rejected', status: 400, reason: 'BadChannelId' }
    );
    recordApnsPush(
      telemetry.deps,
      startTimer(telemetry.deps),
      { delivery: 'device', pushType: 'alert' },
      { outcome: 'rejected', status: 503 }
    );

    const points = named(await telemetry.collect(), API_METRICS.apnsPushes.name);
    // Strict: a push with no reason has no `reason` key at all.
    expect(points.map(p => p.attributes)).toStrictEqual([
      {
        delivery: 'broadcast',
        push_type: 'liveactivity',
        outcome: 'rejected',
        status: 400,
        reason: 'BadChannelId',
      },
      { delivery: 'device', push_type: 'alert', outcome: 'rejected', status: 503 },
    ]);
  });

  it('records only attributes the registry lists', async () => {
    const telemetry = inMemoryMetrics();
    recordApnsPush(
      telemetry.deps,
      0,
      { delivery: 'device', pushType: 'alert' },
      { outcome: 'rejected', status: 410, reason: 'Unregistered' }
    );
    recordApnsPush(
      telemetry.deps,
      0,
      { delivery: 'device', pushType: 'alert' },
      { outcome: 'error' }
    );
    await withTriggerMetrics('deviceSilence', async () => undefined, telemetry.deps)();

    const registry = new Map<string, readonly string[]>(
      Object.values(API_METRICS).map(m => [m.name, m.attributes])
    );
    const points = await telemetry.collect();
    expect(points.length).toBeGreaterThan(0);
    for (const point of points) {
      expect(registry.get(point.name)).toEqual(
        expect.arrayContaining(Object.keys(point.attributes))
      );
    }
  });

  it('never throws when the meter does', () => {
    expect(() =>
      recordApnsPush(
        { meter: brokenMeter, now: () => 0 },
        0,
        { delivery: 'device', pushType: 'alert' },
        { outcome: 'error' }
      )
    ).not.toThrow();
  });
});
