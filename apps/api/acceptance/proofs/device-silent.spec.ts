/** #297: the device-silent group against the stub and a fake simdevice (lib/stub-harness.testing.ts). */
import deviceSilentGroup, {
  CLEAR_POLL,
  DEVICE_SILENT_MS,
  RAISE_POLL,
  SILENT_SIMDEVICE_ARGS,
} from './device-silent.proof';
import {
  FakeMode,
  Run,
  STUB_DEVICE_SILENT_AFTER_MS,
  StubOptions,
  TOKEN,
  currentStub,
  fakeClock,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  runAgainstStub,
} from '../lib/stub-harness.testing';
import { DEVICE_SILENT_MS as RULE_DEVICE_SILENT_MS } from '../../src/functions/cooks/active-cook/active-cook';

installStubHarness();

describe('device silent (#297, against the stub and a fake simdevice)', () => {
  const GROUP = 'device silent ›';
  const STEPS = [
    'POST /devices/claim claims the simulated device for the owner',
    'any cook already active on the simulated device is stopped',
    'POST /cooks starts a cook with no Alarms: 201',
    'simdevice --twin --count 1 applies the cook, sends one reading tagged with it and stops',
    'GET /cooks/{cookId} shows a Device Silent Alarm, raised at least 2 minutes after the last reading',
    'simdevice --twin --count 1 starts the Device again, and GET /cooks/{cookId} shows the Alarm cleared',
    'POST /cooks/{cookId}/stop stops the cook: 200, and it keeps the cleared Alarm',
    'no cook is left active on the simulated device',
  ];
  const CLEANUP = STEPS[STEPS.length - 1];
  const runDeviceSilent = (options: StubOptions = {}, mode: FakeMode = 'ok') =>
    runAgainstStub(options, mode, [deviceSilentGroup]);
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
    expect(
      currentStub()
        .simCooks()
        .every(c => c.status === 'completed')
    ).toBe(true);
  };
  const cookReads = () =>
    currentStub().requests.filter(r => r.method === 'GET' && /^\/api\/cooks\/[^/?]+$/.test(r.path));

  it("waits for the rule's 2 minutes (device-silent-rule.ts), and its raise poll outlasts a 60 s reading interval's Live window and the 30 s timer", () => {
    // The proof runs live and keeps its own copy; this fails when the rule changes.
    expect(DEVICE_SILENT_MS).toBe(RULE_DEVICE_SILENT_MS);
    expect(RAISE_POLL.capMs).toBeGreaterThanOrEqual(3 * 60_000 + DEVICE_SILENT_MS + 30_000);
    expect(SILENT_SIMDEVICE_ARGS).toEqual([
      '--twin',
      '--count',
      '1',
      '--interval',
      '2s',
      '--timeout',
      '60s',
    ]);
  });

  it('(a) passes: the Alarm is raised once the Device has been silent, cleared when it is back, and kept by the stopped cook', async () => {
    const result = await runDeviceSilent();

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    STEPS.forEach(step => expect(result.lines).toContain(`PASS ${GROUP} ${step}`));
    expect(result.lines.filter(line => line.startsWith('METRIC device-silent-alarm-ms '))).toEqual([
      `METRIC device-silent-alarm-ms ${STUB_DEVICE_SILENT_AFTER_MS}`,
    ]);
    expect(
      result.lines.filter(line => line.startsWith('METRIC device-silent-cleared-ms '))
    ).toHaveLength(1);
    expect(currentStub().twinRuns).toEqual([SILENT_SIMDEVICE_ARGS, SILENT_SIMDEVICE_ARGS]);
    expect(currentStub().simCooks()).toEqual([expect.objectContaining({ status: 'completed' })]);
    const [alarms] = currentStub().simAlarms();
    expect(alarms).toEqual([
      {
        id: `deviceSilent:${alarms[0].raisedAt}`,
        kind: 'deviceSilent',
        raisedAt: expect.any(String),
        clearedAt: expect.any(String),
      },
    ]);
    // Polled every 10 s, as the owner, until the stub raised it, then once more until it cleared.
    expect(cookReads()).toHaveLength(STUB_DEVICE_SILENT_AFTER_MS / RAISE_POLL.intervalMs + 2);
    expect(cookReads().every(r => r.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it('(b) fails naming the 420 s cap when the Alarm is never raised, and still stops the cook', async () => {
    const result = await runDeviceSilent({ deviceSilentFault: 'never' });

    expectFailedAt(
      result,
      4,
      'no Device Silent Alarm was raised: not done within the 420 s cap; last saw last alarms absent'
    );
    // #949: a read every interval before the cap; none starts at the cap itself.
    expect(cookReads()).toHaveLength(RAISE_POLL.capMs / RAISE_POLL.intervalMs);
    expect(fakeClock.slept).toEqual(
      Array.from({ length: RAISE_POLL.capMs / RAISE_POLL.intervalMs }, () => RAISE_POLL.intervalMs)
    );
    expect(currentStub().twinRuns).toEqual([SILENT_SIMDEVICE_ARGS]);
  });

  it('(b) fails naming the 90 s cap when the Reading back does not clear the Alarm', async () => {
    const result = await runDeviceSilent({ deviceSilentFault: 'not-cleared' });

    expectFailedAt(
      result,
      5,
      `the Device Silent Alarm was not cleared: not done within the ${CLEAR_POLL.capMs / 1000} s cap`
    );
    expect(currentStub().twinRuns).toEqual([SILENT_SIMDEVICE_ARGS, SILENT_SIMDEVICE_ARGS]);
  });

  it('(b) fails when the Alarm is raised less than 2 minutes after the last reading', async () => {
    const result = await runDeviceSilent({ deviceSilentFault: 'early' });

    expectFailedAt(result, 4, 'less than 2 minutes after the last reading at');
  });

  it('(b) fails when the Alarm is cleared before it was raised', async () => {
    const result = await runDeviceSilent({ deviceSilentFault: 'cleared-early' });

    expectFailedAt(result, 5, 'before it was raised at');
  });

  it('(b) fails when simdevice exits 1, and still stops the cook', async () => {
    const result = await runDeviceSilent({}, 'exit1');

    expectFailedAt(result, 3, 'exit');
  });
});

describe('device silent: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(deviceSilentGroup, 'device silent', [
    ['POST /cooks', 1, 1],
    ['GET /cooks', 2, 2],
    ['GET /cooks/{cookId}', 1, 1],
    ['POST /cooks/{cookId}/stop', 2, 1],
    ['POST /devices/claim', 1, 1],
  ]);
});
