/**
 * #413 (part of #409), #975: the mutation workflow. On a pull request it is a
 * gate on changed lines: it runs on every pull request to main and fails on a
 * surviving or uncovered mutant there. The nightly run is a report.
 *
 * A repo-tooling invariant that lives here for the same reason as
 * ci-toolchain-pin.spec.ts: api-interfaces runs in CI's lint-and-test matrix.
 *
 * An agent's token cannot push workflow files, so a change to the workflow is
 * written at .github/staged-workflows/mutation.yml until the pull request's
 * merge moves it over .github/workflows/mutation.yml (agent-install-workflows.yml
 * installs it on main). While the staged copy
 * exists it is the workflow's next version, and this reads it; otherwise
 * this reads the installed one.
 */
import * as fs from 'fs';
import * as yaml from 'js-yaml';
import { readWorkflow, workflowPath } from './workflow-file.testing';

interface Step {
  id?: string;
  name?: string;
  'continue-on-error'?: boolean | string;
  if?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
}
interface Job {
  if?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  'timeout-minutes'?: number;
  steps?: Step[];
}
interface Workflow {
  on: {
    pull_request?: { branches?: string[]; paths?: string[]; 'paths-ignore'?: string[] };
    schedule?: { cron: string }[];
    workflow_dispatch?: unknown;
  };
  permissions?: Record<string, string>;
  env?: Record<string, unknown>;
  jobs: Record<string, Job>;
}

const wf = yaml.load(readWorkflow('mutation.yml')) as Workflow;
const ci = yaml.load(readWorkflow('ci.yml')) as Workflow;

const runIndex = (steps: Step[], needle: string) =>
  steps.findIndex(s => typeof s.run === 'string' && s.run.includes(needle));

describe('#413: the mutation workflow', () => {
  it('exists: installed in .github/workflows, staged as its next version, or both', () => {
    expect(fs.existsSync(workflowPath('mutation.yml'))).toBe(true);
  });

  it('is not part of the CI/CD Pipeline', () => {
    expect(JSON.stringify(ci)).not.toMatch(/stryker|gremlins|:mutate|tools\/mutation/);
  });

  // #975: its pull request job is a required check, and a required check
  // that never reports blocks the pull request. So no path filter, ever: a
  // pull request with nothing to mutate runs it and passes.
  it('runs on every pull request to main, whatever paths it changes, nightly, and by hand', () => {
    const pr = wf.on.pull_request ?? {};
    expect(pr.branches).toEqual(['main']);
    expect({ paths: pr.paths, pathsIgnore: pr['paths-ignore'] }).toEqual({
      paths: undefined,
      pathsIgnore: undefined,
    });
    expect(wf.jobs['pull-request'].if).toBe(
      "github.event_name == 'pull_request' && vars.MUTATION_TESTING_DISABLED != 'true'"
    );
    expect(wf.on.schedule).toHaveLength(1);
    expect(wf.on).toHaveProperty('workflow_dispatch');
  });

  it('#975: fails the pull request job on a failing mutant, as its last step, after the uploads', () => {
    const steps = wf.jobs['pull-request'].steps ?? [];
    const gate = runIndex(steps, 'ci.mjs gate');
    expect(gate).toBe(steps.length - 1);
    expect(steps[gate].run).toBe('node tools/mutation/ci.mjs gate --out "$RUNNER_TEMP/mutation"');
    // It runs only after a mutate step that finished: no `if` that would let
    // it pass a run that failed, or skip it.
    expect(steps[gate].if).toBeUndefined();
    expect(steps[gate]['continue-on-error']).toBeUndefined();
    expect(runIndex(steps, 'ci.mjs pr')).toBeLessThan(gate);
  });

  it('#975: plans first and installs only what the plan needs; the mutate and gate steps always run', () => {
    const steps = wf.jobs['pull-request'].steps ?? [];
    const plan = steps.findIndex(s => s.id === 'plan');
    expect(steps[plan].run).toContain('git diff -U0 HEAD^1 HEAD > "$RUNNER_TEMP/pr.diff"');
    expect(steps[plan].run).toContain('mutation.mjs plan --tools --diff "$RUNNER_TEMP/pr.diff"');
    expect(steps[plan].run).toContain('>> "$GITHUB_OUTPUT"');
    expect(steps[plan].if).toBeUndefined();
    // The runner's own Node plans (tools/mutation needs no install), and the
    // npm cache is set up only when npm ci will write it.
    const setupNode = steps.findIndex(s => s.uses?.startsWith('actions/setup-node@'));
    expect(setupNode).toBe(plan + 1);
    expect(steps[setupNode].with?.['cache']).toBe(
      "${{ steps.plan.outputs.stryker == 'true' && 'npm' || '' }}"
    );
    const conditions = Object.fromEntries(
      steps.slice(plan + 1).map(s => [s.name ?? s.uses ?? s.run, s.if ?? null])
    );
    expect(conditions).toEqual({
      'Setup Node.js': null,
      'Enable corepack (use packageManager-pinned npm)': "steps.plan.outputs.stryker == 'true'",
      'Install dependencies': "steps.plan.outputs.stryker == 'true'",
      'Restore the api incremental file': "steps.plan.outputs.stryker == 'true'",
      'Restore the web incremental file': "steps.plan.outputs.stryker == 'true'",
      'Setup Go': "steps.plan.outputs.gremlins == 'true'",
      'Install Gremlins': "steps.plan.outputs.gremlins == 'true'",
      'Mutate the changed lines': null,
      'Job summary': '${{ !cancelled() }}',
      'Upload the comment': '${{ !cancelled() }}',
      'Upload the StrykerJS and Gremlins reports': 'always()',
      'Fail on a surviving or uncovered mutant': null,
    });
  });

  it('#417: sets up Go and installs a pinned Gremlins before it mutates, and uploads its reports', () => {
    const steps = wf.jobs['pull-request'].steps ?? [];
    const setupGo = steps.findIndex(s => s.uses?.startsWith('actions/setup-go@'));
    const install = runIndex(steps, 'go install github.com/go-gremlins/gremlins/cmd/gremlins@');
    const mutate = runIndex(steps, 'ci.mjs pr');
    expect({ setupGo: setupGo >= 0, install: install > setupGo, mutate: mutate > install }).toEqual(
      { setupGo: true, install: true, mutate: true }
    );
    // A release tag, never @latest or a branch.
    expect(steps[install].run).toMatch(/gremlins@v\d+\.\d+\.\d+\s/);
    expect(steps[mutate].run).toContain('--base HEAD^1');
    // An auto-downloaded toolchain has no `covdata`: Gremlins' coverage run fails.
    expect(steps[mutate].env?.['GOTOOLCHAIN']).toBe('local');
    const upload = steps.find(s => s.with?.['name'] === 'mutation-reports');
    expect(String(upload?.with?.['path'])).toContain('reports/gremlins/*/gremlins.json');
  });

  it('reads contents only, except the comment job, which writes pull-request comments', () => {
    expect(wf.permissions).toEqual({ contents: 'read' });
    for (const [name, job] of Object.entries(wf.jobs)) {
      const writes = Object.entries(job.permissions ?? {}).filter(([, v]) => v === 'write');
      expect({ name, writes }).toEqual({
        name,
        writes: name === 'comment' ? [['pull-requests', 'write']] : [],
      });
    }
  });

  it('comments only on pull requests from this repository, after the mutate job', () => {
    const job = wf.jobs['comment'];
    expect(job.if).toBe(
      '!cancelled() && github.event.pull_request.head.repo.full_name == github.repository && ' +
        "(needs.pull-request.result == 'success' || needs.pull-request.result == 'failure')"
    );
    expect(job.needs).toBe('pull-request');
    // With a write token it runs no code from the pull request: the base
    // branch's tool, and no install.
    const steps = job.steps ?? [];
    expect(runIndex(steps, 'npm ci')).toBe(-1);
    const checkouts = steps.filter(s => s.uses?.startsWith('actions/checkout@'));
    expect(checkouts.map(s => s.with?.['ref'])).toEqual([
      '${{ github.event.pull_request.base.sha }}',
    ]);
  });

  it('summarises and hands over the comment even when the mutate step failed', () => {
    // ci.mjs pr writes a "the run failed" comment before it exits 1; these
    // steps must still run so the comment job replaces earlier findings.
    const steps = wf.jobs['pull-request'].steps ?? [];
    for (const name of ['Job summary', 'Upload the comment']) {
      expect({ name, if: steps.find(s => s.name === name)?.if }).toEqual({
        name,
        if: '${{ !cancelled() }}',
      });
    }
  });

  it('turns off with the MUTATION_TESTING_DISABLED repository variable', () => {
    for (const name of ['pull-request', 'nightly']) {
      expect(wf.jobs[name].if).toContain("vars.MUTATION_TESTING_DISABLED != 'true'");
    }
  });

  it('gives every job a timeout', () => {
    for (const [name, job] of Object.entries(wf.jobs)) {
      expect({ name, timeout: typeof job['timeout-minutes'] }).toEqual({ name, timeout: 'number' });
    }
  });

  it('uses the Node version and pinned npm that ci.yml uses', () => {
    expect(wf.env?.['NODE_VERSION']).toBe(ci.env?.['NODE_VERSION']);
    expect(String(wf.env?.['COREPACK_ENABLE_DOWNLOAD_PROMPT'])).toBe('0');
    for (const [name, job] of Object.entries(wf.jobs)) {
      const steps = job.steps ?? [];
      const npmCi = runIndex(steps, 'npm ci');
      if (npmCi === -1) continue;
      const corepack = runIndex(steps, 'corepack enable');
      expect({ name, ok: corepack >= 0 && corepack < npmCi }).toEqual({ name, ok: true });
    }
  });

  it('mutates only the changed lines on a pull request and the whole project nightly', () => {
    const pr = wf.jobs['pull-request'].steps ?? [];
    expect(pr[runIndex(pr, 'ci.mjs pr')].run).toContain('--diff "$RUNNER_TEMP/pr.diff"');
    const nightly = wf.jobs['nightly'].steps ?? [];
    expect(nightly[runIndex(nightly, 'nx run')].run).toBe('npx nx run "$PROJECT:mutate"');
  });

  it('pins every action to a commit SHA', () => {
    for (const job of Object.values(wf.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
      }
    }
  });
});
