/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { within } from '../lib/signalr';
import twinGroup, { TWIN_POLL } from './device-twin.proof';
import {
  FakeMode,
  Run,
  SIM_DEVICE,
  SIM_TIMESTAMP,
  STALE_COOK_ID,
  StubOptions,
  TOKEN,
  TWIN_APPLY_LAG_MS,
  TWIN_FAILURE_REASON,
  TWIN_TIMESTAMP,
  fakeClock,
  currentStub,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  run,
  runAgainstStub,
  stub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('device twin (HAR-68, against the stub and a fake simdevice)', () => {
  const GROUP = 'device twin ›';
  const STEPS = [
    'POST /devices/claim claims the simulated device for the owner',
    'any cook already active on the simulated device is stopped',
    'POST /cooks with X-Request-ID acceptance-twin-<runId> starts a cook on the simulated device: 201',
    'simdevice --twin --count 1 reconnects: the twin carries the cook and the device reports it applied',
    'GET /temperatures/current/{deviceId} returns the reading just sent, tagged with the cook',
    'POST /cooks/{cookId}/stop stops the cook: 200',
    'simdevice --twin --count 0 reconnects: the twin has no cook and the device reports it applied',
    'no cook is left active on the simulated device',
  ];
  const CLEANUP = STEPS[STEPS.length - 1];
  const runTwin = (options: StubOptions = {}, mode: FakeMode = 'ok') =>
    runAgainstStub(options, mode, [twinGroup]);
  const runIdOf = (result: Run) =>
    /^acceptance run (\S+) against /.exec(result.lines[0] ?? '')?.[1] ?? '(none)';
  /** The failed step, the cleanup PASSed after it, and every step between SKIPped. */
  const expectFailedAt = (result: Run, step: number, message: string) => {
    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${GROUP} ${STEPS[step]}`);
    expect(result.failures[0]).toContain(message);
    STEPS.slice(step + 1, -1).forEach(skipped =>
      expect(result.lines).toContain(
        `SKIP ${GROUP} ${skipped} (an earlier proof in this group failed)`
      )
    );
    expect(result.lines).toContain(`PASS ${GROUP} ${CLEANUP}`);
    // The cleanup left no cook active on the simulated device.
    expect(currentStub().simCooks().length).toBeGreaterThan(0);
    expect(
      currentStub()
        .simCooks()
        .every(c => c.status === 'completed')
    ).toBe(true);
  };

  it('(a) passes: the started cook reaches the twin and the reading, the stop clears it; prints METRIC twin-apply-ms', async () => {
    const result = await runTwin();

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    STEPS.forEach((step, i) =>
      expect(result.lines).toContain(
        // HAR-152: the cook start's PASS line carries the device's apply lag.
        i === 3
          ? `PASS ${GROUP} ${step} — applyLagMs ${TWIN_APPLY_LAG_MS}`
          : `PASS ${GROUP} ${step}`
      )
    );
    const metrics = result.lines.filter(line => line.startsWith('METRIC twin-apply-ms '));
    expect(metrics).toHaveLength(1);
    expect(metrics[0]).toMatch(/^METRIC twin-apply-ms \d+$/);
    expect(result.lines.filter(line => line.startsWith('METRIC twin-device-apply-lag-ms'))).toEqual(
      [`METRIC twin-device-apply-lag-ms ${TWIN_APPLY_LAG_MS}`]
    );
    // The start carried the run's X-Request-ID, which became the correlation id.
    const starts = currentStub().requests.filter(
      r => r.method === 'POST' && r.path === '/api/cooks'
    );
    expect(starts).toEqual([
      expect.objectContaining({ requestId: `acceptance-twin-${runIdOf(result)}` }),
    ]);
    // Two reconnects, with simdevice's real flag syntax.
    expect(currentStub().twinRuns).toEqual([
      ['--twin', '--count', '1', '--timeout', '60s'],
      ['--twin', '--count', '0', '--timeout', '60s'],
    ]);
    expect(currentStub().simCooks()).toHaveLength(1);
    expect(currentStub().simCooks()[0].status).toBe('completed');
    expect(result.output).not.toContain(TOKEN);
  });

  it('(a) stops a cook an earlier run left active on the simulated device before starting its own', async () => {
    const result = await runTwin({ simActiveCook: true });

    expect(result.failures).toEqual([]);
    const stops = currentStub().requests.filter(
      r => r.method === 'POST' && r.path.endsWith('/stop')
    );
    expect(stops[0]?.path).toBe(`/api/cooks/${STALE_COOK_ID}/stop`);
    expect(stops).toHaveLength(2);
    expect(
      currentStub()
        .simCooks()
        .every(c => c.status === 'completed')
    ).toBe(true);
  });

  it('(b) fails when the twin desired activeCookId is not the new cook, and still stops the cook', async () => {
    const result = await runTwin({ twinFault: 'desired-cook' });

    expectFailedAt(result, 3, 'simdevice → exit 0: desired.activeCookId is "');
    expect(result.failures[0]).toMatch(/not the new cook [0-9a-f-]{36}$/);
    expect(result.lines.some(line => line.startsWith('METRIC twin-apply-ms'))).toBe(false);
  });

  it('(b) fails when reported.appliedDesiredVersion is not desired.$version, and still stops the cook', async () => {
    const result = await runTwin({ twinFault: 'reported-version' });

    expectFailedAt(
      result,
      3,
      'reported.appliedDesiredVersion is 1, not desired.$version 2: the device did not ' +
        'report applying the current desired state'
    );
  });

  it('(b) HAR-152: fails when the twin line has no applyLagMs, and still stops the cook', async () => {
    const result = await runTwin({ twinFault: 'no-apply-lag' });

    expectFailedAt(
      result,
      3,
      "simdevice → exit 0: applyLagMs is absent, not a non-negative integer: the device did not measure the cook's apply lag from desired.cookUpdatedAt"
    );
    expect(result.lines.some(line => line.startsWith('METRIC twin-device-apply-lag-ms'))).toBe(
      false
    );
  });

  it('(b) HAR-152: fails when the twin line has a negative applyLagMs, and still stops the cook', async () => {
    const result = await runTwin({ twinFault: 'negative-apply-lag' });

    expectFailedAt(result, 3, 'simdevice → exit 0: applyLagMs is -40, not a non-negative integer');
  });

  it('(b) fails on a 503 DEVICE_TWIN_UPDATE_FAILED start, printing its reason, and still stops the saved cook', async () => {
    const result = await runTwin({ twinUpdateFails: true });

    expectFailedAt(
      result,
      2,
      `POST /cooks → 503: DEVICE_TWIN_UPDATE_FAILED, reason ${TWIN_FAILURE_REASON}: the cook ` +
        'was saved but the device twin was not updated'
    );
    expect(currentStub().twinRuns).toEqual([]);
  });

  it('(c) fails with the exit code when simdevice exits 1, and still stops the cook', async () => {
    const result = await runTwin({}, 'exit1');

    expectFailedAt(
      result,
      3,
      'simdevice → exit 1: simdevice exited 1, expected 0: send failed: connection refused'
    );
  });

  it('(d) HAR-120: fails naming the 90 s cap when the reading never reaches the current reading, and still stops the cook', async () => {
    const result = await runTwin({ twinReadingNeverRouted: true });

    expectFailedAt(
      result,
      4,
      `GET /temperatures/current/{deviceId} → 200: the reading with timestamp ${TWIN_TIMESTAMP} ` +
        `was not readable: not done within the 90 s cap; last saw last status 200, last timestamp seen ` +
        `"${SIM_TIMESTAMP}"`
    );
    // The live pacing on the fake clock: a poll at 0 s, then one every 2 s
    // before the 90 s cap (#949: none starts at the cap itself).
    const polls = currentStub().requests.filter(
      r => r.path === `/api/temperatures/current/${SIM_DEVICE}`
    );
    expect(polls).toHaveLength(90 / 2);
    expect(fakeClock.slept).toEqual(Array.from({ length: 90 / 2 }, () => TWIN_POLL.intervalMs));
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('device twin: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(twinGroup, 'device twin', [
    ['POST /cooks', 1, 1],
    ['GET /cooks', 2, 2],
    ['POST /cooks/{cookId}/stop', 2, 1],
    ['POST /devices/claim', 1, 1],
  ]);
});
