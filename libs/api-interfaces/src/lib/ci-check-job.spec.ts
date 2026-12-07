/**
 * #651: `check` is the one context `main`'s branch rule requires.
 *
 * A repo-tooling invariant that lives here for the same reason as
 * ci-toolchain-pin.spec.ts: api-interfaces runs in CI's lint-and-test matrix.
 *
 * `check` needs every other ci.yml job and fails when any of them failed or was
 * cancelled; a skipped job counts as passing. A job missing from its `needs`
 * would never block a merge, so a new or renamed job fails this spec until it
 * is added there.
 *
 * Reads .github/staged-workflows/ci.yml while one exists (the next version of
 * ci.yml, before agent-install-workflows.yml moves it), else the installed one.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

const REPO_ROOT = path.resolve(__dirname, '../../../../');
const STAGED = '.github/staged-workflows/ci.yml';
const INSTALLED = '.github/workflows/ci.yml';

interface Step {
  name?: string;
  if?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
}
interface Job {
  if?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  'timeout-minutes'?: number;
  steps?: Step[];
}
interface Workflow {
  jobs: Record<string, Job>;
}

const file = [STAGED, INSTALLED].find(p => fs.existsSync(path.join(REPO_ROOT, p))) ?? INSTALLED;
const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
const ci = yaml.load(text) as Workflow;
const check = ci.jobs['check'];
const needs = (j: Job | undefined) =>
  j?.needs === undefined ? [] : ([] as string[]).concat(j.needs);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const jobLabel = (id: string, job: unknown): string => {
  if (!isRecord(job)) return id;
  const name = job['name'];
  return typeof name === 'string' ? name : id;
};
const compact = (s: string | undefined) => (s ?? '').replace(/\s+/g, '');

describe('#651: ci.yml check job', () => {
  // The branch rule requires the context `check` from any workflow. A job of that
  // name in another workflow passing satisfied it while ci.yml's check was red,
  // and #752 merged with a staged workflow left uninstalled.
  it('is the only job reporting the context check', () => {
    const dir = path.join(REPO_ROOT, '.github/workflows');
    const offenders = fs
      .readdirSync(dir)
      .filter(f => /\.ya?ml$/.test(f) && f !== 'ci.yml')
      .flatMap(f => {
        const wf: unknown = yaml.load(fs.readFileSync(path.join(dir, f), 'utf8'));
        const jobs = isRecord(wf) && isRecord(wf['jobs']) ? wf['jobs'] : {};
        return Object.entries(jobs)
          .filter(([id, job]) => jobLabel(id, job) === 'check')
          .map(([id]) => `${f}: ${id}`);
      });
    expect(offenders).toEqual([]);
  });

  it('exists', () => {
    expect(check).toBeDefined();
  });

  it('needs every other job in ci.yml', () => {
    const others = Object.keys(ci.jobs).filter(name => name !== 'check');
    expect([...needs(check)].sort()).toEqual([...others].sort());
  });

  it('is the last job and nothing needs it', () => {
    const names = Object.keys(ci.jobs);
    expect(names[names.length - 1]).toBe('check');
    for (const [name, job] of Object.entries(ci.jobs)) {
      expect({ name, needsCheck: needs(job).includes('check') }).toEqual({
        name,
        needsCheck: false,
      });
    }
  });

  it('runs even when a needed job failed, was cancelled or was skipped', () => {
    expect(compact(check?.if)).toBe('always()');
  });

  it('fails when any needed job failed or was cancelled, and passes when they succeeded or were skipped', () => {
    const steps = check?.steps ?? [];
    const fail = steps.find(s => /exit 1/.test(s.run ?? ''));
    expect(fail).toBeDefined();
    expect(compact(fail?.if)).toBe(
      "contains(needs.*.result,'failure')||contains(needs.*.result,'cancelled')"
    );
    // Only that step can fail the job: no other step exits non-zero by design.
    for (const s of steps.filter(s => s !== fail)) {
      expect(s.run ?? '').not.toMatch(/exit [1-9]/);
    }
  });

  it('holds no token permission and checks nothing out', () => {
    expect(check?.permissions).toEqual({});
    for (const s of check?.steps ?? []) {
      expect(s.uses ?? '').not.toMatch(/^actions\/checkout@/);
    }
  });

  it('carries the comment that says it is the required context', () => {
    expect(text).toContain(
      "# `check` is the one context `main`'s branch rule requires. Do not rename it; a new job goes in its `needs`."
    );
  });
});
