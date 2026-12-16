/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import sweepGroup from './acceptance-device-sweep.proof';
import {
  CHART_DEVICE,
  DPS_HOST,
  HUB_HOST,
  PEER_TOKEN,
  RU,
  SIM_DEVICE,
  TOKEN,
  dpsEnv,
  currentStub,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  run,
  runAgainstStub,
  setDeviceScriptsDir,
  setStub,
  simEnv,
  standingStateDir,
  startStub,
  stub,
  writeFakeDeviceScripts,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('live acceptance runner (against an in-process stub)', () => {
  /** HAR-85: each DELETE /devices/{id} the run sent, in order: the device id
   *  and who sent it. */
  const deviceDeletes = () =>
    currentStub()
      .requests.filter(r => r.method === 'DELETE' && r.path.startsWith('/api/devices/'))
      .map(r => ({
        id: decodeURIComponent(r.path.slice('/api/devices/'.length)),
        as: r.authorization === `Bearer ${PEER_TOKEN}` ? 'peer' : 'owner',
      }));

  it('(a) HAR-85: the sweep deletes every acceptance-* device an earlier run left, first', async () => {
    const left = [
      'acceptance-20261119101500-aa11bb',
      'acceptance-temp-20261119101500-aa11bb',
      'acceptance-cook-20261119101500-aa11bb',
      'acceptance-20261118090000-cc22dd',
    ];
    const result = await runAgainstStub({ devicesAtStart: [...left, 'backyard-smoker'] });

    expect(result.failures).toEqual([]);
    // The sweep runs before any other group: its deletes come first.
    expect(deviceDeletes().slice(0, left.length)).toEqual(left.map(id => ({ id, as: 'owner' })));
    expect(result.output).toMatch(/^METRIC acceptance-devices-before 7$/m);
    expect(result.output).toMatch(/^METRIC acceptance-devices-swept 4$/m);
    expect(result.output).toMatch(/^METRIC acceptance-devices-after 3$/m);
    const sweepStarts = result.lines.indexOf(
      'RUN  device sweep › DELETE /devices/{id} and delete-device.sh for every acceptance-* device an earlier run left'
    );
    expect(sweepStarts).toBeGreaterThanOrEqual(0);
    expect(sweepStarts).toBeLessThan(
      result.lines.findIndex(line => line.startsWith('RUN  cooks lifecycle ›'))
    );
    // HAR-140: each one is handed to delete-device.sh after its release;
    // none of them ever had an enrollment.
    expect(currentStub().scriptRuns.slice(0, left.length)).toEqual(
      left.map(id => ({
        script: 'delete-device.sh',
        args: [
          '--device-id',
          id,
          '--only-prefix',
          'acceptance-',
          '--auth-type',
          'login',
          '--dps',
          DPS_HOST,
          '--hub',
          HUB_HOST,
        ],
      }))
    );
    left.forEach(id => expect(result.output).toContain(`already deleted ${id}`));
    // A device that is not an acceptance device stays, as do the standing ones.
    expect(currentStub().deviceIds()).toEqual(['backyard-smoker', SIM_DEVICE, CHART_DEVICE].sort());
  });

  it('(a) HAR-136: the sweep stops a cook an earlier run left active before it releases the device', async () => {
    const left = 'acceptance-cook-20261119101500-aa11bb';
    const result = await runAgainstStub({ devicesAtStart: [left], activeCookAtStartOn: [left] });

    expect(result.failures).toEqual([]);
    expect(deviceDeletes()[0]).toEqual({ id: left, as: 'owner' });
    const sweepCalls = currentStub()
      .requests.filter(r => r.path.includes(encodeURIComponent(left)) || r.path.endsWith('/stop'))
      .map(
        r => `${r.method} ${r.path.replace(/\/api\/cooks\/[^/]+\/stop$/, '/api/cooks/{id}/stop')}`
      )
      .slice(0, 3);
    // List the device's active cooks, stop the one found, then release.
    expect(sweepCalls).toEqual([
      `GET /api/cooks?deviceId=${left}&status=active`,
      'POST /api/cooks/{id}/stop',
      `DELETE /api/devices/${left}`,
    ]);
    expect(currentStub().deviceIds()).not.toContain(left);
  });

  it('(a) #345: the sweep stops every cook an earlier run left active, on any device, but not the chart cook', async () => {
    // A group that failed before its stop leaves its cook active on the
    // standing device, or on a device that is not the suite's.
    // The chart cook is active inside its span (#348 stops it only after
    // 12 h), so the sweep must leave it.
    const left = [SIM_DEVICE, SIM_DEVICE, 'backyard-smoker'];
    const result = await runAgainstStub(
      { devicesAtStart: ['backyard-smoker'], activeCookAtStartOn: left, chartCook: 'fresh' },
      'ok',
      [sweepGroup]
    );

    expect(result.failures).toEqual([]);
    expect(result.lines).toContain(
      'PASS device sweep › POST /cooks/{cookId}/stop for every cook an earlier run left active (the standing chart cook excepted)'
    );
    expect(
      currentStub().requests.filter(r => r.method === 'POST' && r.path.endsWith('/stop'))
    ).toHaveLength(3);
    // Only the chart device's standing cook is still active.
    expect(currentStub().activeCookDevices()).toEqual([CHART_DEVICE]);
    expect(result.lines).toContain('METRIC acceptance-cooks-stopped 3');
  });

  it('(a) #345: the sweep reads every page of the active cooks before it stops them', async () => {
    const left = [SIM_DEVICE, SIM_DEVICE, SIM_DEVICE];
    // The chart cook is active inside its span, so it is on a page too.
    const result = await runAgainstStub(
      { activeCookAtStartOn: left, cooksPageSize: 1, chartCook: 'fresh' },
      'ok',
      [sweepGroup]
    );

    expect(result.failures).toEqual([]);
    const pages = currentStub()
      .requests.filter(r => r.method === 'GET' && r.path.startsWith('/api/cooks?'))
      .map(r => new URLSearchParams(r.path.split('?')[1]).get('continuationToken'));
    // Three leftovers and the chart cook, one per page.
    expect(pages).toEqual([null, 'c-1', 'c-2', 'c-3']);
    expect(currentStub().activeCookDevices()).toEqual([CHART_DEVICE]);
    expect(result.lines).toContain('METRIC acceptance-cooks-stopped 3');
  });

  it('(a) #345: with no cook left active, the sweep stops nothing', async () => {
    const result = await runAgainstStub({}, 'ok', [sweepGroup]);

    expect(result.failures).toEqual([]);
    expect(currentStub().requests.filter(r => r.path.endsWith('/stop'))).toHaveLength(0);
    expect(result.lines).toContain('METRIC acceptance-cooks-stopped 0');
  });

  it('(b) HAR-136: a release with a cook still active is 409 COOK_ACTIVE, so the lifecycle cleanup stops it first', async () => {
    // The chart step fails, so the lifecycle's own stop is skipped and its
    // cook is still active when the always-run cleanup releases the device.
    const result = await runAgainstStub({ chartFault: 'bad-body' });

    expect(result.failures).toHaveLength(1);
    expect(result.lines).toContain(
      'PASS cooks lifecycle › always: acceptance-cook-<runId> is released and its enrollment and hub identity deleted'
    );
    const cleanup = deviceDeletes().find(d => d.id.startsWith('acceptance-cook-'));
    expect(cleanup).toEqual({ id: expect.stringMatching(/^acceptance-cook-/), as: 'owner' });
    expect(currentStub().deviceIds()).toEqual([SIM_DEVICE, CHART_DEVICE].sort());
  });

  it('HAR-85: the sweep never deletes the standing simulated or chart device, whatever its id', async () => {
    const standing = ['acceptance-standing-sim', 'acceptance-standing-chart'];
    // The stub's own chart device is replaced by `standing[1]`.
    setStub(
      await startStub({
        devicesAtStart: [...standing, 'acceptance-old-run'],
        chartCook: 'none',
      })
    );
    setDeviceScriptsDir(writeFakeDeviceScripts());
    const result = await run(
      {
        ACCEPTANCE_BASE_URL: currentStub().baseUrl,
        ACCEPTANCE_BEARER_TOKEN: TOKEN,
        ACCEPTANCE_PEER_BEARER_TOKEN: PEER_TOKEN,
        ...simEnv(),
        ACCEPTANCE_SIM_DEVICE_ID: standing[0],
        ACCEPTANCE_CHART_DEVICE_ID: standing[1],
        ACCEPTANCE_CHART_STATE_DIR: standingStateDir(standing[1]),
        ...dpsEnv,
      },
      [sweepGroup]
    );

    expect(result.failures).toEqual([]);
    expect(deviceDeletes()).toEqual([{ id: 'acceptance-old-run', as: 'owner' }]);
    // HAR-140: and only it is handed to delete-device.sh.
    expect(currentStub().scriptRuns.map(r => r.args[r.args.indexOf('--device-id') + 1])).toEqual([
      'acceptance-old-run',
    ]);
    expect(currentStub().deviceIds()).toEqual([...standing, SIM_DEVICE].sort());
  });

  it('(b) HAR-85: a failed step still deletes the device its group registered', async () => {
    const result = await runAgainstStub({
      failRoute: { route: 'PATCH /devices/{id}', status: 503 },
    });

    // #1024: the device unit group PATCHes too: its PATCH fails, and its
    // always-run restore still runs and fails on the same 503. Nothing else fails.
    expect(result.failures.map(f => f.split(' — ')[0])).toEqual([
      "FAIL device unit › PATCH /devices/{id} sets the simulated device's temperature unit to the other unit: 200",
      "FAIL device unit › the simulated device's temperature unit is restored",
      'FAIL devices › PATCH /devices/{id} changes the location',
    ]);
    expect(result.lines).toContain(
      'PASS devices › always: acceptance-device-<runId> is released and its enrollment and hub identity deleted'
    );
    expect(currentStub().deviceIds()).toEqual([SIM_DEVICE, CHART_DEVICE].sort());
  });

  it('(b) HAR-85: fails when the peer can delete the owner’s device', async () => {
    const result = await runAgainstStub({ deviceDeleteFault: 'peer-deletes' });

    expect(result.exitCode).not.toBe(0);
    // The always-run cleanup then finds the device gone: 404, not its 204.
    expect(result.failures).toHaveLength(2);
    expect(result.failures[0]).toContain(
      'FAIL devices › DELETE /devices/{id} as the peer is 403 DEVICE_NOT_OWNED and the device stays'
    );
    expect(result.failures[1]).toContain(
      'FAIL devices › always: acceptance-device-<runId> is released and its enrollment and hub identity deleted — DELETE /devices/{id} → 404: expected 204, got 404'
    );
    expect(result.failures[0]).toContain(
      'DELETE /devices/{id} (peer) → 204: expected 403, got 204'
    );
  });

  it('(b) HAR-85: fails when a delete answers 204 but the device is still there', async () => {
    const result = await runAgainstStub({ deviceDeleteFault: 'keeps' });

    expect(result.exitCode).not.toBe(0);
    // The devices group sees its device again; the sweep is clean (nothing
    // left by an earlier run), and the other groups only DELETE. HAR-142: the
    // release group reads its released device's current reading as the old
    // owner, which it still holds.
    expect(result.failures).toEqual([
      expect.stringContaining(
        'FAIL device release › DELETE /devices/{id} releases acceptance-release-<runId> (204), and GET /temperatures/current/{id} as the old owner is 404 — GET /temperatures/current/{deviceId} → 404: body.error is "NO_READINGS", not DEVICE_NOT_FOUND'
      ),
      expect.stringContaining(
        'FAIL devices › GET /devices/{id} is 404 after the delete — GET /devices/{id} → 200: expected 404, got 200'
      ),
    ]);
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('device sweep: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(sweepGroup, 'device sweep', [
    ['POST /cooks', 0, 0],
    ['GET /cooks', 1, 1],
    ['POST /cooks/{cookId}/stop', 0, 0],
    ['GET /devices', 1, 1],
  ]);
});
