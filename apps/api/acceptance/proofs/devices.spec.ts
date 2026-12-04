/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { once } from 'events';
import devicesGroup, { CLOCK_SKEW_MS } from './devices.proof';
import {
  StubOptions,
  fakeClock,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  runAgainstStub,
  stub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('devices: the live connection (HAR-143, against the stub)', () => {
  const STEP = 'devices › GET /devices/{id} shows when IoT Hub last heard from the device';
  const CLEANUP =
    'devices › always: acceptance-device-<runId> is released and its enrollment and hub identity deleted';
  const runDevices = (options: StubOptions = {}) => runAgainstStub(options, 'ok', [devicesGroup]);

  it('(a) passes on one read: no poll, no wait, no metric', async () => {
    const sleptBefore = fakeClock.slept.length;
    const result = await runDevices();

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(result.lines).toContain(`PASS ${STEP}`);
    expect(result.lines.some(line => line.startsWith('METRIC last-activity-wait-ms'))).toBe(false);
    expect(fakeClock.slept.length).toBe(sleptBefore);
  });

  it('#297: fails when a device GET carries no liveness, or a state that is not one', async () => {
    const missing = await runDevices({ liveness: undefined });
    const unknownState = await runDevices({
      liveness: { state: 'connected', latestReadingAt: null },
    });

    expect(missing.exitCode).not.toBe(0);
    expect(missing.failures.join('\n')).toContain('device.liveness is undefined, not an object');
    expect(unknownState.exitCode).not.toBe(0);
    // The contract check meets the bad state before the proof's own check.
    expect(unknownState.failures.join('\n')).toContain(
      '/liveness/state must be equal to one of the allowed values'
    );
  });

  it('(a) accepts a hub clock up to 5 min behind the runner', async () => {
    const result = await runDevices({ lastActivity: { offsetMs: -CLOCK_SKEW_MS + 1_000 } });

    expect(result.failures).toEqual([]);
    expect(result.lines).toContain(`PASS ${STEP}`);
  });

  it('(b) fails at once when lastActivityAt is null, and still cleans up', async () => {
    const result = await runDevices({ lastActivity: { never: true } });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${STEP}`);
    expect(result.failures[0]).toContain(
      'GET /devices/{id} → 200: device.connection.lastActivityAt is null right after the ' +
        'device reported its claim code to its twin; state unknown'
    );
    expect(result.lines).toContain(`PASS ${CLEANUP}`);
  });

  it('(b) fails when lastActivityAt is more than 5 min before the proof started', async () => {
    const result = await runDevices({ lastActivity: { offsetMs: -CLOCK_SKEW_MS - 60_000 } });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${STEP}`);
    expect(result.failures[0]).toContain("is before the proof's start");
    expect(result.failures[0]).toContain('less 5 min');
    expect(result.lines).toContain(`PASS ${CLEANUP}`);
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('devices: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(devicesGroup, 'devices', [
  ['GET /devices', 1, 1],
  ['DELETE /devices/{id}', 2, 2],
  ['POST /devices/claim', 1, 1],
  ['GET /devices/{id}', 1, 1],
  ['PATCH /devices/{id}', 1, 1],
  ]);
});
