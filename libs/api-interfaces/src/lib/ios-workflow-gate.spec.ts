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
import { readWorkflow } from './workflow-file.testing';

const REPO_ROOT = path.resolve(__dirname, '../../../../');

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
  'timeout-minutes'?: number;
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

const text = readWorkflow('ios.yml');
const isWorkflow = (v: unknown): v is Workflow =>
  typeof v === 'object' && v !== null && 'on' in v && 'jobs' in v;
const loaded: unknown = yaml.load(text);
if (!isWorkflow(loaded)) throw new Error('ios.yml has no on: or jobs:');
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
      '.github/scripts/ios-check-targets.sh',
      '.github/scripts/ios-pick-simulator.sh',
    ]);
  });

  // #916: a change to a script only the macOS jobs run would otherwise skip
  // them, pass `ios`, and break the next iOS pull request instead.
  it('makes every .github/scripts file an iOS-gated job runs a push path and an IOS_PATHS match', () => {
    const iosPaths = new RegExp(
      wf.jobs['changes']?.steps?.find(s => s.id === 'diff')?.env?.['IOS_PATHS'] ?? '^$'
    );
    const scripts = new Set<string>();
    for (const [name, j] of Object.entries(wf.jobs)) {
      if (!compact(j.if).includes("needs.changes.outputs.ios=='true'")) continue;
      for (const step of j.steps ?? []) {
        for (const m of (step.run ?? '').matchAll(/\.github\/scripts\/[\w.-]+/g)) {
          scripts.add(m[0]);
          expect({ job: name, script: m[0], push: wf.on.push?.paths?.includes(m[0]) }).toEqual({
            job: name,
            script: m[0],
            push: true,
          });
          expect({ job: name, script: m[0], ios: iosPaths.test(m[0]) }).toEqual({
            job: name,
            script: m[0],
            ios: true,
          });
        }
      }
    }
    expect([...scripts].sort()).toEqual([
      '.github/scripts/ios-check-targets.sh',
      '.github/scripts/ios-pick-simulator.sh',
    ]);
  });

  // `live-proof` (#907) is gated on the live proof's paths instead:
  // ios-live-proof-check.spec.ts. #916: the test jobs also need `build`, and
  // `ui-tests` runs only when `build` says the UI tests run.
  it('gates every job but `changes`, `live-proof` and `ios` on an iOS path having changed', () => {
    const others = Object.keys(wf.jobs).filter(
      n => n !== 'changes' && n !== 'ios' && n !== 'live-proof'
    );
    const gated = Object.fromEntries(
      others.map(n => [n, { needs: needs(wf.jobs[n]), if: compact(wf.jobs[n]?.if) }])
    );
    const ios = "needs.changes.outputs.ios=='true'";
    expect(gated).toEqual({
      'ios-scripts': { needs: ['changes'], if: ios },
      build: { needs: ['changes'], if: ios },
      'unit-tests': { needs: ['changes', 'build'], if: ios },
      'ui-tests': {
        needs: ['changes', 'build'],
        if: `${ios}&&needs.build.outputs.run_ui_tests=='true'`,
      },
    });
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
    // #916: `actions: read`, only for the runtime step to read the job times.
    expect(gate?.permissions).toEqual({ actions: 'read' });
  });

  it('carries the comment that says `ios` is a required context', () => {
    expect(text).toContain(
      "# `ios` is the context main's branch rule requires next to `check` (#869). Do not rename it; a new job goes in its `needs`."
    );
  });

  describe('the `ios` gate step', () => {
    const step = gate?.steps?.[0];
    type Needs = Record<string, { result: string; outputs?: Record<string, string> }>;
    // #1001: a fake `gh` on PATH that logs its arguments and prints the
    // workflow's runs (or fails when `runs` is null). Default: no newer run.
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-gate-'));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
    function runWith(n: Needs, runs: { id: number; run_number: number }[] | null) {
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(bin, { recursive: true });
      const fixture = path.join(dir, 'runs.json');
      if (runs !== null) fs.writeFileSync(fixture, JSON.stringify({ workflow_runs: runs }));
      // Applies gh's --jq the way gh does, with jq.
      fs.writeFileSync(
        path.join(bin, 'gh'),
        [
          '#!/usr/bin/env bash',
          `printf '%s\n' "$*" >> "${dir}/gh.log"`,
          `[ -f "${fixture}" ] || exit 1`,
          'q=.',
          'while [ $# -gt 0 ]; do if [ "$1" = --jq ]; then q="$2"; fi; shift; done',
          `jq -r "$q" "${fixture}"`,
          '',
        ].join('\n'),
        { mode: 0o755 }
      );
      const r = spawnSync('bash', [...GITHUB_BASH, step?.run ?? 'exit 99'], {
        cwd: REPO_ROOT,
        env: {
          PATH: `${bin}:${process.env['PATH'] ?? ''}`,
          NEEDS: JSON.stringify(n),
          GH_TOKEN: 'x',
          REPO: 'o/r',
          RUN_NUMBER: '500',
          EVENT: 'push',
          BRANCH: 'main',
        },
        encoding: 'utf8',
      });
      const log = path.join(dir, 'gh.log');
      return { ...r, gh: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
    }
    const run = (n: Needs) => runWith(n, []);
    const noIos = { result: 'success', outputs: { ios: 'false' } };
    const yesIos = { result: 'success', outputs: { ios: 'true' } };
    const ok = { result: 'success' };
    const skipped = { result: 'skipped' };
    const built = (ui: string) => ({ result: 'success', outputs: { run_ui_tests: ui } });
    const allSkipped = {
      'ios-scripts': skipped,
      build: skipped,
      'unit-tests': skipped,
      'ui-tests': skipped,
      'live-proof': skipped,
    };

    it('is the first step, and reads the needed jobs from NEEDS', () => {
      expect(gate?.steps?.[0]?.name).toBe('Every iOS job passed, or no iOS path changed');
      expect(compact(step?.env?.['NEEDS'])).toBe('${{toJSON(needs)}}');
    });

    it('passes when no iOS path changed and the iOS jobs skipped', () => {
      const r = run({ changes: noIos, ...allSkipped });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('No iOS path changed');
    });

    it('passes when the UI tests ran and every iOS job succeeded', () => {
      const r = run({
        ...allSkipped,
        changes: yesIos,
        'ios-scripts': ok,
        build: built('true'),
        'unit-tests': ok,
        'ui-tests': ok,
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('Every iOS job passed');
    });

    it('passes when build said the UI tests do not run and ui-tests skipped', () => {
      const r = run({
        ...allSkipped,
        changes: yesIos,
        'ios-scripts': ok,
        build: built('false'),
        'unit-tests': ok,
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('ui-tests is not required');
    });

    it.each(['failure', 'cancelled', 'skipped'])(
      'fails when build said the UI tests run and ui-tests was %s',
      result => {
        const r = run({
          ...allSkipped,
          changes: yesIos,
          'ios-scripts': ok,
          build: built('true'),
          'unit-tests': ok,
          'ui-tests': { result },
        });
        expect(r.status).toBe(1);
        expect(r.stdout).toContain(`ui-tests (${result})`);
      }
    );

    it.each(['failure', 'cancelled', 'skipped'])(
      'fails when an iOS path changed and unit-tests was %s, whether or not the UI tests ran',
      result => {
        for (const ui of ['true', 'false']) {
          const r = run({
            ...allSkipped,
            changes: yesIos,
            'ios-scripts': ok,
            build: built(ui),
            'unit-tests': { result },
            'ui-tests': ok,
          });
          expect(r.status).toBe(1);
          expect(r.stdout).toContain(`unit-tests (${result})`);
        }
      }
    );

    it.each(['failure', 'cancelled', 'skipped'])(
      'fails when an iOS path changed and the build was %s',
      result => {
        const r = run({ ...allSkipped, changes: yesIos, 'ios-scripts': ok, build: { result } });
        expect(r.status).toBe(1);
        expect(r.stdout).toContain(`build (${result})`);
        expect(r.stdout).toContain('unit-tests (skipped)');
      }
    );

    it.each(['', 'maybe'])('fails when build succeeded but said run_ui_tests=%p', ui => {
      const r = run({
        ...allSkipped,
        changes: yesIos,
        'ios-scripts': ok,
        build: built(ui),
        'unit-tests': ok,
      });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('not true or false');
    });

    it.each(['failure', 'cancelled'])('fails when `changes` itself was %s', result => {
      const r = run({ changes: { result }, ...allSkipped });
      expect(r.status).toBe(1);
    });

    // #1001: concurrency cancels a run a newer push superseded. Its `ios`
    // check passes, and only then: a real failure, or a cancel with no newer
    // run in the same group, stays red.
    describe('#1001: a run a newer push superseded', () => {
      const cancelled = { result: 'cancelled' };
      // The jobs of run 49688043534, which a newer push to main cancelled.
      const supersededJobs = {
        ...allSkipped,
        changes: yesIos,
        'ios-scripts': cancelled,
        build: cancelled,
        'unit-tests': cancelled,
        'ui-tests': cancelled,
      };
      const newer = [
        { id: 9002, run_number: 501 },
        { id: 9000, run_number: 500 },
        { id: 8999, run_number: 499 },
      ];

      it('passes when every job that did not pass was cancelled and a newer run exists', () => {
        const r = runWith(supersededJobs, newer);
        expect(r.status).toBe(0);
        expect(r.stdout).toContain('superseded by run 9002');
        expect(r.stdout).not.toContain('::error::');
      });

      it('asks for this workflow’s runs on the same branch and event', () => {
        const r = runWith(supersededJobs, newer);
        expect(r.gh).toContain('repos/o/r/actions/workflows/ios.yml/runs');
        expect(r.gh).toContain('branch=main');
        expect(r.gh).toContain('event=push');
      });

      it('passes when `changes` itself was cancelled and a newer run exists', () => {
        const r = runWith({ changes: cancelled, ...allSkipped }, newer);
        expect(r.status).toBe(0);
        expect(r.stdout).toContain('superseded by run 9002');
      });

      it('fails when the run was cancelled and no newer run exists (a cancel by hand)', () => {
        const r = runWith(supersededJobs, [newer[1], newer[2]]);
        expect(r.status).toBe(1);
        expect(r.stdout).toContain('build (cancelled)');
      });

      it('fails, saying why, when it cannot read the workflow’s runs', () => {
        const r = runWith(supersededJobs, null);
        expect(r.status).toBe(1);
        expect(r.stdout).toContain('Could not read');
        expect(r.stdout).toContain('build (cancelled)');
      });

      it('fails when a job failed, even though a newer run exists', () => {
        const r = runWith({ ...supersededJobs, 'unit-tests': { result: 'failure' } }, newer);
        expect(r.status).toBe(1);
        expect(r.stdout).toContain('unit-tests (failure)');
        expect(r.gh).toBe('');
      });

      it('fails when nothing was cancelled, even though a newer run exists', () => {
        const r = runWith({ ...allSkipped, changes: yesIos, 'ios-scripts': ok }, newer);
        expect(r.status).toBe(1);
        expect(r.stdout).toContain('build (skipped)');
        expect(r.gh).toBe('');
      });

      it('reads the runs with the job’s own token and the run’s branch, event and number', () => {
        expect(compact(step?.env?.['GH_TOKEN'])).toBe('${{github.token}}');
        expect(compact(step?.env?.['REPO'])).toBe('${{github.repository}}');
        expect(compact(step?.env?.['RUN_NUMBER'])).toBe('${{github.run_number}}');
        expect(compact(step?.env?.['EVENT'])).toBe('${{github.event_name}}');
        expect(compact(step?.env?.['BRANCH'])).toBe('${{github.head_ref||github.ref_name}}');
      });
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
      '.github/scripts/ios-check-targets.sh',
      '.github/scripts/ios-pick-simulator.sh',
    ])('says ios=true when the pull request changes %s', f => {
      mergeCommitTouching(f, 'apps/web/src/x.ts');
      expect(decide('pull_request')).toBe('ios=true');
    });

    it.each([
      'apps/web/src/main.tsx',
      'libs/api-specs/src/index.ts',
      '.github/workflows/ios.yml.bak',
      '.github/staged-workflows/ios.yml',
      '.github/scripts/ios-live-proof-dispatch.sh',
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
  // #916: the decision lives in `build`, which passes it to `ui-tests`.
  const buildAndTest = wf.jobs['build'];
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

/**
 * #916: build-and-test ran 25 to 31 minutes against its 30-minute limit and was
 * cancelled. The app is now built once (`build`) and tested by `unit-tests` and
 * `ui-tests` side by side from its products, each limit is sized from measured
 * runs, and the `ios` gate fails a job that used over 85% of its limit.
 */
describe('#916: ios.yml builds once, tests in parallel, and alarms near its limits', () => {
  const MAC_JOBS = ['build', 'unit-tests', 'ui-tests'];
  const job = (n: string) => wf.jobs[n];
  const stepNamed = (n: string, name: string) => job(n)?.steps?.find(s => s.name === name);

  // The longest of the last 10 runs of each job's work, in minutes, from the
  // old build-and-test job's steps (gh run list --workflow ios.yml and the
  // jobs API, 2026-12-13): build 16.5 (the build step's longest, 991 s, plus
  // the other steps) plus about 1.5 to pack and upload; unit tests at most
  // 2 minutes of tests plus about 4 to download and boot; UI tests 15.4
  // (922 s) plus the same 4. Raise these when the runs get longer.
  const MEASURED: Record<string, number> = { build: 20.5, 'unit-tests': 6, 'ui-tests': 19.4 };

  it.each(MAC_JOBS)('%s gives itself 1.5 times its longest measured run', n => {
    expect(job(n)?.['runs-on']).toBe('macos-26');
    expect(job(n)?.['timeout-minutes']).toBeGreaterThanOrEqual(1.5 * (MEASURED[n] ?? Infinity));
  });

  it('the gate’s LIMITS are each macOS job’s timeout-minutes', () => {
    const step = gate?.steps?.find(s => s.name === 'No iOS job ran near its time limit');
    const limits: unknown = JSON.parse(step?.env?.['LIMITS'] ?? '{}');
    expect(limits).toEqual(Object.fromEntries(MAC_JOBS.map(n => [n, job(n)?.['timeout-minutes']])));
    expect(step?.env?.['WARN_PERCENT']).toBe('70');
    expect(step?.env?.['FAIL_PERCENT']).toBe('85');
    expect(compact(step?.if)).toBe('always()');
  });

  it('build passes the UI-test decision on as its run_ui_tests output', () => {
    expect(compact(job('build')?.outputs?.['run_ui_tests'])).toBe('${{steps.ui.outputs.run}}');
    expect(job('build')?.steps?.find(s => s.id === 'ui')?.run).toBe(
      'echo "run=$RUN_UI_TESTS" >> "$GITHUB_OUTPUT"'
    );
  });

  it('build packs its products before the live UI tests build, and uploads them', () => {
    const names = (job('build')?.steps ?? []).map(s => s.name);
    const pack = names.indexOf('Pack the test products');
    expect(pack).toBeGreaterThan(names.indexOf('Build for testing (MeatGeek scheme)'));
    expect(names.indexOf('Upload the test products')).toBeGreaterThan(pack);
    expect(names.indexOf('Build the live UI tests (compile only, never run)')).toBeGreaterThan(
      pack
    );
    expect(stepNamed('build', 'Upload the test products')?.with?.['name']).toBe(
      'ios-test-products'
    );
    for (const n of ['unit-tests', 'ui-tests']) {
      expect(stepNamed(n, 'Download the test products')?.with?.['name']).toBe('ios-test-products');
    }
  });

  it.each([
    [
      'unit-tests',
      '-skip-testing:MeatGeekUITests',
      'MeatGeekKitTests MeatGeekLiveTests MeatGeekActivityTests MeatGeekTelemetryTests MeatGeekCrashReportsTests MeatGeekMSALTests',
    ],
    ['ui-tests', '-only-testing:MeatGeekUITests', 'MeatGeekUITests'],
  ])('%s runs its targets from the products and checks each one ran', (n, select, targets) => {
    const test = job(n)?.steps?.find(s => s.id === 'test');
    expect(test?.run).toContain('xcodebuild test-without-building');
    expect(test?.run).toContain('-xctestrun "$XCTESTRUN"');
    expect(test?.run).toContain(select);
    expect(test?.run).not.toContain('-project');
    const check = stepNamed(n, 'Check every test target ran');
    expect(check?.run).toMatch(/^\.github\/scripts\/ios-check-targets\.sh "\$RUNNER_TEMP\/[^"]+" /);
    expect(check?.run?.endsWith(` ${targets}`)).toBe(true);
  });

  // The scheme has three test plans; "Pack the test products" accepts exactly
  // one .xctestrun, the MeatGeek plan's, so the build names that plan.
  it('builds the MeatGeek test plan only, so the products hold its .xctestrun alone', () => {
    const build = stepNamed('build', 'Build for testing (MeatGeek scheme)');
    expect(build?.run).toMatch(/-testPlan MeatGeek \\/);
  });

  describe('the runtime step', () => {
    const step = gate?.steps?.find(s => s.name === 'No iOS job ran near its time limit');
    let dir: string;
    let summary: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-runtime-'));
      summary = path.join(dir, 'summary.md');
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const at = (minutes: number) =>
      new Date(Date.UTC(2026, 11, 13, 0, 0, minutes * 60)).toISOString().replace('.000', '');
    const ran = (name: string, minutes: number, conclusion = 'success') => ({
      name,
      conclusion,
      started_at: at(0),
      completed_at: at(minutes),
    });

    // A fake `gh` on PATH that prints the fixture, or fails when there is none.
    function check(jobs: unknown[] | null) {
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(bin);
      const fixture = path.join(dir, 'jobs.json');
      if (jobs !== null)
        fs.writeFileSync(fixture, JSON.stringify({ total_count: jobs.length, jobs }));
      fs.writeFileSync(
        path.join(bin, 'gh'),
        `#!/usr/bin/env bash\necho "$*" >> "${dir}/gh.log"\ncat "${fixture}"\n`,
        { mode: 0o755 }
      );
      const r = spawnSync('bash', [...GITHUB_BASH, step?.run ?? 'exit 99'], {
        cwd: REPO_ROOT,
        env: {
          PATH: `${bin}:${process.env['PATH'] ?? ''}`,
          ...(step?.env ?? {}),
          GH_TOKEN: 'x',
          REPO: 'o/r',
          RUN_ID: '42',
          RUN_ATTEMPT: '2',
          GITHUB_STEP_SUMMARY: summary,
        },
        encoding: 'utf8',
      });
      const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
      return { ...r, summary: read(summary), gh: read(path.join(dir, 'gh.log')) };
    }

    it('reads this run attempt’s jobs', () => {
      const r = check([]);
      expect(r.gh).toContain('repos/o/r/actions/runs/42/attempts/2/jobs');
    });

    it('passes every job under 70% of its limit, and writes the times to the summary', () => {
      // build 24 of 35 (68%), unit-tests 10 of 15 (66%), ui-tests 20 of 30 (66%).
      const r = check([
        ran('changes', 0.1),
        ran('build', 24),
        ran('unit-tests', 10),
        ran('ui-tests', 20),
        { name: 'ios', conclusion: null, started_at: at(30), completed_at: null },
      ]);
      expect(r.status).toBe(0);
      expect(r.stdout).not.toContain('::warning::');
      expect(r.stdout).toContain('build: 24m 0s of 35m (68%): ok');
      expect(r.summary).toContain('| ui-tests | 20m 0s | 30m | 66% | ok |');
      expect(r.summary).not.toContain('changes');
    });

    it('warns, and passes, over 70% and under 85%', () => {
      const r = check([ran('build', 28), ran('unit-tests', 1), ran('ui-tests', 1)]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('::warning::build took 28m 0s, 80% of its 35-minute limit');
    });

    it('fails a job over 85% of its limit, naming it and what to do', () => {
      const r = check([ran('build', 10), ran('unit-tests', 1), ran('ui-tests', 26)]);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('::error::ui-tests took 26m 0s, 86% of its 30-minute limit');
      expect(r.stdout).toContain('Raise its timeout-minutes');
      expect(r.summary).toContain('| ui-tests | 26m 0s | 30m | 86% | fail |');
    });

    it('fails a job the limit cancelled (100%)', () => {
      const r = check([ran('ui-tests', 30.2, 'cancelled')]);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('::error::ui-tests');
    });

    it('lists, and does not judge, a skipped job; fails one with no end time', () => {
      const r = check([
        { name: 'ui-tests', conclusion: 'skipped', started_at: at(0), completed_at: at(0) },
        { name: 'unit-tests', conclusion: 'success', started_at: at(0), completed_at: null },
      ]);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('ui-tests: - of 30m (-): skipped');
      expect(r.stdout).not.toContain('::error::ui-tests');
      expect(r.stdout).toContain('::error::The API has no start or end time for unit-tests');
    });

    it('fails when it cannot read the job times', () => {
      const r = check(null);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('Could not read this run');
      expect(r.gh.trim().split('\n')).toHaveLength(3);
    });
  });
});

// #916: both test jobs check their targets with one script, moved out of the
// old build-and-test job. A fake `xcrun` prints the result bundle's tests.
describe('#916: ios-check-targets.sh', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-targets-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const bundleOf = (name: string, nodeType: string, tests: number) => ({
    name,
    nodeType,
    result: 'Passed',
    children: Array.from({ length: tests }, (_, i) => ({
      name: `t${i}`,
      nodeType: 'Test Case',
      nodeIdentifier: `${name}/t${i}()`,
    })),
  });
  // `xcrun xcresulttool get test-results tests` prints tests.json; `... activities
  // --test-id <id>` prints activities/<id>.json, or fails when there is none.
  function check(
    nodes: unknown[],
    targets: string[],
    bundle = 'R.xcresult',
    activities: Record<string, unknown> = {}
  ) {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(path.join(dir, 'activities'), { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(dir, 'tests.json'), JSON.stringify({ testNodes: nodes }));
    for (const [id, json] of Object.entries(activities)) {
      fs.writeFileSync(
        path.join(dir, 'activities', `${id.replace('/', '_')}.json`),
        JSON.stringify(json)
      );
    }
    fs.writeFileSync(
      path.join(bin, 'xcrun'),
      [
        '#!/usr/bin/env bash',
        'if [ "$4" = activities ]; then',
        `  f="${dir}/activities/$(printf '%s' "$6" | tr / _).json"`,
        '  [ -f "$f" ] || exit 1',
        '  cat "$f"',
        'else',
        `  cat "${dir}/tests.json"`,
        'fi',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    fs.mkdirSync(path.join(dir, 'R.xcresult'), { recursive: true });
    return spawnSync(
      'bash',
      [
        path.join(REPO_ROOT, '.github/scripts/ios-check-targets.sh'),
        path.join(dir, bundle),
        ...targets,
      ],
      {
        env: {
          PATH: `${bin}:${process.env['PATH'] ?? ''}`,
          GITHUB_STEP_SUMMARY: path.join(dir, 's.md'),
        },
        encoding: 'utf8',
      }
    );
  }

  it('passes when every named target ran tests', () => {
    const r = check(
      [
        bundleOf('MeatGeekKitTests', 'Unit test bundle', 3),
        bundleOf('MeatGeekUITests', 'UI test bundle', 2),
      ],
      ['MeatGeekKitTests', 'MeatGeekUITests'],
      'R.xcresult',
      { 'MeatGeekUITests/t0()': { testRuns: [] }, 'MeatGeekUITests/t1()': { testRuns: [] } }
    );
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(dir, 's.md'), 'utf8')).toContain(
      '| MeatGeekKitTests | Unit test bundle | 3 | Passed |'
    );
  });

  it('fails a named target that ran no tests or is missing', () => {
    const r = check(
      [bundleOf('MeatGeekKitTests', 'Unit test bundle', 0)],
      ['MeatGeekKitTests', 'MeatGeekMSALTests']
    );
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('::error::MeatGeekKitTests ran no tests.');
    expect(r.stdout).toContain('::error::MeatGeekMSALTests ran no tests.');
  });

  it('fails when MeatGeekLiveUITests ran (HAR-169)', () => {
    const r = check(
      [
        bundleOf('MeatGeekUITests', 'UI test bundle', 1),
        bundleOf('MeatGeekLiveUITests', 'UI test bundle', 1),
      ],
      ['MeatGeekUITests']
    );
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('belongs to Live.xctestplan only');
  });

  // #927: the swiped-away Acknowledge test retries once after a starved
  // background launch and records the activity "starved: retried once: <why>".
  describe('#927: starvation retries in the summary', () => {
    const retried = (why: string) => ({
      testRuns: [
        {
          activities: [
            { title: 'Acknowledge from Notification Center' },
            { title: 'Start', childActivities: [{ title: `starved: retried once: ${why}` }] },
          ],
        },
      ],
    });
    const quiet = {
      testRuns: [{ activities: [{ title: 'Acknowledge from Notification Center' }] }],
    };

    it('counts each retry, names its test, and still passes', () => {
      const r = check(
        [bundleOf('MeatGeekUITests', 'UI test bundle', 2)],
        ['MeatGeekUITests'],
        'R.xcresult',
        {
          'MeatGeekUITests/t0()': quiet,
          'MeatGeekUITests/t1()': retried('the app gone'),
        }
      );
      expect(r.status).toBe(0);
      expect(fs.readFileSync(path.join(dir, 's.md'), 'utf8')).toContain(
        'Starvation retries (#927): 1 in MeatGeekUITests/t1() (1)'
      );
      expect(r.stdout).toContain('starved: retried once: the app gone');
      expect(r.stdout).not.toContain('::warning::');
    });

    it('says 0 when no UI test retried', () => {
      const r = check(
        [bundleOf('MeatGeekUITests', 'UI test bundle', 1)],
        ['MeatGeekUITests'],
        'R.xcresult',
        {
          'MeatGeekUITests/t0()': quiet,
        }
      );
      expect(r.status).toBe(0);
      expect(fs.readFileSync(path.join(dir, 's.md'), 'utf8')).toContain(
        'Starvation retries (#927): 0\n'
      );
    });

    it('fails, and says the count is unknown, when a test has no readable activities', () => {
      const r = check([bundleOf('MeatGeekUITests', 'UI test bundle', 1)], ['MeatGeekUITests']);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('::error::Could not read the activities of: MeatGeekUITests/t0()');
      expect(fs.readFileSync(path.join(dir, 's.md'), 'utf8')).toContain(
        'Starvation retries (#927): unknown'
      );
    });

    it('counts the title the UI test records', () => {
      const prefix = 'starved: retried once';
      const test = fs.readFileSync(
        path.join(REPO_ROOT, 'apps/ios/MeatGeekUITests/MeatGeekUITests.swift'),
        'utf8'
      );
      const script = fs.readFileSync(
        path.join(REPO_ROOT, '.github/scripts/ios-check-targets.sh'),
        'utf8'
      );
      expect(test).toContain(`XCTContext.runActivity(named: "${prefix}: `);
      expect(script).toContain(`select(startswith("${prefix}"))`);
    });

    it('leaves the unit-test job summary without the line', () => {
      const r = check([bundleOf('MeatGeekKitTests', 'Unit test bundle', 2)], ['MeatGeekKitTests']);
      expect(r.status).toBe(0);
      expect(fs.readFileSync(path.join(dir, 's.md'), 'utf8')).not.toContain('Starvation retries');
    });
  });

  it('fails when there is no result bundle', () => {
    const r = check([], ['MeatGeekUITests'], 'missing.xcresult');
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('No result bundle');
  });
});
