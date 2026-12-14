/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import telemetryRoundtripGroup from './telemetry-roundtrip.proof';
import { once } from 'events';
import { within } from '../lib/signalr';
import { ROUNDTRIP_POLL } from './telemetry-roundtrip.proof';
import {
  OLDER_READINGS,
  PEER_TOKEN,
  RU,
  Run,
  SIM_DEVICE,
  SIM_TIMESTAMP,
  TOKEN,
  fakeClock,
  currentStub,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  run,
  runAgainstStub,
  setStub,
  simEnv,
  startStub,
  stub,
  summaryRow,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('telemetry round-trip (HAR-44, against the stub and a fake simdevice)', () => {
  const GROUP = 'telemetry round-trip ›';
  const telemetryFailures = (result: Run) =>
    result.failures.filter(line => line.startsWith(`FAIL ${GROUP}`));

  it('(a) passes once the reading is readable after a few polls, and prints METRIC roundtrip-ms', async () => {
    const result = await runAgainstStub({ simVisibleFromPoll: 4 });

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    for (const step of [
      'POST /devices/claim claims the simulated device for the caller',
      'simdevice --count 1 sends one reading through IoT Hub',
      'GET /temperatures/current/{deviceId} returns the sent reading',
      'GET /temperatures/history holds the sent reading',
    ]) {
      expect(result.lines).toContain(`PASS ${GROUP} ${step}`);
    }
    // HAR-120: on the fake clock the round trip is exactly the three poll
    // intervals slept between the send and the fourth poll.
    expect(result.lines.filter(line => line.startsWith('METRIC roundtrip-ms '))).toEqual([
      `METRIC roundtrip-ms ${3 * ROUNDTRIP_POLL.intervalMs}`,
    ]);
    expect(result.lines.some(line => /^\s+EXEC\s+simdevice --count 1\s+exit 0\s/.test(line))).toBe(
      true
    );

    // A 404 NO_READINGS, then older readings, were polled past.
    // (HAR-67: the isolation group's one read is the peer's, not counted.
    // HAR-68: the twin group's one read, before the round trip, is; #688: so
    // are the history cookId group's three.)
    const current = currentStub().requests.filter(
      r =>
        r.path === `/api/temperatures/current/${SIM_DEVICE}` &&
        r.authorization === `Bearer ${TOKEN}`
    );
    expect(current).toHaveLength(1 + 3 + 4);
    // History was paged (two per page, HAR-75: by continuation token) until the
    // sent reading turned up, from a window opening five minutes before the
    // send. (The volume group's reads carry no window; #718: the history
    // cookId group's carries an endTime.)
    const history = currentStub()
      .requests.filter(r => r.path.startsWith(`/api/temperatures/history?deviceId=${SIM_DEVICE}&`))
      .map(r => new URL(r.path, 'http://stub').searchParams)
      .filter(params => params.has('startTime') && !params.has('endTime'));
    expect(history.map(params => params.get('continuationToken'))).toEqual([null, 'w-2']);
    expect(history.every(params => !params.has('offset'))).toBe(true);
    // HAR-120: exactly five minutes before the send's sentAt, which is the fake
    // time when the send was reported (the last of the run's `--count 1` sends).
    const sentAt = currentStub().sendTimes[currentStub().sendTimes.length - 1];
    expect(sentAt).toBeDefined();
    expect(history.map(params => params.get('startTime'))).toEqual([
      new Date(sentAt - 5 * 60 * 1000).toISOString(),
      new Date(sentAt - 5 * 60 * 1000).toISOString(),
    ]);
    // Polls go through api.request, so they are in the RU table.
    expect(summaryRow(result.output, 'GET /temperatures/current/{deviceId}')).toBeDefined();
  });

  it('(a) matches the sent timestamp as an instant: printed …33.120Z, served …33.12Z', async () => {
    // simdevice prints three fractional digits; the payload (Go RFC3339Nano)
    // and so the API drop trailing zeros.
    const served = SIM_TIMESTAMP.replace('.120Z', '.12Z');
    expect(served).not.toBe(SIM_TIMESTAMP);
    const result = await runAgainstStub({ simServedTimestamp: served });

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(result.lines).toContain(
      `PASS ${GROUP} GET /temperatures/current/{deviceId} returns the sent reading`
    );
    expect(result.lines).toContain(
      `PASS ${GROUP} GET /temperatures/history holds the sent reading`
    );
    expect(result.lines.filter(line => line.startsWith('METRIC roundtrip-ms '))).toHaveLength(1);
  });

  it('(b) fails naming the cap when the reading never appears', async () => {
    const result = await runAgainstStub({ simNeverRouted: true });

    expect(result.exitCode).not.toBe(0);
    const failures = telemetryFailures(result);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('GET /temperatures/current/{deviceId} returns the sent reading');
    expect(failures[0]).toContain(
      `GET /temperatures/current/{deviceId} → 200: the reading sent at ` +
        `${new Date(currentStub().sendTimes[currentStub().sendTimes.length - 1]).toISOString()} ` +
        `(timestamp ${SIM_TIMESTAMP}) was not readable: not done within the 120 s cap; last saw last status 200, ` +
        `last timestamp seen "${OLDER_READINGS[2]}"`
    );
    // HAR-120: the live pacing, on the fake clock: a poll at 0 s, then one
    // every 1 s before the 120 s cap, 120 in all, 120 intervals slept (#949:
    // no poll starts at the cap itself).
    const polls = currentStub().requests.filter(
      r =>
        r.path === `/api/temperatures/current/${SIM_DEVICE}` &&
        r.authorization === `Bearer ${TOKEN}`
    );
    // The twin group's one read and the history cookId group's three (#688) first.
    expect(polls).toHaveLength(1 + 3 + 120);
    expect(fakeClock.slept.filter(ms => ms === ROUNDTRIP_POLL.intervalMs)).toHaveLength(120);
    expect(result.output).toContain(
      `SKIP ${GROUP} GET /temperatures/history holds the sent reading`
    );
    expect(result.output).not.toMatch(/^METRIC roundtrip-ms /m);
  });

  it('(c) fails with the exit code when simdevice exits 1', async () => {
    const result = await runAgainstStub({}, 'exit1');

    expect(result.exitCode).not.toBe(0);
    const failures = telemetryFailures(result);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('simdevice → exit 1');
    expect(failures[0]).toContain(
      'simdevice exited 1, expected 0: send failed: connection refused'
    );
    // Only the first stderr line is reported.
    expect(result.output).not.toContain('more detail');
  });

  it.each([
    'ACCEPTANCE_DPS_ID_SCOPE',
    'ACCEPTANCE_SIM_DEVICE_ID',
    'ACCEPTANCE_SIM_STATE_DIR',
    'ACCEPTANCE_SIMDEVICE_BIN',
  ])('(d) fails at once naming %s when it is missing', async name => {
    setStub(await startStub());
    for (const value of [undefined, '  ']) {
      const result = await run({
        ACCEPTANCE_BASE_URL: currentStub().baseUrl,
        ACCEPTANCE_BEARER_TOKEN: TOKEN,
        ACCEPTANCE_PEER_BEARER_TOKEN: PEER_TOKEN,
        ...simEnv(),
        [name]: value,
      });

      expect(result.exitCode).toBe(2);
      expect(result.failures).toEqual([
        `acceptance: ${name} is not set; the live acceptance run needs it`,
      ]);
    }
    // Nothing ran: no request, no simdevice.
    expect(currentStub().requests).toHaveLength(0);
  });

  it('(f) fails when the simulated device is held by someone else (claim 403)', async () => {
    const result = await runAgainstStub({ simOwnedByOther: true });

    expect(result.exitCode).not.toBe(0);
    const failures = telemetryFailures(result);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('POST /devices/claim claims the simulated device for the caller');
    expect(failures[0]).toContain('POST /devices/claim → 403');
    expect(failures[0]).toContain('CLAIM_REFUSED');
    // No reading was ever sent as someone else's device: the simulated device
    // only synced its twin and showed its claim code (HAR-140).
    expect(result.output).not.toMatch(/^\s+EXEC\s+simdevice --count\s/m);
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('telemetry round-trip: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(telemetryRoundtripGroup, 'telemetry round-trip', [
    ['POST /devices/claim', 1, 1],
  ]);
});
