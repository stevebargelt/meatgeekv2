import { type ChildProcessByStdio, spawn } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createInterface } from 'readline';
import type { Readable, Writable } from 'stream';

/**
 * #966: the command-line adapter end to end: `bin/device-driver.cjs` as its
 * own process, driving a fake simdevice (`fake-simdevice.cjs`, a real
 * executable). Each command's JSON lines, its exit code, and SIGTERM stopping
 * the steady sender with simdevice gone. Every wait is on a process event.
 */

const DRIVER = join(__dirname, '..', '..', 'bin', 'device-driver.cjs');
const FAKE = join(__dirname, 'fake-simdevice.cjs');
const DEVICE = 'meatgeek-dev-simulated-smoker-ios';
const CODE = '7K3M-9QXR-2HTV';
/** The adapter's own environment holds a secret no simdevice may inherit. */
const DRIVER_ENV = {
  PATH: process.env['PATH'] ?? '',
  HOME: process.env['HOME'] ?? '',
  ACCEPTANCE_USER_PASSWORD: 'not-for-simdevice',
  MEATGEEK_DEVICE_ID: 'someone-else',
};

let stateDir: string;
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'device-driver-'));
});
afterEach(() => {
  // A failed test must not leave its fake simdevice running.
  const pidFile = join(stateDir, 'steady.pid');
  if (existsSync(pidFile)) {
    try {
      process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
    } catch {
      // Already gone, as every passing test leaves it.
    }
  }
  rmSync(stateDir, { recursive: true, force: true });
});

function deviceArgs(): string[] {
  return [
    '--simdevice',
    FAKE,
    '--device-id',
    DEVICE,
    '--state-dir',
    stateDir,
    '--id-scope',
    '0ne00SCOPE',
  ];
}

type Driver = ChildProcessByStdio<Writable, Readable, Readable>;

function start(args: readonly string[]): Driver {
  return spawn(process.execPath, [DRIVER, ...args], {
    env: DRIVER_ENV,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

interface Finished {
  readonly code: number | null;
  readonly lines: unknown[];
  readonly stderr: string;
}

/** Collect a driver's stdout lines (parsed) and stderr until it exits. */
function finished(driver: Driver, lines: unknown[] = []): Promise<Finished> {
  let stderr = '';
  driver.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  createInterface({ input: driver.stdout }).on('line', line => lines.push(JSON.parse(line)));
  return new Promise(resolve =>
    driver.on('close', code => resolve({ code, lines, stderr: stderr.trim() }))
  );
}

function run(args: readonly string[], stdin = ''): Promise<Finished> {
  const driver = start(args);
  driver.stdin.end(stdin);
  return finished(driver);
}

/** Resolves once `file` exists in the state dir: on a file-system event. */
function appears(file: string): Promise<void> {
  return new Promise(resolve => {
    const watcher = watch(stateDir, () => {
      if (!existsSync(join(stateDir, file))) return;
      watcher.close();
      resolve();
    });
    if (existsSync(join(stateDir, file))) {
      watcher.close();
      resolve();
    }
  });
}

/** What the fake simdevice was run with, one entry per run. */
function runs(): { args: string[]; env: string[] }[] {
  return readFileSync(join(stateDir, 'runs.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
}

const SIMDEVICE_ENV = [
  'HOME',
  'MEATGEEK_DEVICE_ID',
  'MEATGEEK_DPS_ID_SCOPE',
  'MEATGEEK_STATE_DIR',
  'PATH',
];

describe('device-driver', () => {
  it('redact: one JSON line per input line, adjacent Claim Codes both masked', async () => {
    await expect(run(['redact'], `a ${CODE},9QXR-7K3M-2HTV b\nplain\n`)).resolves.toEqual({
      code: 0,
      lines: [
        { op: 'redact', text: 'a [redacted],[redacted] b' },
        { op: 'redact', text: 'plain' },
      ],
      stderr: '',
    });
  });

  it('claim-code: the Claim Code line, or "not yet"', async () => {
    await expect(run(['claim-code', ...deviceArgs()])).resolves.toEqual({
      code: 0,
      lines: [{ op: 'claim-code', state: 'no-claim-yet' }],
      stderr: '',
    });
    const line = {
      deviceId: DEVICE,
      state: 'unclaimed',
      claimCode: CODE,
      expiresAt: '2026-12-17T00:00:00Z',
    };
    writeFileSync(join(stateDir, 'claim.json'), `${JSON.stringify(line)}\n`);
    await expect(run(['claim-code', ...deviceArgs()])).resolves.toEqual({
      code: 0,
      lines: [{ op: 'claim-code', ...line }],
      stderr: '',
    });
    expect(runs()[1]).toEqual({
      args: ['claim-code', '--state-dir', stateDir],
      env: ['HOME', 'PATH'],
    });
  });

  it('claim-code: exits 1, Claim Code masked, when simdevice prints no claim-code line', async () => {
    writeFileSync(join(stateDir, 'claim-garbled'), '');
    const result = await run(['claim-code', ...deviceArgs()]);
    expect(result.code).toBe(1);
    expect(result.lines).toEqual([]);
    expect(result.stderr).toMatch(/^device-driver: claim-code: \S/);
    expect(result.stderr).not.toContain(CODE);
  });

  it('chart-minute: no wait for a Claim long past; the first minute the chart shows', async () => {
    // 10:00:59 plus the 2 s skew allowance is past 10:01, so 10:02.
    await expect(
      run(['chart-minute', '--claimed-at', '2020-06-01T10:00:59.000Z'])
    ).resolves.toEqual({
      code: 0,
      lines: [
        {
          op: 'chart-minute',
          waitedMs: expect.any(Number),
          firstMinute: '2020-06-01T10:02:00.000Z',
        },
      ],
      stderr: '',
    });
  });

  it('chart-minute: exits 1 on a Claim ahead of the clock, and 2 without a time', async () => {
    const ahead = await run(['chart-minute', '--claimed-at', '2999-01-01T00:00:00Z']);
    expect(ahead).toEqual({
      code: 1,
      lines: [],
      stderr: expect.stringMatching(
        /^device-driver: chart-minute: the claim's time is \d+ ms ahead of the clock it is waited on$/
      ),
    });
    await expect(run(['chart-minute'])).resolves.toEqual({
      code: 2,
      lines: [],
      stderr: 'device-driver: chart-minute: --claimed-at is required',
    });
    await expect(run(['chart-minute', '--claimed-at', 'soon'])).resolves.toEqual({
      code: 2,
      lines: [],
      stderr: 'device-driver: chart-minute: --claimed-at must be an RFC 3339 time, not "soon"',
    });
    // Date.parse takes these: a zoneless time as local time, "1" as 2001.
    for (const text of ['2020-06-01T10:00:59', '1']) {
      await expect(run(['chart-minute', '--claimed-at', text])).resolves.toEqual({
        code: 2,
        lines: [],
        stderr: `device-driver: chart-minute: --claimed-at must be an RFC 3339 time, not "${text}"`,
      });
    }
  });

  it("sync-twin: one twin sync, with only the Device's environment", async () => {
    await expect(run(['sync-twin', ...deviceArgs()])).resolves.toEqual({
      code: 0,
      lines: [{ op: 'sync-twin', deviceId: DEVICE, exitCode: 0 }],
      stderr: '',
    });
    expect(runs()).toEqual([
      { args: ['--twin', '--count', '0', '--timeout', '6m'], env: SIMDEVICE_ENV },
    ]);
  });

  it('burst: what it sent, stamped from --start', async () => {
    const args = [
      '--count',
      '5',
      '--smoker',
      '150',
      '--step-ms',
      '200',
      '--start',
      '2026-12-16T10:01:02Z',
    ];
    await expect(run(['burst', ...deviceArgs(), ...args])).resolves.toEqual({
      code: 0,
      lines: [
        {
          op: 'burst',
          deviceId: DEVICE,
          count: 5,
          first: '2026-12-16T10:01:02.000Z',
          last: '2026-12-16T10:01:02.800Z',
        },
      ],
      stderr: '',
    });
    expect(runs()[0].args).toEqual([
      '--count',
      '5',
      '--smoker',
      '150',
      '--start',
      '2026-12-16T10:01:02Z',
      '--step',
      '200ms',
    ]);
  });

  it("burst: exits 1 with simdevice's last word, redacted", async () => {
    writeFileSync(join(stateDir, 'fail-burst'), '');
    const result = await run([
      'burst',
      ...deviceArgs(),
      ...['--count', '5', '--smoker', '150', '--step-ms', '200', '--start', '2026-12-16T10:01:02Z'],
    ]);
    expect(result).toEqual({
      code: 1,
      lines: [],
      stderr:
        `device-driver: burst: simdevice burst of 5 Readings as ${DEVICE} exited 1, expected 0: ` +
        'simdevice: iothub: refused (code [redacted])',
    });
  });

  it("burst: a count simdevice refuses exits 1 with simdevice's usage message", async () => {
    const result = await run([
      'burst',
      ...deviceArgs(),
      ...['--count', '0', '--smoker', '150', '--step-ms', '200', '--start', '2026-12-16T10:01:02Z'],
    ]);
    expect(result).toEqual({
      code: 1,
      lines: [],
      stderr:
        `device-driver: burst: simdevice burst of 0 Readings as ${DEVICE} exited 2, expected 0: ` +
        'simdevice: --count must be at least 1, got 0',
    });
  });

  it('exits 2 on a usage error', async () => {
    await expect(run(['burst', ...deviceArgs()])).resolves.toEqual({
      code: 2,
      lines: [],
      stderr: 'device-driver: burst: --count is required',
    });
    // #891: the caller picks the burst's stamp (after its wait past the
    // Claim's minute); the adapter never picks one.
    await expect(
      run(['burst', ...deviceArgs(), '--count', '5', '--smoker', '150', '--step-ms', '200'])
    ).resolves.toEqual({
      code: 2,
      lines: [],
      stderr: 'device-driver: burst: --start is required',
    });
    await expect(run(['nope'])).resolves.toMatchObject({ code: 2 });
  });

  it('steady: says it is sending; SIGTERM stops it, and it exits 0 only after simdevice has exited', async () => {
    const driver = start(['steady', ...deviceArgs(), '--interval-ms', '2000', '--count', '900']);
    driver.stdin.end();
    const lines: unknown[] = [];
    const done = finished(driver, lines);
    await new Promise<void>(resolve =>
      createInterface({ input: driver.stdout }).on('line', line => {
        if (JSON.parse(line).event === 'sending') resolve();
      })
    );
    const pid = Number(readFileSync(join(stateDir, 'steady.pid'), 'utf8'));
    expect(existsSync(join(stateDir, 'steady.exited'))).toBe(false);
    driver.kill('SIGTERM');
    const result = await done;
    const sent = {
      count: 2,
      first: '2026-12-16T10:00:00.000Z',
      last: '2026-12-16T10:00:02.000Z',
    };
    expect(result).toEqual({
      code: 0,
      lines: [
        { op: 'steady', event: 'started', deviceId: DEVICE, pid },
        // Sent when the first Reading is counted; the second may have come with it.
        {
          op: 'steady',
          event: 'sending',
          deviceId: DEVICE,
          count: expect.any(Number),
          first: sent.first,
          last: expect.any(String),
        },
        { op: 'steady', event: 'stopped', deviceId: DEVICE, pid, ...sent },
      ],
      stderr: '',
    });
    // simdevice itself got the signal and is gone, not a wrapper (#935).
    expect(readFileSync(join(stateDir, 'steady.exited'), 'utf8')).toBe('SIGTERM');
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    expect(runs()).toEqual([
      { args: ['--count', '900', '--interval', '2000ms'], env: SIMDEVICE_ENV },
    ]);
  });

  it('steady: a second SIGTERM while simdevice winds down does not cut the stop short', async () => {
    writeFileSync(join(stateDir, 'slow-stop'), '');
    const driver = start(['steady', ...deviceArgs(), '--interval-ms', '2000', '--count', '900']);
    driver.stdin.end();
    const done = finished(driver);
    await appears('steady.pid');
    driver.kill('SIGTERM');
    // simdevice has its SIGTERM and has not exited yet.
    await appears('steady.stopping');
    driver.kill('SIGTERM');
    const pid = Number(readFileSync(join(stateDir, 'steady.pid'), 'utf8'));
    process.kill(pid, 'SIGUSR2');
    const result = await done;
    expect(result.code).toBe(0);
    expect(result.lines).toContainEqual(
      expect.objectContaining({ op: 'steady', event: 'stopped', pid, count: 2 })
    );
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  });

  it('steady: a reader that closes its end of stdout stops simdevice rather than orphaning it', async () => {
    // EPIPE on the next line the adapter writes must not crash it with
    // simdevice still sending (#935).
    writeFileSync(join(stateDir, 'send-on-hup'), '');
    const driver = start(['steady', ...deviceArgs(), '--interval-ms', '2000', '--count', '900']);
    driver.stdin.end();
    const closed = new Promise<number | null>(resolve => driver.on('close', resolve));
    await new Promise<void>(resolve =>
      createInterface({ input: driver.stdout }).once('line', () => resolve())
    );
    driver.stdout.destroy();
    await appears('steady.pid');
    const pid = Number(readFileSync(join(stateDir, 'steady.pid'), 'utf8'));
    process.kill(pid, 'SIGHUP');
    await closed;
    expect(readFileSync(join(stateDir, 'steady.exited'), 'utf8')).toBe('SIGTERM');
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  });

  it('steady: no Reading by the cap stops simdevice and exits 1, naming it', async () => {
    // The fake never sends, so the cap is the only way out: no race. The
    // SIGTERM may land before the fake has set up its handler; either way
    // simdevice must be gone before the adapter exits.
    writeFileSync(join(stateDir, 'steady-silent'), '');
    const result = await run([
      'steady',
      ...deviceArgs(),
      ...['--interval-ms', '2000', '--count', '900', '--first-reading-cap-ms', '1'],
    ]);
    const started: unknown = result.lines[0];
    const pid = Number(
      typeof started === 'object' && started !== null && 'pid' in started ? started.pid : NaN
    );
    expect(result).toEqual({
      code: 1,
      lines: [
        { op: 'steady', event: 'started', deviceId: DEVICE, pid },
        { op: 'steady', event: 'stopped', deviceId: DEVICE, pid, count: 0 },
      ],
      stderr: `device-driver: steady: simdevice (pid ${pid}) sending as ${DEVICE} sent no Reading within 0.001 s`,
    });
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  });

  it('steady: exits 1, saying so, when simdevice exits on its own', async () => {
    writeFileSync(join(stateDir, 'steady-dies'), '');
    const result = await run([
      'steady',
      ...deviceArgs(),
      '--interval-ms',
      '2000',
      '--count',
      '900',
    ]);
    expect(result.code).toBe(1);
    expect(result.lines).toEqual([
      expect.objectContaining({ op: 'steady', event: 'started' }),
      expect.objectContaining({ op: 'steady', event: 'exited', code: 1, count: 0 }),
    ]);
    expect(result.stderr).toMatch(
      /^device-driver: steady: simdevice \(pid \d+\) exited 1 before it was stopped: simdevice: provision: refused \(code \[redacted\]\)$/
    );
  });
});
