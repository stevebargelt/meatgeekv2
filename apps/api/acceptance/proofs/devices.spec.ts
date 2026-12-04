/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { once } from 'events';
import devicesGroup, { CLOCK_SKEW_MS } from './devices.proof';
import {
  PEER_TOKEN,
  StubOptions,
  currentStub,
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

  // #749: from the old suite-wide delete list, this group's own part, run alone.
  it('(a) HAR-85, HAR-149: the peer cannot delete the device, the owner deletes it, then 404; it is enrolled twice and deleted', async () => {
    const result = await runDevices();

    expect(result.failures).toEqual([]);
    const deletes = currentStub()
      .requests.filter(r => r.method === 'DELETE' && r.path.startsWith('/api/devices/'))
      .map(r => ({
        id: decodeURIComponent(r.path.slice('/api/devices/'.length)),
        as: r.authorization === `Bearer ${PEER_TOKEN}` ? 'peer' : 'owner',
      }));
    const own = deletes[0]?.id;
    expect(own).toMatch(/^acceptance-device-\d/);
    expect(deletes).toEqual([
      { id: own, as: 'peer' },
      { id: own, as: 'owner' },
      { id: own, as: 'owner' },
    ]);
    // 403 to the peer, 204 then 404 to the owner; the GET between them is 404.
    const deleteLines = result.lines.filter(line =>
      /^\s+DELETE\s+\/devices\/\{id\}(\s+\(peer\))?\s+\d{3}\s/.test(line)
    );
    expect(deleteLines.map(line => /\s(\d{3})\s/.exec(line)?.[1])).toEqual(['403', '204', '404']);
    expect(deleteLines[0]).toContain('(peer)');
    for (const step of [
      // HAR-145: the stub answers the removed route as the Functions host does.
      'PASS devices › POST /devices is not served (404 or 405) and creates no device: a device is owned only by claiming it — POST /devices answered 404',
      'PASS devices › DELETE /devices/{id} as the peer is 403 DEVICE_NOT_OWNED and the device stays',
      'PASS devices › DELETE /devices/{id} deletes the caller’s device',
      'PASS devices › GET /devices/{id} is 404 after the delete',
      'PASS devices › DELETE /devices/{id} again is 404 DEVICE_NOT_FOUND',
      'PASS devices › always: acceptance-device-<runId> is released and its enrollment and hub identity deleted',
    ]) {
      expect(result.lines).toContain(step);
    }
    // HAR-149: the second enrolment with the same certificate, answered as the
    // real script does.
    expect(result.lines).toContainEqual(
      expect.stringMatching(
        /^PASS devices › enrol-device\.sh again with the same certificate prints unchanged and writes nothing — unchanged acceptance-device-\S+$/
      )
    );
    const runs = currentStub().scriptRuns.filter(
      r => r.args[r.args.indexOf('--device-id') + 1] === own
    );
    expect(runs.map(r => r.script)).toEqual([
      'enrol-device.sh',
      'enrol-device.sh',
      'delete-device.sh',
    ]);
    expect(runs[1].args).toEqual(runs[0].args);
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
