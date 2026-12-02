import { HttpResponse, InvocationContext, PostInvocationContext } from '@azure/functions';
import { stampTraceRequestId, traceIdOf, withRequestId } from './trace-request-id';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`;

function invocation(trigger: string, traceParent?: string): InvocationContext {
  return new InvocationContext({
    invocationId: 'inv-1',
    functionName: 'getCooks',
    traceContext: traceParent === undefined ? undefined : { traceParent },
    options: { trigger: { type: trigger, name: 'req' }, extraInputs: [], extraOutputs: [] },
  });
}

function postInvocation(result: unknown, trigger = 'httpTrigger', traceParent?: string) {
  return new PostInvocationContext({
    invocationContext: invocation(trigger, traceParent),
    inputs: [],
    result,
  });
}

function requestIdOf(result: unknown): string | null {
  return new HttpResponse(result as ConstructorParameters<typeof HttpResponse>[0]).headers.get(
    'X-Request-ID'
  );
}

describe('traceIdOf', () => {
  it('reads the trace id from a W3C traceparent', () => {
    expect(traceIdOf(TRACEPARENT)).toBe(TRACE_ID);
  });

  it.each([
    undefined,
    '',
    'not-a-traceparent',
    `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`,
    `00-${TRACE_ID.toUpperCase()}-00f067aa0ba902b7-01`,
    `ff-${TRACE_ID}-00f067aa0ba902b7-01`,
  ])('returns undefined for %p', (value) => {
    expect(traceIdOf(value)).toBeUndefined();
  });
});

describe('stampTraceRequestId', () => {
  it("replaces the handler's X-Request-ID with the trace id of the request's traceparent", () => {
    const hook = postInvocation(
      { status: 200, headers: { 'X-Request-ID': 'caller-req-1', 'Content-Type': 'application/json' } },
      'httpTrigger',
      TRACEPARENT
    );

    stampTraceRequestId(hook);

    expect(requestIdOf(hook.result)).toBe(TRACE_ID);
    expect(new HttpResponse(hook.result as never).headers.get('Content-Type')).toBe('application/json');
    expect((hook.result as { status: number }).status).toBe(200);
  });

  it('returns a valid new trace id when the request has no traceparent', () => {
    const first = postInvocation({ status: 204 });
    const second = postInvocation({ status: 204 });

    stampTraceRequestId(first);
    stampTraceRequestId(second);

    const id = requestIdOf(first.result);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(id).not.toBe('0'.repeat(32));
    expect(requestIdOf(second.result)).not.toBe(id);
  });

  it('stamps an HttpResponse instance', () => {
    const hook = postInvocation(new HttpResponse({ status: 401 }), 'httpTrigger', TRACEPARENT);

    stampTraceRequestId(hook);

    expect((hook.result as HttpResponse).headers.get('X-Request-ID')).toBe(TRACE_ID);
  });

  it('stamps a handler that returned nothing', () => {
    const hook = postInvocation(undefined, 'httpTrigger', TRACEPARENT);

    stampTraceRequestId(hook);

    expect(requestIdOf(hook.result)).toBe(TRACE_ID);
  });

  it('leaves the result of a non-HTTP trigger alone', () => {
    const result = { anything: 1 };
    const hook = postInvocation(result, 'timerTrigger', TRACEPARENT);

    stampTraceRequestId(hook);

    expect(hook.result).toBe(result);
  });
});

describe('withRequestId', () => {
  it('keeps the body and every other header', () => {
    const result = withRequestId(
      { status: 409, jsonBody: { error: 'CONFLICT' }, headers: [['x-meatgeek-request-charge', '1.5']] },
      TRACE_ID
    ) as { status: number; jsonBody: unknown };

    expect(result.status).toBe(409);
    expect(result.jsonBody).toEqual({ error: 'CONFLICT' });
    expect(requestIdOf(result)).toBe(TRACE_ID);
    expect(new HttpResponse(result as never).headers.get('x-meatgeek-request-charge')).toBe('1.5');
  });
});
