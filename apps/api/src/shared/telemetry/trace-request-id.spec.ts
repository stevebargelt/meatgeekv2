import type { InvocationContext } from '@azure/functions';

// randomBytes is the real one unless a test queues another result.
const mockRandomBytes = jest.fn();
jest.mock('node:crypto', () => {
  const actual = jest.requireActual('node:crypto');
  mockRandomBytes.mockImplementation(actual.randomBytes);
  return { ...actual, randomBytes: (size: number) => mockRandomBytes(size) };
});

// The module is loaded inside each test (beforeEach), not when this file loads.
// StrykerJS counts a module-level constant (the traceparent regex, the header
// name) as covered only by the tests that load its module. Loaded at file load,
// those constants would count as covered only by suites that load main.ts in a
// test, and these tests would never run against their mutants.
let fns: typeof import('@azure/functions');
let subject: typeof import('./trace-request-id');
beforeEach(() => {
  jest.isolateModules(() => {
    fns = require('@azure/functions');
    subject = require('./trace-request-id');
  });
});

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`;

function invocation(trigger: string, traceParent?: string): InvocationContext {
  return new fns.InvocationContext({
    invocationId: 'inv-1',
    functionName: 'getCooks',
    traceContext: traceParent === undefined ? undefined : { traceParent },
    options: { trigger: { type: trigger, name: 'req' }, extraInputs: [], extraOutputs: [] },
  });
}

function postInvocation(result: unknown, trigger = 'httpTrigger', traceParent?: string) {
  return new fns.PostInvocationContext({
    invocationContext: invocation(trigger, traceParent),
    inputs: [],
    result,
  });
}

function headerOf(result: unknown, name: string): string | null {
  return new fns.HttpResponse(
    result as ConstructorParameters<typeof fns.HttpResponse>[0]
  ).headers.get(name);
}

function requestIdOf(result: unknown): string | null {
  return headerOf(result, 'X-Request-ID');
}

describe('traceIdOf', () => {
  it('reads the trace id from a W3C traceparent', () => {
    expect(subject.traceIdOf(TRACEPARENT)).toBe(TRACE_ID);
  });

  it('reads it from a traceparent with surrounding whitespace', () => {
    expect(subject.traceIdOf(` ${TRACEPARENT}\t`)).toBe(TRACE_ID);
  });

  it.each([
    undefined,
    '',
    'not-a-traceparent',
    `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`,
    `00-${TRACE_ID.toUpperCase()}-00f067aa0ba902b7-01`,
    `ff-${TRACE_ID}-00f067aa0ba902b7-01`,
    // The whole-string anchors, and each field's length.
    `x${TRACEPARENT}`,
    `${TRACEPARENT}-extra`,
    `0-${TRACE_ID}-00f067aa0ba902b7-01`,
    `00-a-00f067aa0ba902b7-01`,
    `00-${TRACE_ID}-a-01`,
    `00-${TRACE_ID}-00f067aa0ba902b7-1`,
  ])('returns undefined for %p', value => {
    expect(subject.traceIdOf(value)).toBeUndefined();
  });
});

describe('stampTraceRequestId', () => {
  it("replaces the handler's X-Request-ID with the trace id of the request's traceparent", () => {
    const hook = postInvocation(
      {
        status: 200,
        headers: { 'X-Request-ID': 'caller-req-1', 'Content-Type': 'application/json' },
      },
      'httpTrigger',
      TRACEPARENT
    );

    subject.stampTraceRequestId(hook);

    expect(requestIdOf(hook.result)).toBe(TRACE_ID);
    expect(headerOf(hook.result, 'Content-Type')).toBe('application/json');
    expect((hook.result as { status: number }).status).toBe(200);
  });

  it('returns a valid new trace id when the request has no traceparent', () => {
    const first = postInvocation({ status: 204 });
    const second = postInvocation({ status: 204 });

    subject.stampTraceRequestId(first);
    subject.stampTraceRequestId(second);

    const id = requestIdOf(first.result);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(id).not.toBe('0'.repeat(32));
    expect(requestIdOf(second.result)).not.toBe(id);
  });

  it('never returns the all-zero trace id, which W3C reserves as invalid', () => {
    mockRandomBytes
      .mockImplementationOnce(() => Buffer.alloc(16))
      .mockImplementationOnce(() => Buffer.from(TRACE_ID, 'hex'));
    const hook = postInvocation({ status: 204 });

    subject.stampTraceRequestId(hook);

    expect(requestIdOf(hook.result)).toBe(TRACE_ID);
  });

  it('stamps an HttpResponse instance', () => {
    const hook = postInvocation(new fns.HttpResponse({ status: 401 }), 'httpTrigger', TRACEPARENT);

    subject.stampTraceRequestId(hook);

    expect(hook.result).toBeInstanceOf(fns.HttpResponse);
    expect((hook.result as InstanceType<typeof fns.HttpResponse>).headers.get('X-Request-ID')).toBe(
      TRACE_ID
    );
  });

  it('stamps a handler that returned nothing', () => {
    const hook = postInvocation(undefined, 'httpTrigger', TRACEPARENT);

    subject.stampTraceRequestId(hook);

    expect(requestIdOf(hook.result)).toBe(TRACE_ID);
  });

  it('leaves the result of a non-HTTP trigger alone', () => {
    const result = { anything: 1 };
    const hook = postInvocation(result, 'timerTrigger', TRACEPARENT);

    subject.stampTraceRequestId(hook);

    expect(hook.result).toBe(result);
  });
});

describe('withRequestId', () => {
  it('keeps the body and every other header', () => {
    const result = subject.withRequestId(
      {
        status: 409,
        jsonBody: { error: 'CONFLICT' },
        headers: [['x-meatgeek-request-charge', '1.5']],
      },
      TRACE_ID
    ) as { status: number; jsonBody: unknown };

    expect(result.status).toBe(409);
    expect(result.jsonBody).toEqual({ error: 'CONFLICT' });
    expect(requestIdOf(result)).toBe(TRACE_ID);
    expect(headerOf(result, 'x-meatgeek-request-charge')).toBe('1.5');
  });

  // The web app is another origin: without this a browser hides X-Request-ID
  // from fetch, and its problem messages could not show the trace id.
  it.each([
    ['a plain result', () => ({ status: 500 })],
    ['an HttpResponse', () => new fns.HttpResponse({ status: 500 })],
  ])('exposes X-Request-ID to a cross-origin caller on %s', (_name, result) => {
    expect(
      headerOf(subject.withRequestId(result(), TRACE_ID), 'Access-Control-Expose-Headers')
    ).toBe('X-Request-ID');
  });

  it('keeps headers the handler already exposed', () => {
    const result = subject.withRequestId(
      { status: 200, headers: { 'Access-Control-Expose-Headers': 'x-meatgeek-request-charge' } },
      TRACE_ID
    );

    expect(headerOf(result, 'Access-Control-Expose-Headers')).toBe(
      'x-meatgeek-request-charge, X-Request-ID'
    );
  });

  it('does not list X-Request-ID twice', () => {
    const result = subject.withRequestId(
      { status: 200, headers: { 'Access-Control-Expose-Headers': 'x-request-id' } },
      TRACE_ID
    );

    expect(headerOf(result, 'Access-Control-Expose-Headers')).toBe('x-request-id');
  });

  it('finds X-Request-ID after a comma and a space in the exposed list', () => {
    const exposed = 'x-meatgeek-request-charge, X-Request-ID';
    const result = subject.withRequestId(
      { status: 200, headers: { 'Access-Control-Expose-Headers': exposed } },
      TRACE_ID
    );

    expect(headerOf(result, 'Access-Control-Expose-Headers')).toBe(exposed);
  });

  it('names the header X-Request-ID', () => {
    expect(subject.REQUEST_ID_HEADER).toBe('X-Request-ID');
  });
});
