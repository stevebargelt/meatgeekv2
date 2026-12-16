import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

import { ClaimCodeError, readClaimCode } from './claim-code';
import type { DriverClock } from './clock';
import { enrolDevice, ENROLMENT_CAP_MS, syncTwin } from './enrol';
import { DIP_SMOKER_F, sendDip } from './dip';
import { claimCodeEnv, pathAndHome, simDeviceEnv } from './env';
import { DeviceDriverError } from './error';
import { maskClaimCodes } from './redact';
import { runSimDevice } from './run';
import { type ChildProcess, setSpawn } from './spawn';
import { startSimDevice } from './start';

/**
 * #952: the Device driver through its interface, against a fake simdevice
 * (installed at the spawn seam) and a fake clock. Nothing is spawned and
 * nothing waits on real time.
 */

const CODE = '7K3M-9QXR-2HTV';
const OTHER_CODE = '9QXR-7K3M-2HTV';
const DEVICE = 'acceptance-temp-1';
const STATE = '/state/dir';

/** A fake clock: `sleep` moves the time on at once; `after` fires when the
 *  time reaches it (`advance`). */
function fakeClock() {
  const sleeps: number[] = [];
  const timers: { at: number; fire: () => void; live: boolean }[] = [];
  const c = {
    time: 0,
    sleeps,
    now: () => c.time,
    sleep: (ms: number) => {
      c.sleeps.push(ms);
      c.time += ms;
      return Promise.resolve();
    },
    after: (ms: number, fire: () => void) => {
      const timer = { at: c.time + ms, fire, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    advance: (ms: number) => {
      c.time += ms;
      for (const timer of timers) {
        if (timer.live && timer.at <= c.time) {
          timer.live = false;
          timer.fire();
        }
      }
    },
    armed: () => timers.filter(t => t.live).length,
  };
  return c satisfies DriverClock;
}

/** What one fake simdevice run does: print, exit, and optionally take time. */
interface FakeRun {
  readonly stdout?: string;
  readonly stderr?: string;
  /** Exit code; `null` is a run killed from outside (no exit code); `'hang'`
   *  never exits until killed. */
  readonly exit: number | null | 'hang';
  readonly takesMs?: number;
}

/** Install a fake simdevice at the spawn seam. `answer` decides each run. */
function fakeSimDevice(
  answer: (args: readonly string[]) => FakeRun,
  clock?: ReturnType<typeof fakeClock>
) {
  const runs: { args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const restore = setSpawn((_bin, args, env) => {
    runs.push({ args, env });
    const child = new FakeChild();
    const plan = answer(args);
    let closed = false;
    const close = (code: number | null) => {
      if (closed) return;
      closed = true;
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', code));
    };
    child.kill = () => {
      close(null);
      return true;
    };
    setImmediate(() => {
      if (plan.stdout) child.stdout.write(plan.stdout);
      if (plan.stderr) child.stderr.write(plan.stderr);
      clock?.advance(plan.takesMs ?? 0);
      if (plan.exit !== 'hang') close(plan.exit);
    });
    if (!isChildProcess(child)) throw new Error('the fake child is not an EventEmitter');
    return child;
  });
  return { runs, restore };
}

/** A fake simdevice process: piped stdout and stderr, and a kill. */
class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  kill: (signal?: string) => boolean = () => false;
}

/** The fake has every part of a child the driver uses. */
function isChildProcess(child: unknown): child is ChildProcess {
  return child instanceof FakeChild;
}

/** The error `promise` rejects with. */
async function failureOf(promise: Promise<unknown>): Promise<Error> {
  const outcome = await promise.then(
    () => undefined,
    (error: unknown) => error
  );
  if (!(outcome instanceof Error)) throw new Error('expected a rejection with an Error');
  return outcome;
}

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

  // #1005: the web proof's helpers tests checked this before #1002 moved them here.
  const LONG_STDERR = `${CODE} ${'x'.repeat(600)}\n`;
  const CAPPED = `[redacted] ${'x'.repeat(489)}`;

  it('fails on a kill from outside (no exit code), with stderr masked and capped at 500 characters', async () => {
    restore = fakeSimDevice(() => ({ stderr: LONG_STDERR, exit: null })).restore;
    const error = await failureOf(readClaimCode('/opt/simdevice', STATE, fakeClock()));
    expect(error).toBeInstanceOf(ClaimCodeError);
    expect(error).toMatchObject({ exitCode: null, stderr: CAPPED });
    expect(CAPPED).toHaveLength(500);
    expect(error.message).toBe(`simdevice claim-code exited (killed): ${CAPPED}`);
    expect(error.message).not.toContain(CODE);
  });

  it('fails on the 30 s kill with stderr masked and capped at 500 characters', async () => {
    const clock = fakeClock();
    restore = fakeSimDevice(() => ({ stderr: LONG_STDERR, exit: 'hang' })).restore;
    const reading = failureOf(readClaimCode('/opt/simdevice', STATE, clock));
    await new Promise(resolve => setImmediate(resolve));
    clock.advance(30_000);
    const error = await reading;
    expect(error).toBeInstanceOf(ClaimCodeError);
    expect(error).toMatchObject({ exitCode: null, stderr: CAPPED });
    expect(error.message).toBe(`simdevice claim-code did not finish in 30000 ms: ${CAPPED}`);
    expect(error.message).not.toContain(CODE);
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

/** A stdout line simdevice prints for one sent Reading. */
function sent(timestamp: string, extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ deviceId: DEVICE, timestamp, sentAt: timestamp, ...extra })}\n`;
}

describe('startSimDevice (#953)', () => {
  const env = simDeviceEnv(pathAndHome({ PATH: '/bin', HOME: '/h', SECRET: 'x' }), credential);

  it('runs simdevice with exactly the environment it is given: PATH, HOME and the Device', async () => {
    const fake = fakeSimDevice(() => ({ exit: 0 }));
    restore = fake.restore;
    await startSimDevice('/opt/simdevice', ['--count', '10'], env).exit;
    expect(fake.runs).toEqual([
      {
        args: ['--count', '10'],
        env: {
          PATH: '/bin',
          HOME: '/h',
          MEATGEEK_DPS_ID_SCOPE: '0ne00SCOPE',
          MEATGEEK_DEVICE_ID: DEVICE,
          MEATGEEK_STATE_DIR: STATE,
        },
      },
    ]);
  });

  it('reports the first Reading, with only its three fields, and what was sent', async () => {
    restore = fakeSimDevice(() => ({
      stdout:
        sent('2026-12-11T05:00:01.000Z', { claimCode: CODE }) + sent('2026-12-11T05:00:02.000Z'),
      stderr: `minted ${CODE}\nsent 2\n`,
      exit: 0,
    })).restore;
    const run = startSimDevice('/opt/simdevice', [], env);
    await expect(run.first).resolves.toEqual({
      deviceId: DEVICE,
      timestamp: '2026-12-11T05:00:01.000Z',
      sentAt: '2026-12-11T05:00:01.000Z',
    });
    const exit = await run.exit;
    expect(exit).toEqual({
      code: 0,
      count: 2,
      firstTimestamp: '2026-12-11T05:00:01.000Z',
      lastTimestamp: '2026-12-11T05:00:02.000Z',
      stderrFirstLine: 'minted [redacted]',
      stderrLastLine: 'sent 2',
    });
    expect(JSON.stringify(exit)).not.toContain(CODE);
  });

  it('a first line that is not JSON fails without quoting it', async () => {
    restore = fakeSimDevice(() => ({ stdout: `claim code ${CODE}\n`, exit: 0 })).restore;
    const error = await failureOf(startSimDevice('/opt/simdevice', [], env).first);
    expect(error.message).toBe('simdevice printed a first line that is not JSON');
  });

  it('an exit before any Reading names what simdevice said last, redacted', async () => {
    restore = fakeSimDevice(() => ({
      stderr: `connecting\ncould not register: code ${CODE}\n`,
      exit: 1,
    })).restore;
    const error = await failureOf(startSimDevice('/opt/simdevice', [], env).first);
    expect(error.message).toBe(
      'simdevice exited 1: could not register: code [redacted], before sending a Reading'
    );
  });

  it('kill stops a run still going', async () => {
    restore = fakeSimDevice(() => ({ exit: 'hang' })).restore;
    const run = startSimDevice('/opt/simdevice', [], env);
    run.kill();
    await expect(run.exit).resolves.toMatchObject({ code: null, count: 0 });
  });
});

describe('sendDip (#953)', () => {
  const env = simDeviceEnv(pathAndHome({ PATH: '/bin' }), credential);
  const from = Date.parse('2026-12-11T05:00:07.250Z');

  it('sends the dip: from the drop on, 500 ms apart, 200 ms between sends, at 150 °F; reports what was sent', async () => {
    const clock = fakeClock();
    const fake = fakeSimDevice(
      () => ({
        stdout: [0, 1, 2, 3, 4, 5].map(i => sent(new Date(from + i * 500).toISOString())).join(''),
        exit: 0,
      }),
      clock
    );
    restore = fake.restore;
    const report = await sendDip({
      bin: '/opt/simdevice',
      deviceId: DEVICE,
      env,
      fromMs: from,
      count: 6,
      timeoutMs: 30_000,
      clock,
    });
    expect(DIP_SMOKER_F).toBe(150);
    expect(fake.runs[0].args).toEqual([
      '--count',
      '6',
      '--interval',
      '200ms',
      '--smoker',
      '150',
      '--start',
      '2026-12-11T05:00:07.250Z',
      '--step',
      '500ms',
    ]);
    expect(fake.runs[0].env).toBe(env);
    expect(report).toMatchObject({
      code: 0,
      count: 6,
      firstTimestamp: '2026-12-11T05:00:07.250Z',
      lastTimestamp: '2026-12-11T05:00:09.750Z',
    });
    expect(clock.armed()).toBe(0);
  });

  it('fails, naming the Device, what simdevice said last and how many were sent', async () => {
    const clock = fakeClock();
    restore = fakeSimDevice(
      () => ({
        stdout: sent('2026-12-11T05:00:07.250Z'),
        stderr: `send: hub refused (code ${CODE})\n`,
        exit: 1,
      }),
      clock
    ).restore;
    const error = await failureOf(
      sendDip({
        bin: '/opt/simdevice',
        deviceId: DEVICE,
        env,
        fromMs: from,
        count: 6,
        timeoutMs: 30_000,
        clock,
      })
    );
    expect(error).toBeInstanceOf(DeviceDriverError);
    expect(error.message).toBe(
      `sending the dip as ${DEVICE}: simdevice exited 1: send: hub refused (code [redacted]); ` +
        'it reported 1 of 6 Readings sent'
    );
  });

  it('kills a dip still going at its time limit, and says so', async () => {
    const clock = fakeClock();
    restore = fakeSimDevice(() => ({ exit: 'hang' }), clock).restore;
    const sending = failureOf(
      sendDip({
        bin: '/opt/simdevice',
        deviceId: DEVICE,
        env,
        fromMs: from,
        count: 6,
        timeoutMs: 30_000,
        clock,
      })
    );
    await new Promise(resolve => setImmediate(resolve));
    clock.advance(30_000);
    expect((await sending).message).toBe(
      `sending the dip as ${DEVICE}: simdevice exited (killed) (killed at its 30000 ms limit); ` +
        'it reported 0 of 6 Readings sent'
    );
  });
});
