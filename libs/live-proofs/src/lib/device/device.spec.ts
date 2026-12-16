import { ClaimCodeError, readClaimCode } from './claim-code';
import type { DriverClock } from './clock';
import { failureOf, FakeChild, fakeClock, fakeSimDevice, isChildProcess } from './fakes.testing';
import { enrolDevice, ENROLMENT_CAP_MS, syncTwin } from './enrol';
import { claimCodeEnv, simDeviceEnv } from './env';
import { maskClaimCodes } from './redact';
import { runSimDevice } from './run';
import { setSpawn } from './spawn';

/**
 * #952: the Device driver through its interface, against a fake simdevice
 * (installed at the spawn seam) and a fake clock. Nothing is spawned and
 * nothing waits on real time.
 */

const CODE = '7K3M-9QXR-2HTV';
const OTHER_CODE = '9QXR-7K3M-2HTV';
const DEVICE = 'acceptance-temp-1';
const STATE = '/state/dir';

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

/** A `run` for the enrolment operations: the driver's simdevice run. */
function runAs(clock: DriverClock) {
  return (args: readonly string[], timeoutMs: number | undefined) =>
    runSimDevice('/opt/simdevice', args, simDeviceEnv({ PATH: '/bin' }, credential), {
      redact: maskClaimCodes,
      timeoutMs: timeoutMs ?? 120_000,
      clock,
    }).then(result => result.run);
}
const credential = {
  idScope: '0ne00SCOPE',
  endpoint: undefined,
  deviceId: DEVICE,
  stateDir: STATE,
};

describe('maskClaimCodes', () => {
  it('redacts a Claim Code, but not a UUID or a lower-case look-alike', () => {
    expect(maskClaimCodes(`code ${CODE}.`)).toBe('code [redacted].');
    const uuid = '3f2a9c1e-7K3M-9QXR-2HTV-0b1c2d3e4f5a';
    expect(maskClaimCodes(uuid)).toBe(uuid);
    expect(maskClaimCodes(CODE.toLowerCase())).toBe(CODE.toLowerCase());
  });

  it.each([
    ['a space', ' '],
    ['a comma', ','],
    ['a quote', '"'],
    ['nothing but a colon', ':'],
  ])('redacts two adjacent Claim Codes separated by %s (#804)', (_name, between) => {
    expect(maskClaimCodes(`${CODE}${between}${OTHER_CODE}`)).toBe(`[redacted]${between}[redacted]`);
  });
});

describe('simdevice environment', () => {
  it('keeps the base, drops other Device inputs, and sets only this Device', () => {
    const env = simDeviceEnv(
      {
        PATH: '/bin',
        SIMDEVICE_TOKEN: 'x',
        MEATGEEK_DEVICE_ID: 'someone-else',
        MEATGEEK_DPS_ENDPOINT: 'old.example',
      },
      credential
    );
    expect(env).toEqual({
      PATH: '/bin',
      MEATGEEK_DPS_ID_SCOPE: '0ne00SCOPE',
      MEATGEEK_DEVICE_ID: DEVICE,
      MEATGEEK_STATE_DIR: STATE,
    });
  });

  it('gives claim-code only PATH and HOME', () => {
    expect(claimCodeEnv({ PATH: '/bin', HOME: '/home/x', SECRET: 's' })).toEqual({
      PATH: '/bin',
      HOME: '/home/x',
    });
  });
});

describe('readClaimCode', () => {
  it('answers a Claim Code', async () => {
    const line = {
      deviceId: DEVICE,
      state: 'unclaimed',
      claimCode: CODE,
      expiresAt: '2026-12-16T00:00:00Z',
    };
    const fake = fakeSimDevice(() => ({ stdout: `${JSON.stringify(line)}\n`, exit: 0 }));
    restore = fake.restore;
    await expect(readClaimCode('/opt/simdevice', STATE, fakeClock())).resolves.toEqual(line);
    expect(fake.runs[0].args).toEqual(['claim-code', '--state-dir', STATE]);
    expect(Object.keys(fake.runs[0].env).sort()).toEqual(['HOME', 'PATH']);
  });

  it.each([
    ['claimed', { deviceId: DEVICE, state: 'claimed' }],
    ['expired', { deviceId: DEVICE, state: 'expired' }],
  ])('answers a %s line, which carries no Claim Code', async (_state, line) => {
    restore = fakeSimDevice(() => ({ stdout: `${JSON.stringify(line)}\n`, exit: 0 })).restore;
    await expect(readClaimCode('/opt/simdevice', STATE, fakeClock())).resolves.toEqual(line);
  });

  it('fails on a line whose state simdevice never prints', async () => {
    const line = { deviceId: DEVICE, state: 'pending', claimCode: CODE };
    restore = fakeSimDevice(() => ({ stdout: `${JSON.stringify(line)}\n`, exit: 0 })).restore;
    const error = await failureOf(readClaimCode('/opt/simdevice', STATE, fakeClock()));
    expect(error).toBeInstanceOf(ClaimCodeError);
    expect(error.message).not.toContain(CODE);
  });

  it('fails, naming the errno, when simdevice cannot be started', async () => {
    const clock = fakeClock();
    restore = setSpawn(() => {
      const child = new FakeChild();
      setImmediate(() =>
        child.emit('error', Object.assign(new Error('spawn /opt/simdevice'), { code: 'ENOENT' }))
      );
      if (!isChildProcess(child)) throw new Error('the fake child is not an EventEmitter');
      return child;
    });
    const error = await failureOf(readClaimCode('/opt/simdevice', STATE, clock));
    expect(error).toBeInstanceOf(ClaimCodeError);
    expect(error).toMatchObject({ exitCode: null, stderr: '' });
    expect(error.message).toBe('simdevice claim-code could not be started (ENOENT)');
    // The 30 s kill is cancelled: nothing is left armed on the clock.
    expect(clock.armed()).toBe(0);
  });

  it('answers "not yet" on exit 3', async () => {
    restore = fakeSimDevice(() => ({ stderr: 'no claim file\n', exit: 3 })).restore;
    await expect(readClaimCode('/opt/simdevice', STATE, fakeClock())).resolves.toEqual({
      state: 'no-claim-yet',
    });
  });

  it("fails with simdevice's message, redacted, and never its stdout", async () => {
    restore = fakeSimDevice(() => ({
      stdout: `{"claimCode":"${CODE}"} STDOUT-MARKER\n`,
      stderr: `boom: read ${CODE} failed\n`,
      exit: 1,
    })).restore;
    const failure = await failureOf(readClaimCode('/opt/simdevice', STATE, fakeClock()));
    expect(failure).toBeInstanceOf(ClaimCodeError);
    expect(failure).toMatchObject({ exitCode: 1, stderr: 'boom: read [redacted] failed' });
    expect(failure.message).toBe('simdevice claim-code exited 1: boom: read [redacted] failed');
    for (const text of [failure.message, String(failure.stack)]) {
      expect(text).not.toContain(CODE);
      expect(text).not.toContain('STDOUT-MARKER');
    }
  });

  it('fails, without stdout, when exit 0 prints no claim-code line', async () => {
    restore = fakeSimDevice(() => ({
      stdout: `claim code ${CODE} STDOUT-MARKER\n`,
      exit: 0,
    })).restore;
    const error = await failureOf(readClaimCode('/opt/simdevice', STATE, fakeClock()));
    expect(error).toBeInstanceOf(ClaimCodeError);
    expect(error).toMatchObject({ exitCode: 0 });
    expect(error.message).toContain('did not print one claim-code JSON line');
    expect(error.message).not.toContain(CODE);
    expect(error.message).not.toContain('STDOUT-MARKER');
  });

  it('kills a run still going when the clock reaches 30 s, and fails naming the limit', async () => {
    const clock = fakeClock();
    restore = fakeSimDevice(() => ({ exit: 'hang' })).restore;
    let settled = false;
    const reading = failureOf(
      readClaimCode('/opt/simdevice', STATE, clock).finally(() => {
        settled = true;
      })
    );
    clock.advance(29_999);
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(clock.armed()).toBe(1);
    clock.advance(1);
    const error = await reading;
    expect(error).toBeInstanceOf(ClaimCodeError);
    expect(error.message).toBe('simdevice claim-code did not finish in 30000 ms');
  });
});

describe('enrolDevice and syncTwin', () => {
  const enrolled: string[] = [];
  const enrolCertificate = async (certificate: string) => {
    enrolled.push(certificate);
  };
  beforeEach(() => {
    enrolled.length = 0;
  });

  it('enrols: identity init, the certificate, then one twin sync that succeeds', async () => {
    const clock = fakeClock();
    const fake = fakeSimDevice(() => ({ exit: 0, takesMs: 1_000 }), clock);
    restore = fake.restore;
    const run = await enrolDevice({
      deviceId: DEVICE,
      stateDir: STATE,
      run: runAs(clock),
      enrolCertificate,
      clock,
    });
    expect(run.exitCode).toBe(0);
    expect(fake.runs.map(r => r.args.join(' '))).toEqual([
      `identity init --device-id ${DEVICE} --state-dir ${STATE}`,
      '--twin --count 0 --timeout 6m',
    ]);
    expect(enrolled).toEqual([`${STATE}/identity/device.crt`]);
    expect(fake.runs[1].env['MEATGEEK_DEVICE_ID']).toBe(DEVICE);
  });

  it('waits by time: a twin sync that succeeds at 2 m 10 s is enrolment success (#925)', async () => {
    const clock = fakeClock();
    let syncs = 0;
    const fake = fakeSimDevice(args => {
      if (args[0] !== '--twin') return { exit: 0 };
      syncs += 1;
      return clock.time >= 130_000
        ? { exit: 0 }
        : { exit: 1, stderr: 'provision: registration still "assigning"\n', takesMs: 60_000 };
    }, clock);
    restore = fake.restore;
    await expect(
      enrolDevice({ deviceId: DEVICE, stateDir: STATE, run: runAs(clock), enrolCertificate, clock })
    ).resolves.toMatchObject({ exitCode: 0 });
    expect(syncs).toBe(3);
    expect(clock.time).toBeLessThan(ENROLMENT_CAP_MS);
  });

  it('gives up at the 5-minute time limit, naming the Device and what simdevice said last', async () => {
    const clock = fakeClock();
    const starts: number[] = [];
    restore = fakeSimDevice(() => {
      starts.push(clock.time);
      return {
        exit: 1,
        stderr: `connecting\nprovision: still "assigning" (code ${CODE})\n`,
        takesMs: 20_000,
      };
    }, clock).restore;
    const error = await failureOf(syncTwin({ deviceId: DEVICE, run: runAs(clock), clock }));
    expect(error.message).toBe(
      `simdevice --twin --count 0 for ${DEVICE}: not done within the 300 s cap; ` +
        'last saw exited 1, expected 0: provision: still "assigning" (code [redacted])'
    );
    // No sync starts at or after the cap; the wait went on until it.
    expect(Math.max(...starts)).toBeLessThan(ENROLMENT_CAP_MS);
    expect(clock.time).toBeGreaterThanOrEqual(ENROLMENT_CAP_MS);
  });

  it('names the kill when a twin sync outlasts its own limit', async () => {
    const clock = fakeClock();
    restore = fakeSimDevice(() => ({ exit: 'hang' }), clock).restore;
    const syncing = failureOf(syncTwin({ deviceId: DEVICE, run: runAs(clock), clock }));
    await new Promise(resolve => setImmediate(resolve));
    clock.advance(390_000);
    const error = await syncing;
    expect(error.message).toContain('did not exit within its 390000 ms limit and was killed');
  });

  it('fails, naming the errno, when simdevice cannot be started', async () => {
    const clock = fakeClock();
    restore = setSpawn(() => {
      const child = new FakeChild();
      setImmediate(() =>
        child.emit('error', Object.assign(new Error('spawn'), { code: 'EACCES' }))
      );
      if (!isChildProcess(child)) throw new Error('the fake child is not an EventEmitter');
      return child;
    });
    await expect(syncTwin({ deviceId: DEVICE, run: runAs(clock), clock })).rejects.toThrow(
      'simdevice could not be started (EACCES)'
    );
    expect(clock.armed()).toBe(0);
  });

  it('stops at a failed identity init, before the certificate', async () => {
    const clock = fakeClock();
    restore = fakeSimDevice(() => ({ exit: 2, stderr: 'state dir not writable\n' }), clock).restore;
    await expect(
      enrolDevice({ deviceId: DEVICE, stateDir: STATE, run: runAs(clock), enrolCertificate, clock })
    ).rejects.toThrow(
      `simdevice identity init for ${DEVICE} exited 2, expected 0: state dir not writable`
    );
    expect(enrolled).toEqual([]);
  });
});
