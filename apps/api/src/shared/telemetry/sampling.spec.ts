// What the Azure Monitor distro builds from the sampler settings setup.ts
// writes (OTEL_TRACES_SAMPLER=parentbased_trace_id_ratio). Uses the distro's
// own EnvConfig, unmocked, so an upgrade that stops honouring the setting fails
// here. EnvConfig is internal (not in the package's exports), hence the path.
import path from 'node:path';
import { ROOT_CONTEXT, SpanKind, TraceFlags, trace } from '@opentelemetry/api';
import type { Sampler } from '@opentelemetry/sdk-trace-base';

// SamplingDecision values (@opentelemetry/sdk-trace-base).
const NOT_RECORD = 0;
const RECORD_AND_SAMPLED = 2;

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

function distroSampler(sampler: string, arg: string): Sampler | undefined {
  const root = path.dirname(require.resolve('@azure/monitor-opentelemetry/package.json'));
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { EnvConfig } = require(path.join(root, 'dist/commonjs/shared/envConfig.js'));
  const saved = {
    s: process.env['OTEL_TRACES_SAMPLER'],
    a: process.env['OTEL_TRACES_SAMPLER_ARG'],
  };
  process.env['OTEL_TRACES_SAMPLER'] = sampler;
  process.env['OTEL_TRACES_SAMPLER_ARG'] = arg;
  try {
    return new EnvConfig().sampler;
  } finally {
    if (saved.s === undefined) delete process.env['OTEL_TRACES_SAMPLER'];
    else process.env['OTEL_TRACES_SAMPLER'] = saved.s;
    if (saved.a === undefined) delete process.env['OTEL_TRACES_SAMPLER_ARG'];
    else process.env['OTEL_TRACES_SAMPLER_ARG'] = saved.a;
  }
}

function remoteParent(flags: TraceFlags) {
  return trace.setSpanContext(ROOT_CONTEXT, {
    traceId: TRACE_ID,
    spanId: '00f067aa0ba902b7',
    traceFlags: flags,
    isRemote: true,
  });
}

function decide(sampler: Sampler, context = ROOT_CONTEXT): number {
  return sampler.shouldSample(context, TRACE_ID, 'GET /api/cooks', SpanKind.SERVER, {}, [])
    .decision;
}

describe('the distro sampler for parentbased_trace_id_ratio', () => {
  it('does not record a trace whose inbound traceparent has the sampled flag off, even at ratio 1', () => {
    const sampler = distroSampler('parentbased_trace_id_ratio', '1');
    expect(sampler).toBeDefined();
    expect(decide(sampler as Sampler, remoteParent(TraceFlags.NONE))).toBe(NOT_RECORD);
  });

  it('records a trace whose inbound traceparent is sampled, even at a ratio that keeps none it starts', () => {
    const sampler = distroSampler('parentbased_trace_id_ratio', '0') as Sampler;
    expect(decide(sampler, remoteParent(TraceFlags.SAMPLED))).toBe(RECORD_AND_SAMPLED);
  });

  it('keeps every trace it starts at ratio 1 (dev)', () => {
    const sampler = distroSampler('parentbased_trace_id_ratio', '1') as Sampler;
    expect(decide(sampler)).toBe(RECORD_AND_SAMPLED);
  });
});
