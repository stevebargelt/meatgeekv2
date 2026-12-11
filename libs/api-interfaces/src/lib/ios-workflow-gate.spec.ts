/**
 * #869: a pull request that breaks the iOS build cannot merge.
 *
 * A repo-tooling invariant that lives here for the same reason as
 * ci-check-job.spec.ts: api-interfaces runs in CI's lint-and-test matrix.
 *
 * ios.yml starts on every pull request, so its last job, `ios`, always reports
 * and main's branch rule can require it. `changes` decides on Linux whether an
 * iOS path changed; the macOS jobs skip when none did, and `ios` passes then,
 * and otherwise only when every iOS job passed. These tests read the workflow
 * and run the two decision scripts with bash.
 *
 * Reads .github/staged-workflows/ios.yml while one exists (the next version of
 * ios.yml, before agent-install-workflows.yml moves it), else the installed one.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';

const REPO_ROOT = path.resolve(__dirname, '../../../../');
const STAGED = '.github/staged-workflows/ios.yml';
const INSTALLED = '.github/workflows/ios.yml';

interface Step {
  id?: string;
  name?: string;
  if?: string;
  run?: string;
  uses?: string;
  shell?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  if?: string;
  needs?: string | string[];
  'runs-on'?: string;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  defaults?: unknown;
  steps?: Step[];
}
interface Workflow {
  on: {
    push?: { branches?: string[]; paths?: string[] };
    pull_request?: { branches?: string[]; paths?: string[]; 'paths-ignore'?: string[] };
  };
  defaults?: unknown;
  jobs: Record<string, Job>;
}

const file = [STAGED, INSTALLED].find(p => fs.existsSync(path.join(REPO_ROOT, p))) ?? INSTALLED;
const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
const isWorkflow = (v: unknown): v is Workflow =>
  typeof v === 'object' && v !== null && 'on' in v && 'jobs' in v;
const loaded: unknown = yaml.load(text);
if (!isWorkflow(loaded)) throw new Error(`${file} has no on: or jobs:`);
const wf = loaded;
const needs = (j: Job | undefined): string[] =>
  j?.needs === undefined ? [] : typeof j.needs === 'string' ? [j.needs] : j.needs;
const compact = (s: string | undefined) => (s ?? '').replace(/\s+/g, '');
const gate = wf.jobs['ios'];
const changes = wf.jobs['changes'];
const diffStep = changes?.steps?.find(s => s.id === 'diff');

// #912: the way GitHub runs a `run:` step with no `shell:` on Linux and macOS,
// `bash -e {0}` (the step's log shows `shell: /bin/bash -e {0}`). Plain
// `bash -c` hid a step that `-e` ended early.
const GITHUB_BASH = ['-e', '-c'];
function bash(script: string, env: Record<string, string>, cwd: string) {
  return spawnSync('bash', [...GITHUB_BASH, script], {
    cwd,
    env: { PATH: process.env['PATH'] ?? '', ...env },
    encoding: 'utf8',
  });
}

describe('#869: ios.yml always reports a required `ios` check', () => {
  it('starts on every pull request to main, and only on iOS paths for a push', () => {
    expect(wf.on.pull_request).toEqual({ branches: ['main'] });
    expect(wf.on.push?.paths).toEqual([
      'apps/ios/**',
      'libs/api-specs/spec/**',
      '.github/workflows/ios.yml',
    ]);
  });

  // `live-proof` (#907) is gated on the live proof's paths instead:
  // ios-live-proof-check.spec.ts.
  it('gates every job but `changes`, `live-proof` and `ios` on an iOS path having changed', () => {
    const others = Object.keys(wf.jobs).filter(
      n => n !== 'changes' && n !== 'ios' && n !== 'live-proof'
    );
    expect(others.length).toBeGreaterThan(0);
    for (const name of others) {
      expect({ name, needs: needs(wf.jobs[name]), if: compact(wf.jobs[name]?.if) }).toEqual({
        name,
        needs: ['changes'],
        if: "needs.changes.outputs.ios=='true'",
      });
    }
  });

  it('decides on Linux, from the step whose output the jobs read', () => {
    expect(changes?.['runs-on']).toBe('ubuntu-latest');
    expect(compact(changes?.outputs?.['ios'])).toBe('${{steps.diff.outputs.ios}}');
  });

  it('`ios` is the last job, needs every other job, always runs on Linux and holds no token', () => {
    const names = Object.keys(wf.jobs);
    expect(names[names.length - 1]).toBe('ios');
    expect([...needs(gate)].sort()).toEqual(names.filter(n => n !== 'ios').sort());
    expect(compact(gate?.if)).toBe('always()');
    expect(gate?.['runs-on']).toBe('ubuntu-latest');
    expect(gate?.permissions).toEqual({});
  });

  it('carries the comment that says `ios` is a required context', () => {
    expect(text).toContain(
      "# `ios` is the context main's branch rule requires next to `check` (#869). Do not rename it; a new job goes in its `needs`."
    );
  });

  describe('the `ios` gate step', () => {
    const step = gate?.steps?.[0];
    const run = (n: Record<string, { result: string; outputs?: Record<string, string> }>) =>
      bash(step?.run ?? 'exit 99', { NEEDS: JSON.stringify(n) }, REPO_ROOT);
    const noIos = { result: 'success', outputs: { ios: 'false' } };
    const yesIos = { result: 'success', outputs: { ios: 'true' } };

    it('is the job’s only step, and reads the needed jobs from NEEDS', () => {
      expect(gate?.steps).toHaveLength(1);
      expect(compact(step?.env?.['NEEDS'])).toBe('${{toJSON(needs)}}');
    });

    it('passes when no iOS path changed and the iOS jobs skipped', () => {
      const r = run({
        changes: noIos,
        'ios-scripts': { result: 'skipped' },
        'build-and-test': { result: 'skipped' },
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('No iOS path changed');
    });

    it('passes when an iOS path changed and every iOS job succeeded', () => {
      const r = run({
        changes: yesIos,
        'ios-scripts': { result: 'success' },
        'build-and-test': { result: 'success' },
      });
      expect(r.status).toBe(0);
    });

    it.each(['failure', 'cancelled', 'skipped'])(
      'fails when an iOS path changed and the build was %s',
      result => {
        const r = run({
          changes: yesIos,
          'ios-scripts': { result: 'success' },
          'build-and-test': { result },
        });
        expect(r.status).toBe(1);
        expect(r.stdout).toContain(`build-and-test (${result})`);
      }
    );

    it.each(['failure', 'cancelled'])('fails when `changes` itself was %s', result => {
      const r = run({
        changes: { result },
        'ios-scripts': { result: 'skipped' },
        'build-and-test': { result: 'skipped' },
      });
      expect(r.status).toBe(1);
    });
  });

  describe('the `changes` step', () => {
    let repo: string;
    let out: string;

    // A pull request's checkout is GitHub's merge commit of the pull request
    // into the base tip: the same shape here, with the base moved on after the
    // branch started, so a file only the base changed must not count.
    function mergeCommitTouching(prFile: string, baseFile: string) {
      const git = (...args: string[]) => {
        const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
      };
      const write = (f: string) => {
        fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
        fs.writeFileSync(path.join(repo, f), f);
      };
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 't@example.invalid');
      git('config', 'user.name', 't');
      write('README.md');
      git('add', '-A');
      git('commit', '-q', '-m', 'base');
      git('checkout', '-q', '-b', 'pr');
      write(prFile);
      git('add', '-A');
      git('commit', '-q', '-m', 'pr');
      git('checkout', '-q', 'main');
      write(baseFile);
      git('add', '-A');
      git('commit', '-q', '-m', 'base moves on');
      git('merge', '-q', '--no-ff', '-m', 'merge pr into main', 'pr');
    }

    function decide(event: string) {
      const r = bash(
        diffStep?.run ?? 'exit 99',
        { ...(diffStep?.env ?? {}), EVENT: event, GITHUB_OUTPUT: out },
        repo
      );
      if (r.status !== 0) throw new Error(r.stderr);
      // Only the ios= line: live_proof= is ios-live-proof-check.spec.ts's.
      return fs
        .readFileSync(out, 'utf8')
        .split('\n')
        .filter(l => l.startsWith('ios='))
        .join('\n');
    }

    beforeEach(() => {
      repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-changes-'));
      out = path.join(repo, '..', `${path.basename(repo)}.out`);
      fs.writeFileSync(out, '');
    });
    afterEach(() => {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(out, { force: true });
    });

    it.each([
      'apps/ios/MeatGeek/App.swift',
      'apps/ios/MeatGeekKit/Package.swift',
      'libs/api-specs/spec/openapi.yaml',
      '.github/workflows/ios.yml',
    ])('says ios=true when the pull request changes %s', f => {
      mergeCommitTouching(f, 'apps/web/src/x.ts');
      expect(decide('pull_request')).toBe('ios=true');
    });

    it.each([
      'apps/web/src/main.tsx',
      'libs/api-specs/src/index.ts',
      '.github/workflows/ios.yml.bak',
      '.github/staged-workflows/ios.yml',
      'docs/apps/ios/notes.md',
    ])('says ios=false when the pull request changes only %s', f => {
      mergeCommitTouching(f, 'apps/ios/MeatGeek/OnlyOnMain.swift');
      expect(decide('pull_request')).toBe('ios=false');
    });

    it('says ios=true on a push, which the push paths already filtered', () => {
      expect(decide('push')).toBe('ios=true');
    });
  });
});

/**
 * #896: the stub UI tests (MeatGeekUITests) were skipped on a pull request
 * that changed them, because the decision read the pull request files API,
 * which can answer stale or fail, and every failure meant "no UI tests". The
 * decision reads the merge commit's own diff and fails closed.
 */
describe('#896: "Decide whether the UI tests run" fails closed', () => {
  const buildAndTest = wf.jobs['build-and-test'];
  const steps = buildAndTest?.steps ?? [];
  const decideStep = steps.find(s => s.name === 'Decide whether the UI tests run');
  const checkout = steps.find(s => s.name === 'Checkout code');

  it('never asks the API for the pull request’s files, and holds no pull request token', () => {
    expect(decideStep?.run).toBeDefined();
    expect(decideStep?.run).not.toMatch(/pulls\//);
    expect(decideStep?.run).not.toMatch(/\bgh\b/);
    expect(decideStep?.env?.['GH_TOKEN']).toBeUndefined();
    expect(buildAndTest?.permissions).toEqual({ contents: 'read' });
  });

  it('runs with GitHub’s default bash -e shell, the one these tests use (#912)', () => {
    expect(wf.defaults).toBeUndefined();
    for (const [name, job] of Object.entries(wf.jobs)) {
      expect({ job: name, defaults: job.defaults }).toEqual({ job: name, defaults: undefined });
      for (const step of job.steps ?? []) {
        expect({ job: name, step: step.name, shell: step.shell }).toEqual({
          job: name,
          step: step.name,
          shell: undefined,
        });
      }
    }
  });

  it('checks out both parents of the merge commit', () => {
    expect(checkout?.with?.['fetch-depth']).toBe(2);
  });

  let repo: string;
  let envFile: string;
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  const write = (f: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), f);
  };
  function init() {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 't');
    write('README.md');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
  }
  // GitHub's merge ref: the pull request merged into a base that moved on, so
  // the file only the base changed must not count.
  function mergeCommitTouching(prFiles: string[], baseFile: string) {
    init();
    git('checkout', '-q', '-b', 'pr');
    prFiles.forEach(write);
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'pr');
    git('checkout', '-q', 'main');
    write(baseFile);
    git('add', '-A');
    git('commit', '-q', '-m', 'base moves on');
    git('merge', '-q', '--no-ff', '-m', 'merge pr into main', 'pr');
  }
  function decide(event = 'pull_request', extraEnv: Record<string, string> = {}) {
    const r = bash(
      decideStep?.run ?? 'exit 99',
      {
        ...(decideStep?.env ?? {}),
        ...extraEnv,
        EVENT: event,
        GITHUB_ENV: envFile,
        GIT_CEILING_DIRECTORIES: path.dirname(repo),
      },
      repo
    );
    if (r.status !== 0) throw new Error(`exit ${String(r.status)}: ${r.stderr}`);
    return { env: fs.readFileSync(envFile, 'utf8').trim(), out: r.stdout };
  }

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-ui-tests-'));
    envFile = path.join(repo, '..', `${path.basename(repo)}.env`);
    fs.writeFileSync(envFile, '');
  });
  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(envFile, { force: true });
  });

  it.each([
    'apps/ios/MeatGeekUITests/MeatGeekUITests.swift',
    'apps/ios/MeatGeek/MeatGeekApp.swift',
  ])('runs them, naming the path, when the pull request changes %s', f => {
    mergeCommitTouching([f, 'apps/ios/MeatGeekKit/Sources/X.swift'], 'apps/web/src/x.ts');
    const { env, out } = decide();
    expect(env).toBe('RUN_UI_TESTS=true');
    expect(out).toContain(f);
    expect(out).not.toContain('apps/ios/MeatGeekKit/Sources/X.swift');
  });

  it.each([
    'apps/ios/MeatGeekKit/Sources/X.swift',
    'apps/ios/MeatGeekLiveUITests/LiveProofUITests.swift',
    'libs/api-specs/spec/openapi.yaml',
  ])('skips them, saying so, when the pull request changes only %s', f => {
    mergeCommitTouching([f], 'apps/ios/MeatGeekUITests/OnlyOnMain.swift');
    const { env, out } = decide();
    expect(env).toBe('RUN_UI_TESTS=false');
    expect(out).toContain('(none)');
  });

  it('runs them when the merge commit lists no changed files', () => {
    mergeCommitTouching([], 'apps/web/src/x.ts');
    const { env, out } = decide();
    expect(env).toBe('RUN_UI_TESTS=true');
    expect(out).toMatch(/no changed files/i);
  });

  it('runs them when the checkout has no first parent to diff against', () => {
    init();
    const { env, out } = decide();
    expect(env).toBe('RUN_UI_TESTS=true');
    expect(out).toMatch(/could not read/i);
  });

  it('runs them when HEAD is not a merge commit (not the pull request’s merge ref)', () => {
    init();
    write('apps/web/src/x.ts');
    git('add', '-A');
    git('commit', '-q', '-m', 'one parent');
    const { env, out } = decide();
    expect(env).toBe('RUN_UI_TESTS=true');
    expect(out).toMatch(/not a merge commit/i);
  });

  it('runs them when there is no git repository at all', () => {
    const { env, out } = decide();
    expect(env).toBe('RUN_UI_TESTS=true');
    expect(out).toMatch(/could not read|not a merge commit/i);
  });

  it('runs them when grep fails rather than finding no match', () => {
    mergeCommitTouching(['apps/ios/MeatGeekKit/Sources/X.swift'], 'apps/web/src/x.ts');
    // An invalid pattern makes grep exit 2, not 1 ("no match").
    const { env, out } = decide('pull_request', { UI_PATHS: '(' });
    expect(env).toBe('RUN_UI_TESTS=true');
    expect(out).toMatch(/grep failed \(exit 2\)/);
  });

  it('runs them on a push to main', () => {
    expect(decide('push').env).toBe('RUN_UI_TESTS=true');
  });
});
