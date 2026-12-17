/**
 * HAR-126 (goal HAR-106): app-deploy-dev.yml's `web-acceptance` job uploads the
 * live browser proof's sign-in diagnostic (HAR-121) on failure, and only after
 * the job's leak check has passed on it.
 *
 * Like the other workflow guards in this lib, this is a repo-tooling invariant;
 * it lives here because api-interfaces runs on every CI push and its
 * test-repeat suite is selected by any change under .github/workflows/.
 *
 * Two halves:
 *   - the wiring: the leak check runs before the upload, is given the
 *     diagnostic glob, and the upload's `path` holds the same glob, gated on
 *     the check having finished;
 *   - the check itself (.github/scripts/web-acceptance-leak-check.cjs), run on
 *     fixture directories: a diagnostic with a finding is deleted and fails the
 *     check, a clean one passes and stays.
 *
 * No test here reads the clock: the TOTP cases pass a fixed `now` to run(),
 * and the CLI cases hold no 6-digit number, so their result cannot depend on
 * which 30 s window the real clock is in.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { readWorkflow } from './workflow-file.testing';

const REPO_ROOT = path.resolve(__dirname, '../../../../');
const SCRIPT = path.join(REPO_ROOT, '.github', 'scripts', 'web-acceptance-leak-check.cjs');

const DIAGNOSTIC_GLOB = 'dist/.playwright/web-e2e-live/test-results/**/sign-in-diagnostic.txt';
const SCREENSHOT_GLOB = 'dist/.playwright/web-e2e-live/test-results/**/*.png';

interface WfStep {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, unknown>;
  with?: Record<string, unknown>;
}
interface Workflow {
  jobs: Record<string, { steps?: WfStep[] }>;
}

const WF = yaml.load(readWorkflow('app-deploy-dev.yml')) as Workflow;
const STEPS = WF.jobs['web-acceptance']?.steps ?? [];

function stepIndex(pred: (s: WfStep) => boolean, what: string): number {
  const matches = STEPS.flatMap((s, i) => (pred(s) ? [i] : []));
  if (matches.length !== 1) {
    throw new Error(`expected exactly one ${what} step in web-acceptance, found ${matches.length}`);
  }
  return matches[0];
}

const LEAK = stepIndex(s => s.id === 'leak-check', 'leak-check');
const UPLOADS = STEPS.flatMap((s, i) =>
  (s.uses ?? '').startsWith('actions/upload-artifact@') ? [i] : []
);
const UPLOAD = stepIndex(
  s => (s.uses ?? '').startsWith('actions/upload-artifact@'),
  'upload-artifact'
);

function pathLines(step: WfStep): string[] {
  return String(step.with?.['path'] ?? '')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
}

describe('app-deploy-dev.yml web-acceptance: leak check, then upload (HAR-126)', () => {
  it('runs the leak check before the upload, and uploads nowhere else', () => {
    expect(LEAK).toBeLessThan(UPLOAD);
    expect(UPLOADS).toEqual([UPLOAD]);
  });

  it("gives the leak check the proof's log and the diagnostic glob", () => {
    const step = STEPS[LEAK];
    expect(step.if).toBe('always()');
    const run = step.run ?? '';
    expect(run).toContain('node .github/scripts/web-acceptance-leak-check.cjs');
    expect(run).toContain('"$RUNNER_TEMP/web-acceptance.log"');
    expect(run).toContain(`'${DIAGNOSTIC_GLOB}'`);
    expect(Object.keys(step.env ?? {}).sort()).toEqual([
      'ACCEPTANCE_USER_PASSWORD',
      'ACCEPTANCE_USER_TOTP_SECRET',
      'VERCEL_AUTOMATION_BYPASS_SECRET',
    ]);
    // #917: the same gated value the proof step is given, so the check looks
    // for exactly the bypass the proof could have leaked.
    const proofStep = STEPS.find(s => (s.run ?? '').includes('npx nx e2e-live web-e2e'));
    expect(step.env?.['VERCEL_AUTOMATION_BYPASS_SECRET']).toBe(
      proofStep?.env?.['VERCEL_AUTOMATION_BYPASS_SECRET']
    );
    // The proof writes its log there; the leak check must read that same file.
    const proof = STEPS.find(s => (s.run ?? '').includes('npx nx e2e-live web-e2e'));
    expect(proof?.run).toContain('tee "$RUNNER_TEMP/web-acceptance.log"');
  });

  it('uploads the screenshots and the diagnostic glob, on failure, only once the check finished', () => {
    const step = STEPS[UPLOAD];
    expect(pathLines(step)).toEqual([SCREENSHOT_GLOB, DIAGNOSTIC_GLOB]);
    expect(step.if).toBe("failure() && steps.leak-check.outputs.checked == 'true'");
    expect(step.with?.['name']).toBe('web-acceptance-diagnostics');
    expect(step.with?.['if-no-files-found']).toBe('ignore');
    expect(step.with?.['retention-days']).toBe(7);
  });

  // The step's own shell, run with `node` stubbed to exit with each code the
  // script can return: `checked` is set for 0 and 1 (every leaking diagnostic
  // deleted), never for 2 (the check could not vouch for what it matched).
  it.each([
    [0, true],
    [1, true],
    [2, false],
  ])('the step passes on node exit %i, and sets checked=%s', (rc, checked) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leak-check-step-'));
    try {
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\nexit ${rc}\n`, { mode: 0o755 });
      const out = path.join(dir, 'github-output');
      fs.writeFileSync(out, '');
      const r = spawnSync('bash', ['-c', STEPS[LEAK].run ?? ''], {
        cwd: dir,
        encoding: 'utf8',
        env: { PATH: `${bin}:/usr/bin:/bin`, RUNNER_TEMP: dir, GITHUB_OUTPUT: out },
      });
      expect(r.status).toBe(rc);
      expect(fs.readFileSync(out, 'utf8')).toBe(checked ? 'checked=true\n' : '');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('no doc or workflow still names the old artifact', () => {
    const files = [
      ...fs.globSync('docs/**/*.md', { cwd: REPO_ROOT }),
      ...fs.globSync('.github/**/*.yml', { cwd: REPO_ROOT }),
      'README.md',
    ];
    const stale = files.filter(f =>
      fs.readFileSync(path.join(REPO_ROOT, f), 'utf8').includes('web-acceptance-screenshots')
    );
    expect(stale).toEqual([]);
  });

  it("ci-cd.md's web-acceptance paragraph puts the leak check before the upload and names the diagnostic", () => {
    const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs/development/ci-cd.md'), 'utf8');
    const para = doc.split('\n').find(l => l.startsWith('**The web acceptance job (HAR-101).**'));
    expect(para).toBeDefined();
    // HAR-126 review: the check is no longer the job's last step, and it scans the diagnostics too.
    expect(para).not.toMatch(/The last step checks/);
    expect(para).toMatch(/sign-in-diagnostic\.txt/);
    expect(para).toMatch(/before the failure upload/);
  });
});

// ---------------------------------------------------------------------------
// The check itself
// ---------------------------------------------------------------------------

const FAKE_PASSWORD = 'Fake-Pa55word!';
// A made-up base32 secret, 10 bytes like Entra's.
const FAKE_TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
const NOW = 1_700_000_000;

// otplib's dependencies ship only ES modules, which this lib's Jest does not
// compile, so otplib (in the TOTP cases and in the script's run()) is only
// ever loaded by a plain `node`, as the workflow runs it.
function inNode<T>(code: string, input: unknown): T {
  // `node -e <code> <arg>`: the code reads its input as process.argv[1].
  const r = spawnSync(process.execPath, ['-e', code, JSON.stringify(input)], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '' },
  });
  if (r.status !== 0) throw new Error(`node -e failed (${r.status}): ${r.stderr}`);
  return JSON.parse(r.stdout) as T;
}

/** The fake secret's TOTP code at each epoch, by the proof's own guardrails. */
function totp(...epochs: number[]): string[] {
  return inNode<string[]>(
    `const { createGuardrails, generateSync } = require('otplib');
     const guardrails = createGuardrails({ MIN_SECRET_BYTES: 1 });
     const { secret, epochs } = JSON.parse(process.argv[1]);
     process.stdout.write(JSON.stringify(
       epochs.map(epoch => generateSync({ secret, epoch, digits: 6, guardrails }))));`,
    { secret: FAKE_TOTP_SECRET, epochs }
  );
}

// The shape of a real diagnostic (apps/web-e2e/live/microsoft-sign-in.ts),
// with no 6-digit number in it.
const CLEAN = [
  'Microsoft sign-in diagnostic (HAR-121): no typed value, cookie or query string.',
  'failure: Microsoft sign-in page changed at step password: none of #i0118 appeared within 30 s',
  'page: https://login.microsoftonline.com/common/login',
  'title: Sign in to your account',
  'selector #i0116 upn: present, visible',
  'selector #i0118 password: absent',
  '#usernameError: [redacted] was not found',
].join('\n');

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let root: string;
const results = 'dist/.playwright/web-e2e-live/test-results';

function diag(test: string, text: string): string {
  const file = path.join(root, results, test, 'sign-in-diagnostic.txt');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function cli(env: Record<string, string>) {
  return spawnSync(
    process.execPath,
    [SCRIPT, path.join(root, 'web-acceptance.log'), DIAGNOSTIC_GLOB],
    {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', ...env },
    }
  );
}

/** The script's run(), on the fixed clock NOW. */
function runAt(opts: { password?: string; totpSecret?: string; bypassSecret?: string }): {
  code: number;
  out: string;
} {
  return inNode(
    `const o = JSON.parse(process.argv[1]);
     const lines = [];
     const code = require(o.script).run({ ...o, log: line => lines.push(line) });
     process.stdout.write(JSON.stringify({ code, out: lines.join('\\n') }));`,
    {
      script: SCRIPT,
      logPath: path.join(root, 'web-acceptance.log'),
      diagnosticGlob: DIAGNOSTIC_GLOB,
      password: opts.password ?? '',
      totpSecret: opts.totpSecret ?? '',
      bypassSecret: opts.bypassSecret ?? '',
      now: NOW,
      cwd: root,
    }
  );
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'leak-check-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('web-acceptance-leak-check.cjs on a fixture directory (HAR-126)', () => {
  const env = {
    ACCEPTANCE_USER_PASSWORD: FAKE_PASSWORD,
    ACCEPTANCE_USER_TOTP_SECRET: FAKE_TOTP_SECRET,
  };

  it('finds a password in a diagnostic, deletes the file and fails, printing no secret', () => {
    fs.writeFileSync(path.join(root, 'web-acceptance.log'), 'PASS 1 open the app\n');
    const file = diag('proof-chromium', `${CLEAN}\n#passwordError: ${FAKE_PASSWORD} is wrong`);

    const r = cli(env);

    expect(r.status).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
    const rel = path.join(results, 'proof-chromium', 'sign-in-diagnostic.txt');
    expect(r.stdout).toContain(`leak check: ${rel}: password: FOUND`);
    expect(r.stdout).toContain(`leak check: ${rel}: FAILED: password on line(s) 8`);
    expect(r.stdout).toContain(`leak check: ${rel}: deleted, so the upload cannot include it`);
    expect(r.stdout).toContain('leak check: proof log: password: none');
    expect(r.stdout + r.stderr).not.toContain(FAKE_PASSWORD);
    expect(r.stdout + r.stderr).not.toContain(FAKE_TOTP_SECRET);
  });

  it('passes a clean diagnostic and leaves it for the upload', () => {
    fs.writeFileSync(path.join(root, 'web-acceptance.log'), 'PASS 1 open the app\n');
    const file = diag('proof-chromium', CLEAN);

    const r = cli(env);

    expect(r.status).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(CLEAN);
    const rel = path.join(results, 'proof-chromium', 'sign-in-diagnostic.txt');
    // The window count is left out: it is the number of distinct codes, which
    // depends on the real clock this CLI run reads.
    for (const what of [
      'connection-string key field',
      'claim code',
      'PEM private key block',
      'JSON claimCode value',
      'password',
      'TOTP secret',
      'TOTP code',
    ]) {
      for (const label of [rel, 'proof log']) {
        expect(r.stdout).toMatch(
          new RegExp(
            `^leak check: ${reEscape(label)}: ${reEscape(what)}( \\(\\d+ windows\\))?: none$`,
            'm'
          )
        );
      }
    }
    expect(r.stdout).toContain(`leak check: ${rel}: passed (7 lines)`);
    expect(r.stdout).not.toContain('FOUND');
  });

  it('deletes only the diagnostic with a finding; a clean one next to it stays', () => {
    const bad = diag('a-chromium', `${CLEAN}\nHostName=h;DeviceId=d;SharedAccess${'K'}ey=abc`);
    const good = diag('b-chromium', CLEAN);

    const r = cli(env);

    expect(r.status).toBe(1);
    expect(fs.existsSync(bad)).toBe(false);
    expect(fs.existsSync(good)).toBe(true);
    expect(r.stdout).toContain('leak check: sign-in diagnostics: 2 matching');
    expect(r.stdout).toContain('connection-string key field: FOUND');
  });

  // HAR-138: a DPS-mode device's claim code (HAR-134), which nobody knows in
  // advance, is found by its shape; a UUID's dashed middle is not one.
  it('finds a claim code in the log and in a diagnostic, deleting that diagnostic', () => {
    const claimCode = ['7K3M', '9QXR', '2HTV'].join('-');
    const log = path.join(root, 'web-acceptance.log');
    fs.writeFileSync(log, `PASS 1\nclaimCode ${claimCode}\n`);
    const bad = diag('a-chromium', `${CLEAN}\n{"claimCode":"${claimCode}"}`);
    const good = diag('b-chromium', `${CLEAN}\ncook 6f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b`);

    const r = cli(env);

    expect(r.status).toBe(1);
    expect(r.stdout).toContain('leak check: proof log: FAILED: claim code on line(s) 2');
    expect(fs.existsSync(bad)).toBe(false);
    expect(fs.existsSync(good)).toBe(true);
    expect(r.stdout).toContain(
      `leak check: ${path.join(results, 'a-chromium', 'sign-in-diagnostic.txt')}: claim code: FOUND`
    );
    expect(r.stdout).toContain(
      `leak check: ${path.join(results, 'b-chromium', 'sign-in-diagnostic.txt')}: claim code: none`
    );
    expect(r.stdout + r.stderr).not.toContain(claimCode);
  });

  // HAR-141: the proof reads the code from the device's state dir and types it
  // into the claim form, so a leak would be the bare typed value: on a line of
  // its own, in a Playwright call log, or as an input's value. No line names
  // it as a claim code, and the check cannot know the value in advance, so
  // the shape alone has to find it.
  it('finds a bare typed claim code, as the claim form would hold it', () => {
    const typed = ['Q4ZN', '8WBD', '1KPC'].join('-');
    const log = path.join(root, 'web-acceptance.log');
    fs.writeFileSync(
      log,
      [
        'PASS 3. clean slate (0.4s)',
        typed,
        `    - fill("${typed}")`,
        `<input name="claim${'C'}ode" value="${typed}">`,
        'PASS 4. claim the web device with its code (2.1s)',
      ].join('\n')
    );
    const bad = diag('a-chromium', `${CLEAN}\n${typed}`);

    const r = cli(env);

    expect(r.status).toBe(1);
    expect(r.stdout).toContain('leak check: proof log: FAILED: claim code on line(s) 2, 3, 4');
    expect(fs.existsSync(bad)).toBe(false);
    expect(r.stdout + r.stderr).not.toContain(typed);
  });

  // HAR-139: each simulated device holds its own private key, and its claim
  // code may be printed in a shape the claim-code scan does not know.
  it('finds a PEM private key block of any kind, in the log and in a diagnostic', () => {
    const begin = (kind: string) => `-----BEGIN ${kind}PRIVATE ${'K'}EY-----`;
    const log = path.join(root, 'web-acceptance.log');
    fs.writeFileSync(log, `PASS 1\n${begin('')}\nMIGHAgEAMBMG\n${begin('EC ')}\n`);
    const bad = diag('a-chromium', `${CLEAN}\n${begin('ENCRYPTED ')}`);
    const good = diag('b-chromium', `${CLEAN}\n-----BEGIN CERTIFICATE-----`);

    const r = cli(env);

    expect(r.status).toBe(1);
    expect(r.stdout).toContain(
      'leak check: proof log: FAILED: PEM private key block on line(s) 2, 4'
    );
    expect(fs.existsSync(bad)).toBe(false);
    expect(fs.existsSync(good)).toBe(true);
    expect(r.stdout).toContain(
      `leak check: ${path.join(results, 'a-chromium', 'sign-in-diagnostic.txt')}: PEM private key block: FOUND`
    );
    expect(r.stdout).toContain(
      `leak check: ${path.join(results, 'b-chromium', 'sign-in-diagnostic.txt')}: PEM private key block: none`
    );
    expect(r.stdout + r.stderr).not.toContain('MIGHAgEAMBMG');
  });

  it('finds a JSON claimCode string value of any shape, but not a null one', () => {
    const member = `"claim${'C'}ode"`;
    const log = path.join(root, 'web-acceptance.log');
    fs.writeFileSync(
      log,
      `PASS 1\n{${member}:"abc123"}\n{${member}: null}\n{"event":"claim", ${member} : "x"}\n`
    );

    const r = cli(env);

    expect(r.status).toBe(1);
    expect(r.stdout).toContain(
      'leak check: proof log: FAILED: JSON claimCode value on line(s) 2, 4'
    );
    expect(r.stdout + r.stderr).not.toContain('abc123');
  });

  it('fails on a leak in the log, and leaves a clean diagnostic (the log is not uploaded)', () => {
    const log = path.join(root, 'web-acceptance.log');
    fs.writeFileSync(log, `PASS 1\nsecret ${FAKE_TOTP_SECRET.toLowerCase()}\n`);
    const good = diag('proof-chromium', CLEAN);

    const r = cli(env);

    expect(r.status).toBe(1);
    expect(r.stdout).toContain('leak check: proof log: FAILED: TOTP secret on line(s) 2');
    expect(fs.existsSync(log)).toBe(true);
    expect(fs.existsSync(good)).toBe(true);
  });

  it('checks the diagnostics when the proof wrote no log', () => {
    const file = diag('proof-chromium', `${CLEAN}\n${FAKE_PASSWORD}`);

    const r = cli(env);

    expect(r.status).toBe(1);
    expect(r.stdout).toContain('leak check: proof log: the proof did not run');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('passes with nothing to check: no log and no diagnostic', () => {
    const r = cli(env);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('leak check: sign-in diagnostics: 0 matching');
  });

  it('exits 2 on a usage error', () => {
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: 'utf8' });
    expect(r.status).toBe(2);
  });
});

describe('web-acceptance-leak-check.cjs TOTP windows, on a fixed clock', () => {
  it('finds a code from 45 min before the check (the job timeout, #917), and the secret normalized from how it is stored', () => {
    const codeFile = diag('code-chromium', `${CLEAN}\nthe code was ${totp(NOW - 45 * 60)[0]}.`);
    const secretFile = diag('secret-chromium', `${CLEAN}\nkey ${FAKE_TOTP_SECRET}`);

    // Stored as an authenticator app shows it: lower case, in groups.
    const { code, out } = runAt({ password: FAKE_PASSWORD, totpSecret: 'jbsw y3dp ehpk 3pxp' });

    expect(code).toBe(1);
    expect(fs.existsSync(codeFile)).toBe(false);
    expect(fs.existsSync(secretFile)).toBe(false);
    expect(out).toMatch(/code-chromium\/sign-in-diagnostic\.txt: TOTP code \(\d+ windows\): FOUND/);
    expect(out).toMatch(/secret-chromium\/sign-in-diagnostic\.txt: TOTP secret: FOUND/);
  });

  it('ignores a code from outside the windows, and a code inside a longer number', () => {
    // A code from 3 h before NOW, which equals none of the window's codes.
    const epochs: number[] = [];
    for (let t = NOW - 50 * 60; t <= NOW + 60; t += 30) epochs.push(t);
    const [old, inWindow, ...window] = totp(NOW - 3 * 60 * 60, NOW, ...epochs);
    expect(window).toContain(inWindow);
    expect(window).not.toContain(old);
    const file = diag('proof-chromium', `${CLEAN}\nold ${old}\nid 9${inWindow}9`);

    const { code, out } = runAt({ password: FAKE_PASSWORD, totpSecret: FAKE_TOTP_SECRET });

    expect(code).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
    expect(out).not.toContain('FOUND');
  });

  // #917: the proof sends Vercel's Deployment Protection bypass to the staging host.
  it('finds the Vercel bypass secret, and says when it has none to look for', () => {
    const file = diag('bypass-chromium', `${CLEAN}\nx-vercel-protection-bypass: fake-bypass-0123`);

    const found = runAt({ password: FAKE_PASSWORD, bypassSecret: ' fake-bypass-0123 ' });

    expect(found.code).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
    expect(found.out).toMatch(
      /bypass-chromium\/sign-in-diagnostic\.txt: Vercel bypass secret: FOUND/
    );
    expect(found.out).not.toContain('fake-bypass-0123');

    diag('clean-chromium', CLEAN);
    const none = runAt({ password: FAKE_PASSWORD });
    expect(none.code).toBe(0);
    expect(none.out).toContain('leak check: Vercel bypass secret: not set, nothing to look for');
  });

  it('cannot finish on a TOTP secret it cannot decode: exits 2 and deletes every diagnostic', () => {
    const a = diag('a-chromium', CLEAN);
    const b = diag('b-chromium', CLEAN);

    const { code, out } = runAt({ password: FAKE_PASSWORD, totpSecret: '1!!!' });

    expect(code).toBe(2);
    expect(fs.existsSync(a)).toBe(false);
    expect(fs.existsSync(b)).toBe(false);
    expect(out).toContain('leak check: could not finish (Error)');
    expect(out).not.toContain('1!!!');
  });
});

/**
 * HAR-169: the `ios-acceptance` job (the live iOS proof) checks the runner's
 * raw log before anything is uploaded or printed, and uploads only the proof's
 * own screenshots, on success too.
 *
 * HAR-170: it is no longer part of Deploy Dev App. It is its own workflow,
 * ios-live-proof.yml, run daily and on demand from main, so a failure of it
 * never blocks a deploy. It still never runs alongside the web proof (both
 * sign in as the acceptance user with TOTP): the two jobs share a job-level
 * concurrency group, and each workflow admits one run at a time, so the group
 * never holds two pending jobs and neither proof cancels the other.
 */
interface ConcurrencyJob {
  needs?: string | string[];
  if?: string;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  steps?: WfStep[];
}
const IOS_WF = yaml.load(readWorkflow('ios-live-proof.yml')) as {
  on: Record<string, unknown>;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  jobs: Record<string, ConcurrencyJob>;
};
const DEPLOY_WF = WF as unknown as {
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  jobs: Record<string, ConcurrencyJob>;
};

describe('ios-live-proof.yml: off the deploy gate, never alongside the web proof (HAR-170)', () => {
  it('Deploy Dev App has no iOS proof job any more', () => {
    expect(Object.keys(DEPLOY_WF.jobs).sort()).toEqual(['acceptance', 'deploy', 'web-acceptance']);
  });

  // #900: and on a push to main that changes the proof itself
  // (ios-live-proof-triggers.spec.ts holds its paths).
  it('runs on a daily schedule, on demand and on a push of the proof, nothing else', () => {
    expect(Object.keys(IOS_WF.on).sort()).toEqual(['push', 'schedule', 'workflow_dispatch']);
    expect(IOS_WF.on['push']).toMatchObject({ branches: ['main'] });
    const schedule = IOS_WF.on['schedule'] as { cron: string }[];
    expect(schedule).toHaveLength(1);
    // minute hour * * *: once a day.
    expect(schedule[0].cron).toMatch(/^\d{1,2} \d{1,2} \* \* \*$/);
  });

  it('refuses any ref but main before it reads state or touches a secret', () => {
    const resolve = IOS_WF.jobs['resolve'];
    const first = resolve?.steps?.[0];
    expect(first?.run).toContain('if [ "$REF" != "refs/heads/main" ]; then');
    expect(first?.env?.['REF']).toBe('${{ github.ref }}');
    expect(IOS_WF.jobs['ios-acceptance']?.needs).toBe('resolve');
  });

  it('shares one job-level group with the web proof, and never cancels either', () => {
    const ios = IOS_WF.jobs['ios-acceptance']?.concurrency;
    const web = DEPLOY_WF.jobs['web-acceptance']?.concurrency;
    expect(ios).toEqual({ group: 'acceptance-user-totp', 'cancel-in-progress': false });
    expect(web).toEqual(ios);
    // Each workflow admits one run at a time, so the shared group holds at most
    // one web and one iOS job: one runs, the other waits, none is replaced.
    expect(IOS_WF.concurrency).toEqual({ group: 'ios-live-proof', 'cancel-in-progress': false });
    expect(DEPLOY_WF.concurrency?.['cancel-in-progress']).toBe(false);
    expect(DEPLOY_WF.concurrency?.group).toBe('app-deploy-dev-development');
    expect(IOS_WF.concurrency?.group).not.toBe(DEPLOY_WF.concurrency?.group);
    // No other job in either workflow joins the group.
    const members = [
      ...Object.entries(DEPLOY_WF.jobs).map(([k, j]) => [`deploy:${k}`, j] as const),
      ...Object.entries(IOS_WF.jobs).map(([k, j]) => [`ios:${k}`, j] as const),
    ]
      .filter(([, j]) => j.concurrency?.group === 'acceptance-user-totp')
      .map(([k]) => k)
      .sort();
    expect(members).toEqual(['deploy:web-acceptance', 'ios:ios-acceptance']);
  });
});

describe('ios-live-proof.yml ios-acceptance: leak check, then upload (HAR-169)', () => {
  const job = IOS_WF.jobs['ios-acceptance'];
  const steps = job?.steps ?? [];
  const index = (pred: (s: WfStep) => boolean, what: string) => {
    const found = steps.flatMap((s, i) => (pred(s) ? [i] : []));
    if (found.length !== 1) {
      throw new Error(`expected exactly one ${what} step in ios-acceptance, found ${found.length}`);
    }
    return found[0];
  };
  const RUN = index(s => (s.run ?? '').includes('apps/ios/scripts/run-live-proof.sh'), 'runner');
  const EXPORT = index(s => (s.run ?? '').includes('xcresulttool export attachments'), 'export');
  const LEAK_IOS = index(s => s.id === 'leak-check', 'leak-check');
  const PRINT = index(s => (s.run ?? '').includes('cat "$LOG"'), 'print-log');
  const UPLOAD_IOS = index(s => (s.uses ?? '').startsWith('actions/upload-artifact@'), 'upload');

  it('keeps the raw log out of the job log: the runner writes to a file, not tee', () => {
    const run = steps[RUN].run ?? '';
    expect(run).toContain('> "$LOG" 2>&1');
    expect(run).not.toContain('tee');
    expect(run).toContain('LOG="$RUNNER_TEMP/ios-acceptance.log"');
  });

  it('checks that log, then prints it only if clean, and uploads only after the check', () => {
    const leak = steps[LEAK_IOS];
    expect(leak.if).toBe('always()');
    expect(leak.run).toContain(
      'node .github/scripts/web-acceptance-leak-check.cjs "$RUNNER_TEMP/ios-acceptance.log"'
    );
    expect(Object.keys(leak.env ?? {}).sort()).toEqual([
      'ACCEPTANCE_USER_PASSWORD',
      'ACCEPTANCE_USER_TOTP_SECRET',
    ]);
    expect(EXPORT).toBeLessThan(LEAK_IOS);
    expect(LEAK_IOS).toBeLessThan(PRINT);
    expect(LEAK_IOS).toBeLessThan(UPLOAD_IOS);
    expect(steps[PRINT].if).toBe("always() && steps.leak-check.outcome == 'success'");
  });

  it('uploads the named screenshots only, on success too, for 30 days', () => {
    const upload = steps[UPLOAD_IOS];
    expect(upload.if).toBe("always() && steps.leak-check.outputs.checked == 'true'");
    expect(upload.with?.['name']).toBe('ios-acceptance-screenshots');
    expect(pathLines(upload)).toEqual(['${{ runner.temp }}/ios-acceptance-screenshots/*.png']);
    expect(upload.with?.['retention-days']).toBe(30);
    // The export copies the proof's own screenshots out by name; the result
    // bundle, which holds XCTest's text dumps of the screen, is never uploaded.
    const exported = steps[EXPORT].run ?? '';
    for (const name of ['1-devices-tab', '2-cook-pushed-reading', '3-cook-ended', 'failure']) {
      expect(exported).toContain(`"${name}"`);
    }
    expect(steps.filter(s => (s.uses ?? '').startsWith('actions/upload-artifact@'))).toHaveLength(
      1
    );
  });

  it('passes the secrets to the runner by environment only', () => {
    const run = steps[RUN];
    expect(run.env?.['ACCEPTANCE_USER_PASSWORD']).toBe('${{ secrets.ACCEPTANCE_USER_PASSWORD }}');
    expect(run.env?.['ACCEPTANCE_USER_TOTP_SECRET']).toBe(
      '${{ secrets.ACCEPTANCE_USER_TOTP_SECRET }}'
    );
    expect(run.run).not.toContain('secrets.');
  });
});

describe('web-acceptance-leak-check.cjs with a log only (HAR-169)', () => {
  const env = {
    ACCEPTANCE_USER_PASSWORD: FAKE_PASSWORD,
    ACCEPTANCE_USER_TOTP_SECRET: FAKE_TOTP_SECRET,
  };
  const logOnly = () =>
    spawnSync(process.execPath, [SCRIPT, path.join(root, 'ios-acceptance.log')], {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', ...env },
    });

  it('passes a clean log and says there is nothing else to check', () => {
    fs.writeFileSync(
      path.join(root, 'ios-acceptance.log'),
      'PASS 1. sign in\nMETRIC ios-push-ms 4200\n'
    );
    const r = logOnly();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('leak check: proof log: passed (3 lines)');
    expect(r.stdout).toContain('leak check: no diagnostic glob given');
  });

  it('finds a password and a claim code in the log, printing neither', () => {
    fs.writeFileSync(
      path.join(root, 'ios-acceptance.log'),
      `PASS 0. inputs\nvalue: ${FAKE_PASSWORD}\nTextField, value: ABCD-EFGH-JKMN\n`
    );
    const r = logOnly();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(
      'leak check: proof log: FAILED: claim code on line(s) 3; password on line(s) 2'
    );
    expect(r.stdout + r.stderr).not.toContain(FAKE_PASSWORD);
    expect(r.stdout + r.stderr).not.toContain('ABCD-EFGH-JKMN');
  });
});

/**
 * #656: the app's request log reaches the run only after the leak check. The
 * app writes it under MEATGEEK_LIVE_LOG=1 to RequestLog.fileName in its
 * Caches directory; the runner prints it when the test fails, before it
 * deletes the simulator, as `app-request: ` lines, which the job's live grep
 * (before the leak check) does not print.
 */
describe('ios-live-proof: the app request log (#656)', () => {
  const read = (p: string) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf8');
  const runner = read('apps/ios/scripts/run-live-proof.sh');
  const app = read('apps/ios/MeatGeek/MeatGeekApp.swift');
  const kit = read('apps/ios/MeatGeekKit/Sources/MeatGeekKit/RequestLog.swift');
  const fileName = /static let fileName = "([^"]+)"/.exec(kit)?.[1];

  it('the app makes the log under MEATGEEK_LIVE_LOG and hands it to the API client', () => {
    expect(app).toContain('let requests = log == nil ? nil : RequestLog(');
    expect(app).toContain('requestLog: requests');
    expect(app).toContain('.appendingPathComponent(RequestLog.fileName)');
    expect(app).toContain('WaitingRequestsView(log: requests)');
  });

  it("the proof's FAIL line reads the overlay the app shows, by the same id", () => {
    const root = read('apps/ios/MeatGeek/RootView.swift');
    const proof = read('apps/ios/MeatGeekLiveUITests/LiveProofUITests.swift');
    const id = /static let waitingRequests = "([^"]+)"/;
    expect(root).toContain('.accessibilityIdentifier(AccessibilityID.waitingRequests)');
    expect(id.exec(root)?.[1]).toBe('live.waitingRequests');
    expect(id.exec(proof)?.[1]).toBe(id.exec(root)?.[1]);
    expect(proof).toContain(
      'steps.waitingRequests = { Live.label(app.staticTexts[ID.waitingRequests]) }'
    );
  });

  it('the runner prints that file from the app container on a failure, before the simulator is deleted', () => {
    expect(fileName).toBe('meatgeek-requests.log');
    expect(runner).toContain('xcrun simctl get_app_container "$udid" com.meatgeek.ios data');
    expect(runner).toContain(`"$container/Library/Caches/${fileName}"`);
    // #954: each line masked by the Device driver's redact, then prefixed.
    expect(runner).toContain('"${driver_cmd[@]}" redact <"$requests"');
    expect(runner).toContain('print("app-request: " + json.loads(line)["text"])');
    const print = runner.indexOf('if [ "$test_rc" -ne 0 ]; then');
    // After the test run itself (its result bundle line), which must be there.
    const testRun = runner.indexOf('-resultBundlePath "$RESULT_BUNDLE" 2>&1 | tee "$out"');
    expect(testRun).toBeGreaterThan(-1);
    expect(print).toBeGreaterThan(testRun);
    expect(print).toBeLessThan(runner.indexOf('exit "$test_rc"'));
  });

  it('the job prints app-request lines only with the full log, after the leak check', () => {
    const steps = IOS_WF.jobs['ios-acceptance']?.steps ?? [];
    const live =
      steps.find(s => (s.run ?? '').includes('apps/ios/scripts/run-live-proof.sh'))?.run ?? '';
    const grep = /grep -E '([^']+)' "\$LOG"/.exec(live)?.[1];
    expect(grep).toBeDefined();
    expect(new RegExp(grep ?? '').test('app-request: +0.0 s GET /cooks/c1 sent')).toBe(false);
    expect(new RegExp(grep ?? '').test('FAIL 4. start a cook (40.5 s): x')).toBe(true);
  });
});
