/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { once } from 'events';
import { within } from '../lib/signalr';
import claimGroup from './device-claim.proof';
import releaseGroup, { RELEASE_WAIT } from './device-release.proof';
import revokeGroup, { REVOKED_SEND_KILL_MS } from './device-revoke.proof';
import {
  CHART_DEVICE,
  PEER_TOKEN,
  RU,
  SIGNALR_CLIENT_TOKEN,
  SIM_DEVICE,
  StubOptions,
  fakeClock,
  currentStub,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  runAgainstStub,
  stub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('device claim, release and revoke (HAR-142, against the stub and a fake simdevice)', () => {
  const runClaims = (options: StubOptions = {}) =>
    runAgainstStub(options, 'ok', [claimGroup, releaseGroup, revokeGroup]);

  it('(a) passes every step, leaves nothing behind, and prints no code, key or claim body', async () => {
    const result = await runClaims();

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    for (const step of [
      'PASS device claim › a fresh device acceptance-claim-<runId> is enrolled through DPS and shows an unclaimed code',
      'PASS device claim › POST /devices/claim for a guessed id, acceptance-guess-<runId>, never enrolled, is 403 CLAIM_REFUSED',
      'PASS device claim › POST /devices/claim for the enrolled, unclaimed device without its code is 403, the same body',
      'PASS device claim › POST /devices/claim with its code one symbol changed is 403, the same body',
      'PASS device claim › POST /devices/claim with its own code is then 201: a wrong code does not burn the right one',
      'PASS device claim › GET /devices/{id} as the owner reads it back with claimedAt',
      'PASS device claim › POST /devices/claim again with the same code is 200, the device unchanged',
      'PASS device claim › POST /devices/claim as the peer with the consumed code is 403, the same body',
      'PASS device claim › POST /devices/claim as the peer with a fresh well-formed guess is 403, the same body',
      'PASS device claim › GET /devices/{id} as the peer is 404',
      'PASS device claim › all five refusals were the same 403 body, with no request charge: no answer tells the cases apart',
      'PASS device claim › always: acceptance-claim-<runId> is released and its enrollment and hub identity deleted',
      'PASS device release › a reading from acceptance-release-<runId> reaches the owner while the owner holds it',
      'PASS device release › DELETE /devices/{id} releases acceptance-release-<runId> (204), and GET /temperatures/current/{id} as the old owner is 404',
      'PASS device release › its next reading never reaches the old owner, while a later reading from the owner’s control device does',
      'PASS device release › POST /devices/claim with the code it was claimed with before the release is 403 CLAIM_REFUSED',
      'PASS device release › after a twin sync it shows a new code, and the peer claims it with that code (201): ownership moved',
      'PASS device release › DELETE /devices/{id} as the peer releases it again (204)',
      'PASS device revoke › revoke-device.sh revokes it: exit 0, "revoked acceptance-revoke-<runId>"',
      'PASS device revoke › simdevice --count 1 as the revoked device is refused by the hub and by DPS: it exits non-zero and sends nothing',
      'PASS device revoke › revoke-device.sh again prints "already revoked acceptance-revoke-<runId>"',
      'PASS device revoke › always: acceptance-revoke-<runId> is released and its enrollment and hub identity deleted',
    ]) {
      expect(result.lines).toContain(step);
    }
    // Each refusal is a 403 with no RU; the peer's are marked as the peer's.
    const refusals = result.lines.filter(line =>
      /^\s+POST\s+\/devices\/claim(\s+\(peer\))?\s+403\s/.test(line)
    );
    expect(refusals).toHaveLength(6);
    expect(refusals.filter(line => line.includes('(peer)'))).toHaveLength(2);
    expect(refusals.every(line => / RU -$/.test(line))).toBe(true);

    // #749, from the old suite-wide delete list: the claim group's cleanup; the
    // release group's release by the owner, the peer's after it re-claimed, and
    // the control's cleanup; the revoke group's cleanup.
    const deletes = currentStub()
      .requests.filter(r => r.method === 'DELETE' && r.path.startsWith('/api/devices/'))
      .map(r => ({
        id: decodeURIComponent(r.path.slice('/api/devices/'.length)),
        as: r.authorization === `Bearer ${PEER_TOKEN}` ? 'peer' : 'owner',
      }));
    const released = expect.stringMatching(/^acceptance-release-\d/);
    expect(deletes).toEqual([
      { id: expect.stringMatching(/^acceptance-claim-\d/), as: 'owner' },
      { id: released, as: 'owner' },
      { id: released, as: 'peer' },
      { id: expect.stringMatching(/^acceptance-control-\d/), as: 'owner' },
      { id: expect.stringMatching(/^acceptance-revoke-\d/), as: 'owner' },
    ]);
    expect(deletes[2].id).toBe(deletes[1].id);
    // The peer's re-claim of the released device is its own line.
    expect(
      result.lines.filter(line => /^\s+POST\s+\/devices\/claim\s+\(peer\)\s+201\s/.test(line))
    ).toHaveLength(1);
    // HAR-142: the revoked device is revoked twice before it is deleted.
    const revoked = deletes[4].id;
    expect(
      currentStub()
        .scriptRuns.filter(r => r.args[r.args.indexOf('--device-id') + 1] === revoked)
        .map(r => r.script)
    ).toEqual(['enrol-device.sh', 'revoke-device.sh', 'revoke-device.sh', 'delete-device.sh']);

    // The released device's first reading went to the owner, its next to no
    // one; the control's to the owner; the revoked device's was refused.
    const sends = currentStub().freshSends.map(({ deviceId, ...rest }) => ({
      device: deviceId.replace(/-\d{14}-[0-9a-f]{6}$/, ''),
      ...rest,
    }));
    expect(sends).toEqual([
      { device: 'acceptance-release', pushedTo: 'owner' },
      { device: 'acceptance-release' },
      { device: 'acceptance-control', pushedTo: 'owner' },
      { device: 'acceptance-revoke', refused: true },
    ]);
    // HAR-120: the window after the control's reading ran its live 15 s.
    expect(fakeClock.slept).toContain(RELEASE_WAIT.graceMs);
    expect(RELEASE_WAIT).toEqual({ capMs: 90_000, graceMs: 15_000 });

    // Nothing is left: no device, no enrollment, no revoked identity.
    expect(currentStub().deviceIds()).toEqual([SIM_DEVICE, CHART_DEVICE].sort());
    expect(currentStub().enrolledIds()).toEqual([]);
    expect(currentStub().revokedIds()).toEqual([]);
    // The revoked device's refusal is its own failure line, the last on stderr.
    expect(
      result.lines.find(line =>
        /^\s+EXEC\s+simdevice \(acceptance-revoke-\S+\) --count 1 /.test(line)
      )
    ).toMatch(/ exit 1 /);
    // No code (right or wrong), key, certificate or claim body is printed.
    expect(currentStub().mintedCodes).toHaveLength(5);
    for (const code of currentStub().mintedCodes) expect(result.output).not.toContain(code);
    expect(result.output).not.toMatch(
      /[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}/
    );
    expect(result.output).not.toContain('"claimCode"');
    expect(result.output).not.toContain('PRIVATE KEY');
    expect(result.output).not.toContain('BEGIN CERTIFICATE');
    expect(result.output).not.toContain(SIGNALR_CLIENT_TOKEN);
  });

  it('(b) fails the guessed-id step when a refusal tells an unknown id apart', async () => {
    const result = await runClaims({ claimOracle: true });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toEqual([
      expect.stringContaining(
        'FAIL device claim › POST /devices/claim for a guessed id, acceptance-guess-<runId>, never enrolled, is 403 CLAIM_REFUSED — POST /devices/claim → 403: body.error is "DEVICE_NOT_FOUND", not CLAIM_REFUSED'
      ),
    ]);
    // The cleanup still ran: the device was never claimed, so 204 or 404 is fine.
    expect(result.lines).toContain(
      'PASS device claim › always: acceptance-claim-<runId> is released and its enrollment and hub identity deleted'
    );
    expect(currentStub().enrolledIds()).toEqual([]);
  });

  it('(b) fails when a released device still reaches its old owner, and still cleans up', async () => {
    const result = await runClaims({ releaseLeaks: true });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatch(
      /^FAIL device release › its next reading never reaches the old owner, while a later reading from the owner’s control device does — simdevice \(acceptance-control-\S+\) → exit 0: after the release the old owner received 1 reading\(s\) from acceptance-release-\S+ \(timestamp "[^"]+"; the next one sent was [^)]+\)$/
    );
    expect(result.lines).toContain(
      'SKIP device release › the SignalR connection stops (an earlier proof in this group failed)'
    );
    for (const cleanup of [
      'PASS device release › always: acceptance-release-<runId> is released by whoever holds it and its enrollment and hub identity deleted',
      'PASS device release › always: acceptance-control-<runId> is released and its enrollment and hub identity deleted',
    ]) {
      expect(result.lines).toContain(cleanup);
    }
    // The failure stopped the connection itself.
    const calls = currentStub().signalRRequests.map(r => `${r.method} ${r.path.split('?')[0]}`);
    expect(calls.filter(call => call === 'DELETE /client/')).toHaveLength(
      calls.filter(call => call === 'POST /client/negotiate').length
    );
    expect(currentStub().deviceIds()).toEqual([SIM_DEVICE, CHART_DEVICE].sort());
    expect(currentStub().enrolledIds()).toEqual([]);
  });

  it('(b) fails when a revoked device is still accepted, and still releases and deletes it', async () => {
    const result = await runClaims({ revokeIgnored: true });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatch(
      /^FAIL device revoke › simdevice --count 1 as the revoked device is refused by the hub and by DPS: it exits non-zero and sends nothing — simdevice \(acceptance-revoke-\S+\) → exit 0: simdevice as the revoked acceptance-revoke-\S+ exited 0 and printed 1 reading\(s\): the revoked device was accepted$/
    );
    expect(result.lines).toContain(
      'PASS device revoke › always: acceptance-revoke-<runId> is released and its enrollment and hub identity deleted'
    );
    expect(currentStub().deviceIds()).toEqual([SIM_DEVICE, CHART_DEVICE].sort());
    expect(currentStub().enrolledIds()).toEqual([]);
  });
  it('HAR-120: the release proof gives up on the first reading at exactly its 90 s cap', async () => {
    const result = await runAgainstStub({ freshPushDropped: 'release' }, 'ok', [releaseGroup]);

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatch(
      /^FAIL device release › a reading from acceptance-release-<runId> reaches the owner while the owner holds it — simdevice \(acceptance-release-\S+\) → exit 0: sent a reading as acceptance-release-\S+ \(timestamp [^)]+\), but it did not reach the owner: nothing within the 90 s cap; the connection is Connected$/
    );
    expect(fakeClock.slept).toEqual([RELEASE_WAIT.capMs]);
    expect(fakeClock.deadlines()).toEqual([]);
    expect(currentStub().freshSends.map(send => send.dropped)).toEqual([true]);
    expect(currentStub().deviceIds()).toEqual([SIM_DEVICE, CHART_DEVICE].sort());
    expect(currentStub().enrolledIds()).toEqual([]);
  });

  it('HAR-120: the release proof gives up on the control device’s reading at exactly its 90 s cap, before any grace', async () => {
    const result = await runAgainstStub({ freshPushDropped: 'control' }, 'ok', [releaseGroup]);

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatch(
      /^FAIL device release › its next reading never reaches the old owner, while a later reading from the owner’s control device does — simdevice \(acceptance-control-\S+\) → exit 0: the control device's reading \(timestamp [^)]+\) did not reach the owner, so the path to the owner was not shown to work: nothing within the 90 s cap; the connection is Connected$/
    );
    expect(fakeClock.slept).toEqual([RELEASE_WAIT.capMs]);
    expect(fakeClock.deadlines()).toEqual([]);
    expect(currentStub().deviceIds()).toEqual([SIM_DEVICE, CHART_DEVICE].sort());
    expect(currentStub().enrolledIds()).toEqual([]);
  });

  it('a revoked device whose simdevice never exits is killed at exactly 120 s, and still released and deleted', async () => {
    const running = runAgainstStub({ revokedSendHangs: true }, 'ok', [revokeGroup]);
    await fakeClock.armed(REVOKED_SEND_KILL_MS);
    // The kill only once the stub has answered the send, so no request is left open.
    await currentStub().whenSendHung();
    expect(fakeClock.deadlines()).toEqual([REVOKED_SEND_KILL_MS]);
    fakeClock.advance(REVOKED_SEND_KILL_MS);
    const result = await running;

    expect(REVOKED_SEND_KILL_MS).toBe(120_000);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatch(
      /^FAIL device revoke › simdevice --count 1 as the revoked device is refused by the hub and by DPS: it exits non-zero and sends nothing — simdevice \(acceptance-revoke-\S+\) → exit killed: simdevice as the revoked acceptance-revoke-\S+ did not exit within its 120000 ms limit and was killed: it should be refused at once$/
    );
    expect(currentStub().freshSends.map(send => send.hung)).toEqual([true]);
    expect(result.lines).toContain(
      'PASS device revoke › always: acceptance-revoke-<runId> is released and its enrollment and hub identity deleted'
    );
    expect(currentStub().deviceIds()).toEqual([SIM_DEVICE, CHART_DEVICE].sort());
    expect(currentStub().enrolledIds()).toEqual([]);
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('device claim: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(claimGroup, 'device claim', [
    ['POST /devices/claim', 1, 1],
    ['DELETE /devices/{id}', 1, 1],
    ['GET /devices/{id}', 1, 1],
  ]);
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('device release: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(releaseGroup, 'device release', [
    ['POST /devices/claim', 1, 1],
    ['DELETE /devices/{id}', 3, 3],
    ['GET /devices/{id}', 1, 1],
  ]);
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('device revoke: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(revokeGroup, 'device revoke', [
    ['POST /devices/claim', 1, 1],
    ['DELETE /devices/{id}', 1, 1],
  ]);
});
