import { sendBurst } from './burst';
import { failureOf, FakeChild, fakeClock, fakeSimDevice, isChildProcess } from './fakes.testing';
import { startSteadySender, STOP_BOUND_MS } from './sender';
import { setSpawn } from './spawn';

/**
 * #966: the steady sender and the burst, through the driver's interface,
 * against a fake simdevice at the spawn seam and a fake clock.
 */

const BIN = '/opt/simdevice';
const DEVICE = 'meatgeek-dev-simulated-smoker-ios';
const ENV = { PATH: '/bin', MEATGEEK_DEVICE_ID: DEVICE };
const CODE = '7K3M-9QXR-2HTV';

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

/** Let pending stream and emitter callbacks run. */
const flush = () => new Promise(resolve => setImmediate(resolve));

/** Whether `promise` has settled yet, after pending callbacks ran. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  promise.then(
    () => (done = true),
    () => (done = true)
  );
  await flush();
  return done;
}

function reading(n: number): string {
  const timestamp = `2026-12-16T10:00:${String(n * 2).padStart(2, '0')}Z`;
  return `${JSON.stringify({ messageId: `m${n}`, deviceId: DEVICE, timestamp, sentAt: timestamp })}\n`;
}

/**
 * A long-running fake simdevice the test drives: it prints what the test
 * says, and answers a signal the way `onSignal` says. By default it answers
 * SIGTERM as simdevice does: an "interrupted" line on stderr, then exit 1.
 */
function steadySimDevice() {
  const spawns: { bin: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const signals: string[] = [];
  let child: FakeChild | undefined;
  let closed = false;
  const fake = {
    spawns,
    signals,
    /** Whether the fake process is still running. */
    running: () => child !== undefined && !closed,
    onSignal: (signal: string) => {
      // apps/data-pusher/internal/simdevice: SIGTERM cancels the send loop,
      // which says so on stderr and exits ExitSendFailed (1).
      if (signal === 'SIGTERM') {
        fake.say('simdevice: interrupted after 1 of 900 readings\n');
        fake.exit(1, null);
      }
      if (signal === 'SIGKILL') fake.exit(null, signal);
    },
    print: (text: string) => child?.stdout.write(text),
    say: (text: string) => child?.stderr.write(text),
    exit: (code: number | null, signal: string | null) => {
      if (!child || closed) return;
      closed = true;
      const ending = child;
      ending.stdout.end();
      ending.stderr.end();
      setImmediate(() => ending.emit('close', code, signal));
    },
  };
  restore = setSpawn((bin, args, env) => {
    spawns.push({ bin, args, env });
    const started = new FakeChild();
    started.kill = (signal?: string) => {
      signals.push(signal ?? 'SIGTERM');
      fake.onSignal(signal ?? 'SIGTERM');
      return true;
    };
    child = started;
    if (!isChildProcess(started)) throw new Error('the fake child is not an EventEmitter');
    return started;
  });
  return fake;
}

function start(clock = fakeClock()) {
  return startSteadySender({
    bin: BIN,
    env: ENV,
    deviceId: DEVICE,
    intervalMs: 2_000,
    count: 900,
    clock,
  });
}

describe('the steady sender', () => {
  it("runs simdevice's own binary, with the interval and count, and exactly the env given", () => {
    const fake = steadySimDevice();
    const sender = start();
    expect(fake.spawns).toEqual([
      { bin: BIN, args: ['--count', '900', '--interval', '2000ms'], env: ENV },
    ]);
    expect(sender.pid).toBe(4242);
  });

  it('reports what it sent: the count and the first and last timestamps', async () => {
    const fake = steadySimDevice();
    const sender = start();
    expect(sender.sent()).toEqual({ count: 0 });
    fake.print(`{"event":"twin"}\n${reading(0)}${reading(1)}`);
    fake.print(reading(2).slice(0, 10));
    await flush();
    expect(sender.sent()).toEqual({
      count: 2,
      first: '2026-12-16T10:00:00Z',
      last: '2026-12-16T10:00:02Z',
    });
    fake.print(reading(2).slice(10));
    await flush();
    expect(sender.sent()).toMatchObject({ count: 3, last: '2026-12-16T10:00:04Z' });
  });

  it('stop resolves only after simdevice has exited, counting its last Reading', async () => {
    const fake = steadySimDevice();
    fake.onSignal = () => undefined; // it takes a moment to wind down
    const sender = start();
    fake.print(reading(0));
    const stopping = sender.stop();
    expect(fake.signals).toEqual(['SIGTERM']);
    expect(await settled(stopping)).toBe(false);
    fake.print(reading(1));
    // As simdevice does once SIGTERM interrupts it: exit 1, and the stop
    // still succeeds, since it asked for that exit.
    fake.exit(1, null);
    await expect(stopping).resolves.toEqual({
      count: 2,
      first: '2026-12-16T10:00:00Z',
      last: '2026-12-16T10:00:02Z',
    });
    expect(fake.running()).toBe(false);
    await expect(sender.exited).resolves.toMatchObject({ code: 1, stopped: true });
  });

  it('#935: a stop never resolves while simdevice is still running, and fails at its bound naming the process', async () => {
    // What #935's bash stop did: the signal reached something else, and
    // simdevice went on sending.
    const clock = fakeClock();
    const fake = steadySimDevice();
    fake.onSignal = () => undefined;
    const sender = start(clock);
    fake.print(reading(0));
    const stopping = failureOf(sender.stop());
    fake.print(reading(1));
    clock.advance(STOP_BOUND_MS - 1);
    expect(await settled(stopping)).toBe(false);
    expect(fake.running()).toBe(true);
    clock.advance(1);
    const error = await stopping;
    expect(error.name).toBe('DeviceDriverError');
    expect(error.message).toBe(
      `simdevice (pid 4242) sending as ${DEVICE} did not exit within 10 s of SIGTERM; ` +
        'it may still be sending (#935). It had sent 2 Readings'
    );
    expect(fake.signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('a second stop is the same stop: one SIGTERM', async () => {
    const fake = steadySimDevice();
    const sender = start();
    const [a, b] = await Promise.all([sender.stop(), sender.stop()]);
    expect(a).toEqual(b);
    expect(fake.signals).toEqual(['SIGTERM']);
  });

  it('a stop after simdevice exited on its own resolves at once, sending no signal', async () => {
    const fake = steadySimDevice();
    const sender = start();
    fake.print(reading(0));
    fake.say(`iothub: connection lost (code ${CODE})\n`);
    fake.exit(1, null);
    await expect(sender.exited).resolves.toEqual({
      code: 1,
      signal: null,
      stopped: false,
      said: 'iothub: connection lost (code [redacted])',
      sent: { count: 1, first: '2026-12-16T10:00:00Z', last: '2026-12-16T10:00:00Z' },
    });
    await expect(sender.stop()).resolves.toMatchObject({ count: 1 });
    expect(fake.signals).toEqual([]);
  });

  it('firstReading resolves when the first Reading is sent', async () => {
    const fake = steadySimDevice();
    const sender = start();
    const first = sender.firstReading(60_000);
    expect(await settled(first)).toBe(false);
    fake.print(reading(0));
    await expect(first).resolves.toMatchObject({ count: 1 });
  });

  it('firstReading fails, with what simdevice said redacted, when it exits first', async () => {
    const fake = steadySimDevice();
    const sender = start();
    const first = failureOf(sender.firstReading(60_000));
    fake.say(`connecting\nprovision: refused (code ${CODE})\n`);
    fake.exit(1, null);
    expect((await first).message).toBe(
      `simdevice (pid 4242) sending as ${DEVICE} exited 1: provision: refused (code [redacted]) before sending a Reading`
    );
  });

  it('firstReading fails at its cap on the clock', async () => {
    const clock = fakeClock();
    steadySimDevice();
    const sender = start(clock);
    const first = failureOf(sender.firstReading(60_000));
    clock.advance(59_999);
    expect(await settled(first)).toBe(false);
    clock.advance(1);
    expect((await first).message).toBe(
      `simdevice (pid 4242) sending as ${DEVICE} sent no Reading within 60 s`
    );
  });

  it('names the errno when simdevice cannot be started', async () => {
    restore = setSpawn(() => {
      const child = new FakeChild();
      child.pid = undefined;
      setImmediate(() =>
        child.emit('error', Object.assign(new Error('spawn'), { code: 'ENOENT' }))
      );
      if (!isChildProcess(child)) throw new Error('the fake child is not an EventEmitter');
      return child;
    });
    const sender = start();
    await expect(sender.firstReading(60_000)).rejects.toThrow(
      `simdevice (pid none) sending as ${DEVICE} could not be started (ENOENT) before sending a Reading`
    );
  });
});

describe('the burst', () => {
  const burst = (clock = fakeClock()) =>
    sendBurst({
      bin: BIN,
      env: ENV,
      deviceId: DEVICE,
      count: 3,
      smokerF: 150,
      start: '2026-12-16T10:00:00Z',
      stepMs: 200,
      clock,
    });

  it('sends count Readings at the smoker temperature, stamped from start, and reports them', async () => {
    const fake = fakeSimDevice(() => ({
      stdout: [0, 1, 2]
        .map(i =>
          JSON.stringify({ messageId: `b${i}`, timestamp: `2026-12-16T10:00:00.${i * 2}00Z` })
        )
        .join('\n'),
      exit: 0,
    }));
    restore = fake.restore;
    await expect(burst()).resolves.toEqual({
      count: 3,
      first: '2026-12-16T10:00:00.000Z',
      last: '2026-12-16T10:00:00.400Z',
    });
    expect(fake.runs).toEqual([
      {
        args: [
          '--count',
          '3',
          '--smoker',
          '150',
          '--start',
          '2026-12-16T10:00:00Z',
          '--step',
          '200ms',
        ],
        env: ENV,
      },
    ]);
  });

  it('fails naming the Device and what simdevice said, redacted', async () => {
    restore = fakeSimDevice(() => ({
      stderr: `connecting\niothub: refused (code ${CODE})\n`,
      exit: 1,
    })).restore;
    await expect(burst()).rejects.toThrow(
      `simdevice burst of 3 Readings as ${DEVICE} exited 1, expected 0: iothub: refused (code [redacted])`
    );
  });

  it('fails when simdevice exits 0 having reported fewer Readings', async () => {
    restore = fakeSimDevice(() => ({
      stdout: JSON.stringify({ messageId: 'b0', timestamp: '2026-12-16T10:00:00Z' }),
      exit: 0,
    })).restore;
    await expect(burst()).rejects.toThrow(
      `simdevice burst of 3 Readings as ${DEVICE} exited 0 but reported 1 Readings`
    );
  });
});
