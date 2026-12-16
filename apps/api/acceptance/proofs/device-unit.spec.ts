/** #1024: the device unit proof against the stub, a fake simdevice and the proof's own fake controller. */
import unitGroup from './device-unit.proof';
import {
  FakeMode,
  Run,
  StubOptions,
  TOKEN,
  currentStub,
  installStubHarness,
  runAgainstStub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('device unit (#1024, against the stub and a fake simdevice)', () => {
  const GROUP = 'device unit ›';
  const STEPS = [
    'POST /devices/claim claims the simulated device for the owner',
    "PATCH /devices/{id} sets the simulated device's temperature unit to the other unit: 200",
    'simdevice --twin --count 0 --device-url <fake controller>: the twin names the unit and the controller is told it',
    "the simulated device's temperature unit is restored",
  ];
  const [, PATCH, FORWARD, RESTORE] = STEPS;
  const runUnit = (options: StubOptions = {}, mode: FakeMode = 'ok') =>
    runAgainstStub(options, mode, [unitGroup]);
  const unitPatches = () =>
    currentStub().requests.filter(r => r.method === 'PATCH' && r.path.startsWith('/api/devices/'));
  const expectFailedAtForward = (result: Run, message: string) => {
    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${GROUP} ${FORWARD}`);
    expect(result.failures[0]).toContain(message);
    // The unit is restored after the failure too.
    expect(result.lines).toContain(`PASS ${GROUP} ${RESTORE} — fahrenheit`);
    expect(currentStub().simUnit()).toBe('fahrenheit');
    expect(unitPatches()).toHaveLength(2);
  };

  it('(a) passes: the unit PATCHed reaches the twin, simdevice and the controller; the unit is restored', async () => {
    const result = await runUnit();

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(result.lines).toContain(`PASS ${GROUP} ${STEPS[0]}`);
    expect(result.lines).toContain(`PASS ${GROUP} ${PATCH} — fahrenheit → celsius`);
    expect(result.lines).toContain(`PASS ${GROUP} ${FORWARD} — controller told celsius 1 time(s)`);
    expect(result.lines).toContain(`PASS ${GROUP} ${RESTORE} — fahrenheit`);
    // One reconnect, with simdevice's real flag syntax and a loopback controller.
    expect(currentStub().twinRuns).toHaveLength(1);
    expect(currentStub().twinRuns[0].slice(0, 6)).toEqual([
      '--twin',
      '--count',
      '0',
      '--timeout',
      '3m',
      '--device-url',
    ]);
    expect(currentStub().twinRuns[0][6]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(currentStub().simUnit()).toBe('fahrenheit');
    expect(result.output).not.toContain(TOKEN);
  });

  it('(a) a device in °C is set to °F for the proof, then back to °C', async () => {
    const result = await runUnit({ simUnit: 'celsius' });

    expect(result.failures).toEqual([]);
    expect(result.lines).toContain(`PASS ${GROUP} ${PATCH} — celsius → fahrenheit`);
    expect(result.lines).toContain(
      `PASS ${GROUP} ${FORWARD} — controller told fahrenheit 1 time(s)`
    );
    expect(currentStub().simUnit()).toBe('celsius');
  });

  it('(b) fails at API → twin when the PATCH does not write the unit to the twin, and restores the unit', async () => {
    const result = await runUnit({ unitFault: 'twin-skipped' });

    expectFailedAtForward(
      result,
      "API → twin: the twin's desired temperatureUnit, as simdevice read it, is fahrenheit, not celsius: the PATCH did not write the unit to the twin"
    );
    // The fake controller was told the twin's stale unit; the check before it failed.
    expect(result.failures[0]).not.toContain('pusher → controller');
  });

  it('(b) fails at pusher → controller when the unit line is printed but the controller was told nothing, and restores the unit', async () => {
    const result = await runUnit({ unitFault: 'not-passed-on' });

    expectFailedAtForward(
      result,
      'pusher → controller: the controller was told nothing, though simdevice printed the unit line for celsius'
    );
  });

  it('(b) fails at pusher → controller when the controller is told another unit, and restores the unit', async () => {
    const result = await runUnit({ unitFault: 'controller-wrong' });

    expectFailedAtForward(
      result,
      'pusher → controller: the controller was told fahrenheit at set_temperature_unit, not celsius at set_temperature_unit'
    );
  });

  it('(b) fails when simdevice exits non-zero, naming its exit, and restores the unit', async () => {
    const result = await runUnit({}, 'exit1');

    expectFailedAtForward(result, 'simdevice exited 1, expected 0');
  });

  it('(b) the restore fails, naming its status, when its PATCH is refused', async () => {
    const result = await runUnit({ unitFault: 'patch-fails' });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${GROUP} ${RESTORE}`);
    expect(result.failures[0]).toContain('500');
    expect(result.lines).toContain(`PASS ${GROUP} ${FORWARD} — controller told celsius 1 time(s)`);
  });

  it('(b) changes nothing when the claim fails: no PATCH, and the restore has nothing to do', async () => {
    const result = await runUnit({ simOwnedByOther: true });

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${GROUP} ${STEPS[0]}`);
    expect(result.lines).toContain(
      `SKIP ${GROUP} ${PATCH} (an earlier proof in this group failed)`
    );
    expect(result.lines).toContain(`PASS ${GROUP} ${RESTORE}`);
    expect(unitPatches()).toEqual([]);
    expect(currentStub().twinRuns).toEqual([]);
  });
});
