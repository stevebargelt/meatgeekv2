/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import signalrLiveTemperatureGroup from './signalr-live-temperature.proof';
import { within } from '../lib/signalr';
import { LIVE_WAIT } from './signalr-live-temperature.proof';
import {
  OLDER_READINGS,
  Run,
  SIGNALR_CLIENT_TOKEN,
  SIM_DEVICE,
  SIM_TIMESTAMP,
  currentStub,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  run,
  runAgainstStub,
  stub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('signalr live temperature (HAR-63, against the stub and a fake simdevice)', () => {
  const GROUP = 'signalr live temperature ›';
  const STEPS = [
    'POST /devices/claim claims the simulated device for the caller',
    'POST /negotiate returns 200 and a SignalR client listening for temperature connects',
    'simdevice --count 1 sends one reading through IoT Hub',
    'the sent reading arrives on target temperature, with enqueuedTimeUtc and no other field',
    'the SignalR connection stops',
  ];
  const liveFailures = (result: Run) =>
    result.failures.filter(line => line.startsWith(`FAIL ${GROUP}`));
  /** Every SignalR connection the run opened was closed again (a DELETE each). */
  const expectEveryConnectionStopped = () => {
    const calls = currentStub().signalRRequests.map(r => `${r.method} ${r.path.split('?')[0]}`);
    const opened = calls.filter(call => call === 'POST /client/negotiate').length;
    expect(opened).toBeGreaterThan(0);
    expect(calls.filter(call => call === 'DELETE /client/')).toHaveLength(opened);
  };

  it('(a) passes when the sent reading is pushed after replayed and other-device messages, and prints METRIC signalr-delivery-ms', async () => {
    const result = await runAgainstStub();

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    STEPS.forEach(step => expect(result.lines).toContain(`PASS ${GROUP} ${step}`));
    const metrics = result.lines.filter(line => line.startsWith('METRIC signalr-delivery-ms '));
    expect(metrics).toHaveLength(1);
    expect(metrics[0]).toMatch(/^METRIC signalr-delivery-ms \d+$/);
    // HAR-67: the isolation group's send reached its owner connection only
    // (not the peer's). Then the reading went to the one open connection, the
    // proof's own; the round trip's later send found none open.
    expect(currentStub().livePushes).toEqual([1, 1, 0]);
    // Registration came before negotiate, so the group membership includes it.
    const label = (step: number) => result.lines.indexOf(`RUN  ${GROUP} ${STEPS[step]}`);
    const negotiate = result.lines.findIndex(
      (line, i) => i > label(1) && /^\s+POST\s+\/negotiate\s+200\s/.test(line)
    );
    expect(label(0)).toBeLessThan(label(1));
    expect(negotiate).toBeLessThan(label(2));
    expectEveryConnectionStopped();
    expect(result.output).not.toContain(SIGNALR_CLIENT_TOKEN);
    expect(result.output).not.toContain('/client/');
  });

  it('(a) matches the sent timestamp as an instant: printed …33.120Z, pushed …33.12Z', async () => {
    const result = await runAgainstStub({ simServedTimestamp: '2026-11-19T16:47:33.12Z' });

    expect(result.failures).toEqual([]);
    expect(result.lines).toContain(`PASS ${GROUP} ${STEPS[3]}`);
  });

  it('(b) fails naming the cap and what did arrive when the reading is never pushed, and stops the connection', async () => {
    const result = await runAgainstStub({ livePush: 'never' });

    expect(result.exitCode).not.toBe(0);
    const failures = liveFailures(result);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(`FAIL ${GROUP} ${STEPS[3]}`);
    expect(failures[0]).toContain(`connected and sent (timestamp ${SIM_TIMESTAMP}, sentAt `);
    expect(failures[0]).toContain(
      `nothing within the ${LIVE_WAIT.capMs / 1000} s cap; the connection is Connected`
    );
    // The replayed reading and the other device's were seen and passed over.
    expect(failures[0]).toContain(
      `Received 2 temperature message(s), 1 for ${SIM_DEVICE}, last timestamp "${OLDER_READINGS[0]}"`
    );
    expect(result.output).toContain(`SKIP ${GROUP} ${STEPS[4]}`);
    expect(result.output).not.toMatch(/^METRIC signalr-delivery-ms /m);
    expectEveryConnectionStopped();
    // Only this group and the isolation group (whose owner waits for the same
    // push) failed.
    expect(result.failures.filter(line => !line.startsWith('FAIL signalr isolation ›'))).toEqual(
      failures
    );
  });

  it.each([
    ['extra-field', 'field(s) toTemperatureReading does not produce: iothub_name'],
    ['no-enqueued', 'the reading arrived without a date enqueuedTimeUtc (undefined)'],
    // HAR-77: a wrong type the proof's own checks pass over; the contract does not.
    [
      'wrong-type',
      'contract: hub message temperature: the message does not match the schema: /smokerTemp must be number',
    ],
  ] as const)(
    '(c) fails when the pushed reading is %s, and stops the connection',
    async (push, message) => {
      const result = await runAgainstStub({ livePush: push });

      const failures = liveFailures(result);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain(`FAIL ${GROUP} ${STEPS[3]}`);
      expect(failures[0]).toContain(message);
      expect(result.output).not.toMatch(/^METRIC signalr-delivery-ms /m);
      expectEveryConnectionStopped();
    }
  );

  it('(d) fails at the send when simdevice exits 1, and stops the connection', async () => {
    const result = await runAgainstStub({}, 'exit1');

    const failures = liveFailures(result);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(`FAIL ${GROUP} ${STEPS[2]}`);
    expect(failures[0]).toContain('simdevice → exit 1');
    expect(result.output).toContain(`SKIP ${GROUP} ${STEPS[3]}`);
    expectEveryConnectionStopped();
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('signalr live temperature: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(signalrLiveTemperatureGroup, 'signalr live temperature', [
    ['POST /devices/claim', 1, 1],
  ]);
});
