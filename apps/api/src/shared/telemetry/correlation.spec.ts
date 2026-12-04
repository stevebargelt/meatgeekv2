import { trace } from '@opentelemetry/api';

import { extractCorrelation, getStandardDimensions, remoteParentContext } from './correlation';

const VALID_TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';

describe('extractCorrelation', () => {
  it('returns the correlation.id and traceparent from applicationProperties', () => {
    const result = extractCorrelation(
      {
        'correlation.id': 'corr-xyz',
        traceparent: VALID_TRACEPARENT,
      },
      'inv-1'
    );

    expect(result.correlationId).toBe('corr-xyz');
    expect(result.traceparent).toBe(VALID_TRACEPARENT);
  });

  it('falls back to the invocationId when correlation.id is missing', () => {
    const result = extractCorrelation({ traceparent: VALID_TRACEPARENT }, 'inv-42');

    expect(result.correlationId).toBe('inv-42');
    expect(result.traceparent).toBe(VALID_TRACEPARENT);
  });

  it('falls back to the invocationId when applicationProperties is undefined', () => {
    const result = extractCorrelation(undefined, 'inv-7');

    expect(result.correlationId).toBe('inv-7');
    expect(result.traceparent).toBeUndefined();
  });

  it('drops a malformed traceparent without throwing', () => {
    const result = extractCorrelation(
      { 'correlation.id': 'corr-xyz', traceparent: 'not-a-traceparent' },
      'inv-1'
    );

    expect(result.correlationId).toBe('corr-xyz');
    expect(result.traceparent).toBeUndefined();
  });

  it('drops a non-string traceparent without throwing', () => {
    const result = extractCorrelation(
      { 'correlation.id': 'corr-xyz', traceparent: 12345 },
      'inv-1'
    );

    expect(result.traceparent).toBeUndefined();
  });
});

// The module is loaded inside each test here, not when this file loads.
// StrykerJS counts a module-level constant (the two property names) as covered
// only by the tests that load its module; loaded at file load, they would count
// as covered only by suites that load main.ts in a test, and the tests above
// would never run against their mutants.
describe('extractCorrelation reads the IoT Hub property names the device sends', () => {
  let subject: typeof import('./correlation');
  beforeEach(() => {
    jest.isolateModules(() => {
      subject = require('./correlation');
    });
  });

  it('reads the correlation id from the "correlation.id" property', () => {
    expect(subject.extractCorrelation({ 'correlation.id': 'corr-abc' }, 'inv-1')).toEqual({
      correlationId: 'corr-abc',
      traceparent: undefined,
    });
  });

  it('reads the W3C trace context from the "traceparent" property', () => {
    expect(subject.extractCorrelation({ traceparent: VALID_TRACEPARENT }, 'inv-1')).toEqual({
      correlationId: 'inv-1',
      traceparent: VALID_TRACEPARENT,
    });
  });

  it('reads neither from a property with an empty name', () => {
    expect(subject.extractCorrelation({ '': VALID_TRACEPARENT }, 'inv-1')).toEqual({
      correlationId: 'inv-1',
      traceparent: undefined,
    });
  });
});

describe('getStandardDimensions', () => {
  afterEach(() => {
    delete process.env['ENVIRONMENT'];
  });

  it('emits exactly the six standard keys with the extracted correlation values', () => {
    process.env['ENVIRONMENT'] = 'prod';
    const { correlationId } = extractCorrelation(
      { 'correlation.id': 'corr-xyz', traceparent: VALID_TRACEPARENT },
      'inv-1'
    );

    const dims = getStandardDimensions({
      deviceId: 'meatgeek3',
      correlationId,
      cookId: 'cook-abc-123',
      processingPath: 'realtime',
      component: 'function',
    });

    expect(Object.keys(dims).sort()).toEqual(
      [
        'component',
        'cook.id',
        'correlation.id',
        'device.id',
        'environment',
        'processing.path',
      ].sort()
    );
    expect(dims).toEqual({
      'device.id': 'meatgeek3',
      'cook.id': 'cook-abc-123',
      'correlation.id': 'corr-xyz',
      'processing.path': 'realtime',
      component: 'function',
      environment: 'prod',
    });
  });

  it('defaults cook.id to "none" and reads environment from ENVIRONMENT', () => {
    process.env['ENVIRONMENT'] = 'staging';

    const dims = getStandardDimensions({
      deviceId: 'meatgeek3',
      correlationId: 'corr-xyz',
    });

    expect(dims['cook.id']).toBe('none');
    expect(dims['environment']).toBe('staging');
    // Sensible receive-path defaults for the offline helper.
    expect(dims['processing.path']).toBe('realtime');
    expect(dims['component']).toBe('function');
  });

  it('defaults environment to "dev" when ENVIRONMENT is unset', () => {
    const dims = getStandardDimensions({
      deviceId: 'meatgeek3',
      correlationId: 'corr-xyz',
    });

    expect(dims['environment']).toBe('dev');
  });
});

describe('remoteParentContext (#222)', () => {
  it('names the traceparent span as a remote, sampled parent', () => {
    const ctx = remoteParentContext('00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01');
    expect(ctx && trace.getSpanContext(ctx)).toEqual({
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      traceFlags: 1,
      isRemote: true,
    });
  });

  it.each([
    undefined,
    'garbage',
    '00-00000000000000000000000000000000-b7ad6b7169203331-01',
    '00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01',
  ])('gives undefined for %p', value => {
    expect(remoteParentContext(value)).toBeUndefined();
  });
});
