/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import type { ProofGroup } from '../lib/proof';
import traceparentGroup from './traceparent.proof';
import {
  Run,
  STUB_TRACE_ID,
  StubOptions,
  TOKEN,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  run,
  runAgainstStub,
  stub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('traceparent (#686, against the stub)', () => {
  const SAMPLED = 'traceparent › X-Request-ID is the sampled trace id';
  const NEW_TRACE = 'traceparent › X-Request-ID without a traceparent is a new trace id';
  const UNSAMPLED = 'traceparent › X-Request-ID is the unsampled trace id';
  const runTraceparent = (options: StubOptions = {}) =>
    runAgainstStub(options, 'ok', [traceparentGroup]);
  const metricValue = (result: Run, name: string) => {
    const lines = result.lines.filter(line => line.startsWith(`METRIC ${name} `));
    expect(lines).toHaveLength(1);
    return lines[0].slice(`METRIC ${name} `.length);
  };

  it('passes all three, and prints the sampled and unsampled ids it sent', async () => {
    const result = await runTraceparent();

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(result.lines).toEqual(
      expect.arrayContaining([`PASS ${SAMPLED}`, `PASS ${NEW_TRACE}`, `PASS ${UNSAMPLED}`])
    );
    const sampled = metricValue(result, 'traceparent-sampled-id');
    const unsampled = metricValue(result, 'traceparent-unsampled-id');
    expect(sampled).toMatch(/^[0-9a-f]{32}$/);
    expect(unsampled).toMatch(/^[0-9a-f]{32}$/);
    expect(unsampled).not.toBe(sampled);
    const devices = (stub?.requests ?? []).filter(request => request.path === '/api/devices');
    expect(devices.map(request => request.traceparent)).toEqual([
      `00-${sampled}-00f067aa0ba902b7-01`,
      undefined,
      `00-${unsampled}-00f067aa0ba902b7-00`,
    ]);
    expect(devices.every(request => request.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it('sends a new trace id on every run', async () => {
    const first = metricValue(await runTraceparent(), 'traceparent-sampled-id');
    await stub?.close();
    const second = metricValue(await runTraceparent(), 'traceparent-sampled-id');

    expect(second).not.toBe(first);
  });

  it('fails the sampled step when X-Request-ID is not the traceparent trace id', async () => {
    const result = await runTraceparent({ traceparentFault: 'ignored' });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${SAMPLED}`);
    expect(result.failures[0]).toContain(`X-Request-ID ${STUB_TRACE_ID} is not the trace id sent`);
    expect(result.lines.some(line => line.startsWith('METRIC traceparent-'))).toBe(false);
  });

  it('fails the no-traceparent step when X-Request-ID repeats the last trace id', async () => {
    const result = await runTraceparent({ traceparentFault: 'reused' });

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${NEW_TRACE}`);
    expect(result.failures[0]).toContain('is the trace id the sampled request sent');
  });

  it('fails the no-traceparent step when X-Request-ID is not a trace id', async () => {
    const result = await runTraceparent({ traceparentFault: 'invocation-id' });

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${NEW_TRACE}`);
    expect(result.failures[0]).toContain('X-Request-ID stub-invocation is not a 32-hex trace id');
  });

  it('fails the unsampled step when a -00 traceparent is not continued', async () => {
    const result = await runTraceparent({ traceparentFault: 'unsampled-ignored' });

    expect(result.lines).toContain(`PASS ${SAMPLED}`);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${UNSAMPLED}`);
    expect(result.failures[0]).toContain(`X-Request-ID ${STUB_TRACE_ID} is not the trace id sent`);
    expect(result.lines.some(line => line.startsWith('METRIC traceparent-unsampled-id'))).toBe(
      false
    );
  });

  it('refuses a METRIC value that is neither a finite number nor an id token', async () => {
    const group: ProofGroup = {
      name: 'metric',
      create: () => [
        { name: 'id', run: async api => api.metric('an-id', 'ab12') },
        { name: 'spaced', always: true, run: async api => api.metric('an-id', 'a b') },
      ],
    };
    const result = await runAgainstStub({}, 'ok', [group]);

    expect(result.lines).toContain('METRIC an-id ab12');
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain('invalid metric "an-id" "a b"');
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('traceparent: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(traceparentGroup, 'traceparent', [
  ['GET /devices', 1, 1],
  ]);
});
