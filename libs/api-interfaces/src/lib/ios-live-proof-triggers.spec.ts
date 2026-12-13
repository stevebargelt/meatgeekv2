/**
 * #900: a change to the iOS live proof is proven live before it merges (a
 * dispatch from main that builds the pull request's branch) and straight
 * after (a push to main that touches the proof starts it).
 *
 * A repo-tooling invariant that lives here for the same reason as
 * ios-workflow-gate.spec.ts: api-interfaces runs in CI's lint-and-test matrix.
 * These tests read the workflow and run its commit-resolving step with bash,
 * with a stub `gh` on PATH.
 *
 * Reads .github/staged-workflows/ios-live-proof.yml while one exists (the next
 * version, before agent-install-workflows.yml moves it), else the installed one.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { readWorkflow, workflowPath } from './workflow-file.testing';

const REPO_ROOT = path.resolve(__dirname, '../../../../');

interface Step {
  id?: string;
  name?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Job {
  if?: string;
  needs?: string | string[];
  environment?: string;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  steps?: Step[];
}
interface Workflow {
  on: {
    push?: { branches?: string[]; paths?: string[] };
    pull_request?: unknown;
    pull_request_target?: unknown;
    workflow_dispatch?: { inputs?: Record<string, { required?: boolean; default?: string }> };
  };
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  jobs: Record<string, Job>;
}

const isWorkflow = (v: unknown): v is Workflow =>
  typeof v === 'object' && v !== null && 'on' in v && 'jobs' in v;
function load(name: string): Workflow {
  const loaded: unknown = yaml.load(readWorkflow(name));
  if (!isWorkflow(loaded)) throw new Error(`${name} has no on: or jobs:`);
  return loaded;
}

const wf = load('ios-live-proof.yml');
const deployDev = load('app-deploy-dev.yml');
const targetStep = wf.jobs['resolve']?.steps?.find(s => s.id === 'target');

// The paths of the proof itself: its tests, its runner, the runner's helper
// scripts (#936: apps/ios/scripts/*.mjs, not test/) and its workflow.
const PROOF_PATHS = [
  'apps/ios/MeatGeekLiveUITests/**',
  'apps/ios/scripts/run-live-proof.sh',
  'apps/ios/scripts/*.mjs',
  '.github/workflows/ios-live-proof.yml',
];

/** A GitHub `paths` filter as a regex: `**` crosses `/`, `*` does not. */
function globToRegExp(glob: string): RegExp {
  const body = glob
    .split('**')
    .map(part =>
      part
        .split('*')
        .map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('[^/]*')
    )
    .join('.*');
  return new RegExp(`^${body}$`);
}

/** The helper scripts run-live-proof.sh and ios-live-proof.yml run (#936). */
function proofHelpers(): string[] {
  const dir = path.join(REPO_ROOT, 'apps/ios/scripts');
  return fs
    .readdirSync(dir)
    .filter(f => f.endsWith('.mjs'))
    .map(f => `apps/ios/scripts/${f}`);
}

const MAIN_SHA = 'a'.repeat(40);
const BRANCH_SHA = 'b'.repeat(40);

/** Runs the resolve job's target step as GitHub would, with a stub gh. */
function resolveTarget(env: { REF: string; BRANCH?: string; ghSha?: string; ghExit?: number }) {
  const script = targetStep?.run;
  if (script === undefined) throw new Error('resolve has no step with id: target');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-live-proof-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const ghLog = path.join(dir, 'gh.log');
  fs.writeFileSync(
    path.join(bin, 'gh'),
    `#!/bin/bash\nprintf '%s\\n' "$*" >> "${ghLog}"\n` +
      `[ "\${GH_EXIT:-0}" = 0 ] || { echo "HTTP 404: Not Found" >&2; exit "$GH_EXIT"; }\n` +
      `printf '%s\\n' "$GH_SHA"\n`,
    { mode: 0o755 }
  );
  const output = path.join(dir, 'output');
  fs.writeFileSync(output, '');
  const r = spawnSync('bash', ['-c', script], {
    cwd: dir,
    env: {
      PATH: `${bin}:${process.env['PATH'] ?? ''}`,
      GITHUB_OUTPUT: output,
      REF: env.REF,
      SHA: MAIN_SHA,
      BRANCH: env.BRANCH ?? '',
      REPO: 'owner/repo',
      GH_TOKEN: 'not-a-token',
      GH_SHA: env.ghSha ?? BRANCH_SHA,
      GH_EXIT: String(env.ghExit ?? 0),
    },
    encoding: 'utf8',
  });
  const outputs = Object.fromEntries(
    fs
      .readFileSync(output, 'utf8')
      .split('\n')
      .filter(l => l.includes('='))
      .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])
  );
  const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n') : [];
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: r.status, stderr: r.stderr, outputs, ghCalls };
}

describe('#900: ios-live-proof.yml runs on a change to the proof', () => {
  it('starts on a push to main that changes the proof, and on no pull request', () => {
    expect(wf.on.push).toEqual({ branches: ['main'], paths: PROOF_PATHS });
    expect(wf.on.pull_request).toBeUndefined();
    expect(wf.on.pull_request_target).toBeUndefined();
  });

  it('each proof path names files that exist', () => {
    for (const p of wf.on.push?.paths ?? []) {
      if (p === 'apps/ios/scripts/*.mjs') {
        expect([p, proofHelpers().length > 0]).toEqual([p, true]);
        continue;
      }
      // The workflow (the one .yml path) exists once installed; until then its
      // staged copy does.
      const real = p.endsWith('.yml')
        ? workflowPath(path.basename(p))
        : path.join(REPO_ROOT, p.replace(/\/\*\*$/, ''));
      expect([p, fs.existsSync(real)]).toEqual([p, true]);
    }
  });

  // #936: a merge that changes only a helper (api-warm.mjs, sign-in-metrics.mjs,
  // live-activity-push.mjs) still runs the proof on main.
  it('starts on a push that changes any helper script, and not on its tests', () => {
    const filters = (wf.on.push?.paths ?? []).map(globToRegExp);
    const matched = (f: string) => filters.some(re => re.test(f));
    expect(proofHelpers().length).toBeGreaterThan(0);
    for (const f of [...proofHelpers(), 'apps/ios/scripts/api-warm.mjs']) {
      expect([f, matched(f)]).toEqual([f, true]);
    }
    for (const f of [
      'apps/ios/scripts/sentry-upload-dsyms.sh',
      'apps/ios/scripts/test/run-live-proof.test.mjs',
    ]) {
      expect([f, matched(f)]).toEqual([f, false]);
    }
  });

  it('never runs its TOTP sign-in alongside Deploy Dev App’s, and never cancels one', () => {
    const ios = wf.jobs['ios-acceptance'];
    const web = deployDev.jobs['web-acceptance'];
    expect(ios?.concurrency).toEqual({
      group: 'acceptance-user-totp',
      'cancel-in-progress': false,
    });
    expect(web?.concurrency).toEqual(ios?.concurrency);
    // One iOS run at a time, so the shared group never holds two iOS jobs.
    expect(wf.concurrency).toEqual({ group: 'ios-live-proof', 'cancel-in-progress': false });
  });

  it('takes an optional branch to build on a dispatch', () => {
    const input = wf.on.workflow_dispatch?.inputs?.['ref'];
    expect(input).toBeDefined();
    expect(input?.required).toBe(false);
    expect(input?.default ?? '').toBe('');
    expect(targetStep?.env?.['BRANCH']).toBe('${{ inputs.ref }}');
    expect(targetStep?.env?.['REF']).toBe('${{ github.ref }}');
  });

  it('reports a failed run on a push to main, as it does a scheduled one', () => {
    const cond = wf.jobs['report']?.if ?? '';
    expect(cond).toMatch(
      /^always\(\) && \(github\.event_name == 'schedule' \|\| github\.event_name == 'push'\) && \(/
    );
    expect(cond).not.toContain('workflow_dispatch');
  });
});

describe('#900: the commit the proof builds', () => {
  it('builds main’s commit on a push, a schedule or a dispatch with no branch', () => {
    const r = resolveTarget({ REF: 'refs/heads/main' });
    expect(r.status).toBe(0);
    expect(r.outputs).toEqual({ sha: MAIN_SHA, branch: 'main' });
    expect(r.ghCalls).toEqual([]);
  });

  it('builds the named branch’s head on a dispatch from main', () => {
    const r = resolveTarget({ REF: 'refs/heads/main', BRANCH: 'agent/issue-900-x' });
    expect(r.status).toBe(0);
    expect(r.outputs).toEqual({ sha: BRANCH_SHA, branch: 'agent/issue-900-x' });
    expect(r.ghCalls).toEqual([
      'api repos/owner/repo/git/ref/heads/agent/issue-900-x --jq .object.sha',
    ]);
  });

  it('refuses a dispatch from any ref but main, with or without a branch', () => {
    for (const BRANCH of ['', 'agent/issue-900-x']) {
      const r = resolveTarget({ REF: 'refs/heads/agent/issue-900-x', BRANCH });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('Refusing');
      expect(r.outputs).toEqual({});
      expect(r.ghCalls).toEqual([]);
    }
  });

  it('refuses a branch name that is not one, before asking GitHub', () => {
    for (const BRANCH of ['-x', 'a b', 'a;b', '../x', 'a..b', 'x$(id)']) {
      const r = resolveTarget({ REF: 'refs/heads/main', BRANCH });
      expect(r.status).not.toBe(0);
      expect(r.outputs).toEqual({});
      expect(r.ghCalls).toEqual([]);
    }
  });

  it('refuses a branch GitHub does not have, or an answer that is not a commit', () => {
    const missing = resolveTarget({ REF: 'refs/heads/main', BRANCH: 'gone', ghExit: 1 });
    expect(missing.status).not.toBe(0);
    expect(missing.outputs).toEqual({});
    expect(missing.stderr).toContain("could not read branch 'gone'");
    const odd = resolveTarget({ REF: 'refs/heads/main', BRANCH: 'x', ghSha: 'null' });
    expect(odd.status).not.toBe(0);
    expect(odd.outputs).toEqual({});
  });
});
