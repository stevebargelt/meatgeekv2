/**
 * Regression guard for MG-21 (CORRECTIVE model — "Option A") — the prod deploy
 * workflows are hardened so a push to `main` can never directly trigger a prod
 * deploy; a deploy only happens *after* the CI/CD Pipeline goes green on that
 * push, and only for the commit that is still the current main tip.
 *
 * Like the MG-20 guard next door, this is a *repo-tooling* invariant rather than
 * an api-interfaces behavior test. It lives here because api-interfaces is a leaf
 * shared lib already wired into the CI `lint-and-test` matrix
 * (`project: ['api','web','api-interfaces']`), so the guard runs on
 * every CI push, not just locally.
 *
 * Packaging validity of the built Functions artifact is a *separate* concern and
 * is covered by apps/api/src/verify-func-package.spec.ts (the invariants of the
 * `verify-func-package.js` validator the deploy job runs). This file owns only
 * the workflow-YAML invariants; the two suites are intentionally non-duplicative.
 *
 * What it protects (the MG-21 corrective invariants):
 *   app-deploy-prod.yml — auto-deploy the API only after a green CI run:
 *     - trigger is `workflow_run` on ['CI/CD Pipeline', 'Agent promote',
 *       'Deploy Prod Infrastructure'] (the last two for promote-api, #917),
 *       types [completed] — and
 *       there is NO `push` trigger and NO `workflow_dispatch` (a push must not
 *       reach prod without first passing CI).
 *     - the deploy job's `if` requires ALL of: the CI run's conclusion=='success',
 *       event=='push', head_branch=='main', AND vars.PROD_DEPLOY_ENABLED=='true'.
 *     - checkout pins `ref: github.event.workflow_run.head_sha` (the exact CI'd
 *       commit) rather than the default ref.
 *     - a stale-SHA guard step compares the CI'd head_sha to the current main tip
 *       and every subsequent (deploy) step is gated on its `fresh` output.
 *     - there is NO credential-guard job; `environment: production` appears ONLY
 *       on the deploy jobs (deploy-api, promote-api), nowhere else.
 *     - those two jobs share the job-level concurrency group
 *       app-deploy-prod-production (cancel-in-progress false); the workflow has
 *       none, so a run whose jobs all skip never cancels a pending deploy (#917).
 *     - Azure Functions Core Tools is pinned to an explicit version (never @latest).
 *   infra-deploy-prod.yml — the dispatch path is plan-only:
 *     - has `workflow_dispatch`, NO `push` trigger, and NO live `terraform apply`
 *       outside promote-infra (the greenfield apply is the operator's out-of-band
 *       MG-24 acceptance step, behind the azurerm remote-state backend).
 *       promote-infra (#917, behind INFRA_PROMOTION) is infra-promotion-wiring.spec.ts's.
 *     - deploy-infra and promote-infra share the job-level concurrency group
 *       infra-deploy-prod-production (cancel-in-progress false); the workflow
 *       has none, so a run whose jobs all skip never cancels a pending run (#917).
 *     - a credential guard derives has_creds from the OIDC identity vars
 *       (AZURE_CLIENT_ID / AZURE_TENANT_ID / AZURE_SUBSCRIPTION_ID), NOT the
 *       retired long-lived AZURE_CREDENTIALS_PROD service-principal secret.
 *   ci.yml — the deploy-prod job is gone, and its workflow name is `CI/CD
 *     Pipeline` so the `workflow_run` triggers actually resolve.
 *
 * MG-23 (automated dev GitOps reconciliation, CI-run) changes the ci.yml half of
 * this file, and the changes are security-bearing rather than cosmetic:
 *   - the dev deploy job is RETIRED. It was gated on a branch this trunk-based
 *     repo does not have, so it never ran.
 *   - the PR path is CREDENTIALLESS VALIDATION, not a live plan. As re-scoped on
 *     2026-07-27 there is no PR-reachable Azure identity at all: the single
 *     infrastructure job in this workflow binds no environment, is granted no
 *     OIDC token permission, and calls no azure/login. The earlier design ran a
 *     real plan against live dev state from a pull request and contained the
 *     resulting disclosure risk with a required-reviewer gate; deleting the
 *     identity closes it by construction instead.
 *   - the build-typescript artifact upload is REMOVED, not retained: it fed only
 *     the retired job, and nothing in the repo runs `download-artifact`.
 *   - the post-merge APPLY is not in this file at all. It lives in
 *     infra-apply-dev.yml under a different identity, in a different
 *     environment, and ci.yml must never bind that environment.
 *
 * MG-24 (OIDC + remote backend): the prod workflows authenticate to Azure via
 * a GitHub-Environment-scoped federated (OIDC) credential — `id-token: write`
 * permission + `azure/login` with a `client-id` — instead of a long-lived
 * AZURE_CREDENTIALS* service-principal secret, and bind the per-env azurerm
 * remote backend at init (`-backend-config=environments/backend-prod.hcl`).
 *
 * MG-24 corrective item 4 (two-identity separation): the single Azure identity is
 * split into two least-privilege ones, selected per job by which client-id the
 * login presents:
 *   - PLAN/read identity (`vars.AZURE_CLIENT_ID`): Reader + its env state
 *     container — used by the terraform-plan jobs (infra-deploy-prod plan,
 *     app-deploy-prod's `terraform output` read, ci.yml deploy-dev plan).
 *   - APP-DEPLOYMENT identity (`vars.AZURE_APP_DEPLOY_CLIENT_ID`): a scoped
 *     publish role on the Function App only — used by app-deploy-prod's
 *     func-publish login. A Reader cannot publish a Function App, so this guard
 *     fails if the publish login silently reverts to the plan identity. (The
 *     prod deploy identity + its role assignment land in MG-25.)
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { readWorkflow as readWorkflowText } from './workflow-file.testing';

const REPO_ROOT = path.resolve(__dirname, '../../../../');

interface WfStep {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, unknown>;
  with?: Record<string, unknown>;
}
interface WfJob {
  needs?: string | string[];
  if?: string;
  environment?: string;
  permissions?: Record<string, unknown>;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  outputs?: Record<string, unknown>;
  steps?: WfStep[];
}
interface Workflow {
  // `on:` is a string key under the YAML 1.2 core schema js-yaml v4 uses by
  // default, but guard against the YAML 1.1 boolean-`on` reading just in case.
  on?: unknown;
  name?: string;
  env?: Record<string, unknown>;
  permissions?: Record<string, unknown>;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  jobs?: Record<string, WfJob>;
  [k: string]: unknown;
}

function rawWorkflow(file: string): string {
  return readWorkflowText(file);
}

function readWorkflow(file: string): Workflow {
  return yaml.load(rawWorkflow(file)) as Workflow;
}

/** The parsed `on:` mapping, tolerating a stray boolean-`true` key. */
function triggers(wf: Workflow): Record<string, unknown> {
  const on = (wf.on ?? (wf as Record<string, unknown>)[String(true)]) as unknown;
  return (on ?? {}) as Record<string, unknown>;
}

/**
 * MG-24 OIDC posture: the infra guard gates on the presence of the OIDC identity
 * VARIABLES (AZURE_CLIENT_ID / AZURE_TENANT_ID / AZURE_SUBSCRIPTION_ID), not the
 * retired long-lived AZURE_CREDENTIALS_PROD service-principal secret. Asserting
 * only that a deploy job references `needs.guard.outputs.has_creds` is not enough
 * — a guard hardcoded to emit `has_creds=true` would satisfy that yet still let
 * OIDC-unconfigured runs reach `azure/login`. So we verify the guard actually
 * READS the OIDC vars and DERIVES has_creds from their (non-)emptiness. As a
 * belt-and-braces check, the retired secret must not reappear anywhere.
 */
function assertGuardDerivesCredsFromOidcVars(wf: Workflow, raw: string): void {
  const jobs = wf.jobs ?? {};
  const guard = jobs['guard'];
  expect(guard).toBeDefined();

  // (1) has_creds is wired to a check step's output, not a literal in the map.
  const output = String((guard?.outputs ?? {})['has_creds'] ?? '');
  const idMatch = output.match(/steps\.([A-Za-z0-9_-]+)\.outputs\.has_creds/);
  expect(idMatch).toBeTruthy();
  const checkId = idMatch?.[1];

  // (2) that check step exists.
  const check = (guard?.steps ?? []).find(s => s.id === checkId);
  expect(check).toBeDefined();

  // (3) the step exposes the three OIDC vars — each via an env binding whose
  //     value references `vars.AZURE_*`. Collect the env var NAMES bound to them.
  const oidcSources = ['AZURE_CLIENT_ID', 'AZURE_TENANT_ID', 'AZURE_SUBSCRIPTION_ID'];
  const boundVars: string[] = [];
  for (const src of oidcSources) {
    const entry = Object.entries(check?.env ?? {}).find(([, v]) =>
      new RegExp(`vars\\.${src}\\b`).test(String(v))
    );
    expect(entry).toBeDefined(); // each OIDC var must be wired into the check step
    if (entry) boundVars.push(entry[0]);
  }

  // (4) has_creds is DERIVED from those vars, not hardcoded. The run must set
  //     has_creds on BOTH branches and test each bound var for (non-)emptiness —
  //     a guard hardcoded to `has_creds=true` fails these.
  const run = String(check?.run ?? '');
  expect(run).toMatch(/has_creds\s*=\s*true/);
  expect(run).toMatch(/has_creds\s*=\s*false/);
  for (const v of boundVars) {
    expect(run).toMatch(new RegExp(`-n\\s+"?\\$\\{?${v}\\b`));
  }

  // (5) the retired long-lived SP secret must NOT appear anywhere in the file.
  expect(raw).not.toMatch(/secrets\.AZURE_CREDENTIALS_PROD/);
}

/**
 * Assert a workflow authenticates to Azure via OIDC (federated) not a secret,
 * and that every azure/login step presents the EXPECTED client-id variable.
 *
 * MG-24 item 4 splits the single identity into two least-privilege ones:
 *   - the PLAN/read identity  (`vars.AZURE_CLIENT_ID`): Reader + its env state
 *     container — used by the terraform-plan jobs.
 *   - the APP-DEPLOYMENT identity (`vars.AZURE_APP_DEPLOY_CLIENT_ID`): a scoped
 *     publish role on the Function App only — used by the func-publish job. A
 *     Reader cannot publish a Function App, so the publish login must NOT fall
 *     back to the plan identity.
 * `expectedClientVar` names which identity the workflow's login(s) must use.
 * Because `AZURE_CLIENT_ID` is a suffix of `AZURE_APP_DEPLOY_CLIENT_ID`, the
 * `vars.<name>\b` anchoring means the plan-identity pattern never spuriously
 * matches the deploy identity (the char before `AZURE_CLIENT_ID` differs), and
 * vice-versa — so requiring one and rejecting the other is unambiguous.
 */
function assertUsesOidcLogin(
  wf: Workflow,
  raw: string,
  expectedClientVar: 'AZURE_CLIENT_ID' | 'AZURE_APP_DEPLOY_CLIENT_ID' = 'AZURE_CLIENT_ID'
): void {
  // Every azure/login step uses a client-id (OIDC), never a `creds:` secret.
  const loginSteps: WfStep[] = [];
  for (const job of Object.values(wf.jobs ?? {})) {
    const jobLogins = (job.steps ?? []).filter(
      s => typeof s.uses === 'string' && s.uses.startsWith('azure/login')
    );
    // `id-token: write` is required for azure/login to mint the federated token:
    // the job's own permissions when it has them (they replace the workflow's), else the workflow's.
    if (jobLogins.length > 0) {
      const perms = job.permissions ?? wf.permissions ?? {};
      expect(String(perms['id-token'] ?? '')).toBe('write');
    }
    loginSteps.push(...jobLogins);
  }
  expect(loginSteps.length).toBeGreaterThan(0);
  // The identity this workflow's login(s) must NOT use — the OTHER of the two.
  const forbiddenClientVar =
    expectedClientVar === 'AZURE_CLIENT_ID' ? 'AZURE_APP_DEPLOY_CLIENT_ID' : 'AZURE_CLIENT_ID';
  for (const s of loginSteps) {
    const w = s.with ?? {};
    const clientId = String(w['client-id'] ?? '');
    expect(clientId).toMatch(new RegExp(`vars\\.${expectedClientVar}\\b`));
    // A silent revert to the wrong identity (e.g. publish falling back to the
    // Reader/plan identity, which cannot publish) must fail this guard.
    expect(clientId).not.toMatch(new RegExp(`vars\\.${forbiddenClientVar}\\b`));
    expect(w).not.toHaveProperty('creds'); // no long-lived SP secret
  }
  // No retired prod SP secret anywhere in the file.
  expect(raw).not.toMatch(/secrets\.AZURE_CREDENTIALS_PROD/);
}

describe('MG-21: prod deploy split (corrective / Option A)', () => {
  describe('app-deploy-prod.yml (auto API deploy, gated on a green CI run)', () => {
    const wf = readWorkflow('app-deploy-prod.yml');
    const raw = rawWorkflow('app-deploy-prod.yml');
    const on = triggers(wf);
    const jobs = wf.jobs ?? {};
    const deploy = jobs['deploy-api'];
    const steps = deploy?.steps ?? [];

    it('triggers on workflow_run of "CI/CD Pipeline", "Agent promote" or "Deploy Prod Infrastructure" (completed) only', () => {
      expect(Object.keys(on)).toContain('workflow_run');
      const workflowRun = (on['workflow_run'] ?? {}) as {
        workflows?: string[];
        types?: string[];
      };
      // Agent promote and Deploy Prod Infrastructure: promote-api, with
      // API_PROMOTION (#917; api-promotion-wiring.spec.ts).
      expect(workflowRun.workflows).toEqual([
        'CI/CD Pipeline',
        'Agent promote',
        'Deploy Prod Infrastructure',
      ]);
      expect(workflowRun.types).toEqual(['completed']);
    });

    it('has NO push trigger and NO workflow_dispatch (a push cannot reach prod directly)', () => {
      expect(Object.keys(on)).not.toContain('push');
      expect(Object.keys(on)).not.toContain('workflow_dispatch');
    });

    it('deploy job gate requires success + push + main + PROD_DEPLOY_ENABLED (all AND-ed)', () => {
      expect(deploy).toBeDefined();
      const cond = String(deploy?.if ?? '').replace(/\s+/g, ' ');
      expect(cond).toMatch(/github\.event\.workflow_run\.conclusion\s*==\s*'success'/);
      expect(cond).toMatch(/github\.event\.workflow_run\.event\s*==\s*'push'/);
      expect(cond).toMatch(/github\.event\.workflow_run\.head_branch\s*==\s*'main'/);
      expect(cond).toMatch(/vars\.PROD_DEPLOY_ENABLED\s*==\s*'true'/);
      // All four are required conjuncts — no `||` may weaken the gate.
      expect(cond).not.toContain('||');
    });

    it('checkout pins ref to the CI-run head_sha (not the default ref)', () => {
      const checkout = steps.find(
        s => typeof s.uses === 'string' && s.uses.startsWith('actions/checkout')
      );
      expect(checkout).toBeDefined();
      expect(String((checkout?.with ?? {})['ref'] ?? '')).toMatch(
        /github\.event\.workflow_run\.head_sha/
      );
    });

    it('has a stale-SHA guard step, and every later (deploy) step is gated on its fresh output', () => {
      // The guard is the step that compares the CI'd SHA to the current main tip
      // and emits fresh=true|false.
      const guardStep = steps.find(
        s =>
          /fresh\s*=\s*true/.test(String(s.run ?? '')) &&
          /fresh\s*=\s*false/.test(String(s.run ?? ''))
      );
      expect(guardStep).toBeDefined();
      const freshId = guardStep?.id;
      expect(freshId).toBeTruthy();

      // It must actually read the CI'd head_sha and fetch the current main tip —
      // otherwise it isn't comparing the two SHAs at all.
      const guardText = `${Object.values(guardStep?.env ?? {})
        .map(String)
        .join('\n')}\n${String(guardStep?.run ?? '')}`;
      expect(guardText).toMatch(/github\.event\.workflow_run\.head_sha/);
      expect(guardText).toMatch(/\bmain\b/);

      // Every step after the guard (checkout, build, verify, login, deploy) is
      // gated on fresh == 'true' so a superseded commit is skipped, not deployed.
      const guardIdx = steps.indexOf(guardStep as WfStep);
      const laterSteps = steps.slice(guardIdx + 1);
      expect(laterSteps.length).toBeGreaterThan(0);
      const freshGate = new RegExp(`steps\\.${freshId}\\.outputs\\.fresh\\s*==\\s*'true'`);
      for (const s of laterSteps) {
        expect(String(s.if ?? '')).toMatch(freshGate);
      }

      // ...and the actual deploy step is one of them.
      const deployStep = laterSteps.find(s => /nx deploy api/.test(String(s.run ?? '')));
      expect(deployStep).toBeDefined();
    });

    it('re-verifies freshness immediately before the deploy step (closes the build-window TOCTOU)', () => {
      // The early guard alone is a TOCTOU hole: main can advance during the
      // multi-minute build, yet the deploy of the now-superseded commit still
      // proceeds because the single check already passed. The authoritative gate
      // must be a SECOND freshness re-check that runs AFTER the build steps and
      // immediately BEFORE the deploy, so the check-to-deploy window is
      // milliseconds, not minutes.
      const deployIdx = steps.findIndex(s => /nx deploy api/.test(String(s.run ?? '')));
      expect(deployIdx).toBeGreaterThan(-1);
      const deployStep = steps[deployIdx];

      // There are (at least) two freshness-compare steps — one early, one late.
      const freshnessSteps = steps.filter(
        s =>
          /fresh\s*=\s*true/.test(String(s.run ?? '')) &&
          /fresh\s*=\s*false/.test(String(s.run ?? ''))
      );
      expect(freshnessSteps.length).toBeGreaterThanOrEqual(2);

      // The final re-check is the freshness step nearest the deploy (and before it).
      const finalGuard = freshnessSteps
        .filter(s => steps.indexOf(s) < deployIdx)
        .sort((a, b) => steps.indexOf(b) - steps.indexOf(a))[0];
      expect(finalGuard).toBeDefined();
      const finalGuardIdx = steps.indexOf(finalGuard);
      const finalFreshId = finalGuard.id;
      expect(finalFreshId).toBeTruthy();

      // It must genuinely re-query the current main tip and compare to the CI'd SHA.
      const finalText = `${Object.values(finalGuard.env ?? {})
        .map(String)
        .join('\n')}\n${String(finalGuard.run ?? '')}`;
      expect(finalText).toMatch(/github\.event\.workflow_run\.head_sha/);
      expect(finalText).toMatch(/\bmain\b/);

      // It runs AFTER the build steps (npm ci / nx build), not at job start.
      const buildIdx = steps.findIndex(s => /nx build api/.test(String(s.run ?? '')));
      expect(buildIdx).toBeGreaterThan(-1);
      expect(finalGuardIdx).toBeGreaterThan(buildIdx);

      // No build/deploy work runs between the final re-check and the deploy — the
      // re-check is the last step before the deploy, so the residual TOCTOU window
      // is only the deploy command's own execution.
      expect(finalGuardIdx).toBe(deployIdx - 1);

      // The deploy step is gated on THIS final re-check (the authoritative gate),
      // not merely on the initial job-start guard.
      const finalGate = new RegExp(`steps\\.${finalFreshId}\\.outputs\\.fresh\\s*==\\s*'true'`);
      expect(String(deployStep.if ?? '')).toMatch(finalGate);
    });

    it('has NO credential-guard job (no guard job, no has_creds output)', () => {
      expect(jobs).not.toHaveProperty('guard');
      for (const job of Object.values(jobs)) {
        expect(job.outputs ?? {}).not.toHaveProperty('has_creds');
      }
    });

    it('binds environment: production ONLY to the deploy jobs (deploy-api, promote-api), nowhere else', () => {
      const jobsWithEnv = Object.entries(jobs).filter(([, j]) => j.environment !== undefined);
      expect(jobsWithEnv.map(([name]) => name)).toEqual(['deploy-api', 'promote-api']);
      expect(deploy?.environment).toBe('production');
      expect(jobs['promote-api']?.environment).toBe('production');
      // Belt-and-braces against a stray environment: line anywhere in the file.
      const envLines = raw.match(/^\s*environment:\s*production\b/gm) ?? [];
      expect(envLines.length).toBe(2);
    });

    it('pins Azure Functions Core Tools to a concrete version (never @latest)', () => {
      const version = String((wf.env ?? {})['FUNC_CORE_TOOLS_VERSION'] ?? '');
      expect(version).toMatch(/^\d+\.\d+/); // e.g. 4.12.1 — a real version, not a tag
      expect(version).not.toBe('latest');

      const pinStep = steps.find(s => /azure-functions-core-tools@/.test(String(s.run ?? '')));
      expect(pinStep).toBeDefined();
      const pinRun = String(pinStep?.run ?? '');
      expect(pinRun).not.toMatch(/azure-functions-core-tools@latest\b/);
      // The install references the pinned version — either the env var or a literal.
      expect(pinRun).toMatch(
        /azure-functions-core-tools@(\$\{\{\s*env\.FUNC_CORE_TOOLS_VERSION\s*\}\}|\d+\.\d+)/
      );
    });

    it('never cancels an in-flight app deploy, and a run whose jobs skip never cancels a pending one', () => {
      // #917: Agent promote starts this workflow hourly and on every issue comment. A
      // workflow-level group keeps one pending run, so such a run (all jobs skipped)
      // would replace a pending CI run and drop its deploy. Only the deploy jobs queue.
      expect(wf.concurrency).toBeUndefined();
      for (const name of ['deploy-api', 'promote-api']) {
        expect(jobs[name]?.concurrency).toEqual({
          group: 'app-deploy-prod-production',
          'cancel-in-progress': false,
        });
      }
      expect(jobs['resolve-promoted']?.concurrency).toBeUndefined();
    });

    it('func-publish authenticates via the OIDC APP-DEPLOYMENT identity (AZURE_APP_DEPLOY_CLIENT_ID), not the plan/Reader identity', () => {
      // MG-24 item 4: a Function App publish is a data-plane action the plan/read
      // identity (Reader) cannot perform. The publish login MUST use the separate
      // least-privilege app-deployment identity, and must NOT silently revert to
      // the plan identity (AZURE_CLIENT_ID) — that regression is what this guards.
      assertUsesOidcLogin(wf, raw, 'AZURE_APP_DEPLOY_CLIENT_ID');
    });

    it('binds the per-env azurerm remote backend at init (prod state key)', () => {
      // MG-24: the Function App name is resolved from the remote-backed prod
      // state, so init pins the isolated prod backend config.
      expect(raw).toMatch(/-backend-config=environments\/backend-prod\.hcl/);
    });
  });

  describe('infra-deploy-prod.yml (manual/recovery, plan-only)', () => {
    const full = readWorkflow('infra-deploy-prod.yml');
    // The dispatch path. promote-infra and resolve-promoted, the promotion path
    // behind INFRA_PROMOTION (#917), are infra-promotion-wiring.spec.ts's.
    const { guard, 'deploy-infra': deployInfra } = full.jobs ?? {};
    const wf: Workflow = { ...full, jobs: { guard, 'deploy-infra': deployInfra } };
    const raw = yaml.dump(wf);
    const on = triggers(full);

    it('is manual-only: has workflow_dispatch and NO push trigger', () => {
      expect(Object.keys(on)).toContain('workflow_dispatch');
      // A push trigger here is the exact footgun MG-21 avoids until MG-24 wires
      // a terraform remote backend.
      expect(Object.keys(on)).not.toContain('push');
    });

    it('the dispatch path is plan-only: NO live `terraform apply` step (greenfield apply is operator-run)', () => {
      expect(guard?.if).toBe("github.event_name == 'workflow_dispatch'");
      expect(Object.keys(full.jobs ?? {}).sort()).toEqual(
        ['deploy-infra', 'guard', 'promote-infra', 'resolve-promoted'].sort()
      );
      const jobs = wf.jobs ?? {};
      const hasApplyStep = Object.values(jobs).some(job =>
        (job.steps ?? []).some(s => /terraform\s+apply\b/.test(String(s.run ?? '')))
      );
      expect(hasApplyStep).toBe(false);
      // Raw-text backstop: no apply hiding in a live command. Comment lines are
      // stripped first so a prose note like "no `terraform apply` here" (which
      // legitimately contains the phrase) does not trip the guard.
      const liveText = raw
        .split('\n')
        .filter(line => !/^\s*#/.test(line))
        .join('\n');
      expect(liveText).not.toMatch(/terraform\s+apply\b/);
    });

    it('never cancels an in-flight infra run', () => {
      // Job-level, as in app-deploy-prod.yml: every Agent promote run starts
      // this workflow (#917), and a workflow-level group would let a run whose
      // jobs all skip cancel a pending plan or apply.
      expect(full.concurrency).toBeUndefined();
      for (const job of [deployInfra, full.jobs?.['promote-infra']]) {
        expect(job?.concurrency).toEqual({
          group: 'infra-deploy-prod-production',
          'cancel-in-progress': false,
        });
      }
    });

    it('plan authenticates via the OIDC PLAN/read identity (AZURE_CLIENT_ID), not the app-deployment identity', () => {
      // MG-24 item 4: this workflow is plan-only, so its login uses the plan/read
      // identity (Reader + state container). It must NOT borrow the scoped
      // app-deployment identity (AZURE_APP_DEPLOY_CLIENT_ID) — that identity is
      // for publish only, and mislabelling plan identities as deploy identities
      // is exactly the confusion item 4 corrects.
      assertUsesOidcLogin(wf, raw, 'AZURE_CLIENT_ID');
    });

    it('binds the per-env azurerm remote backend at init (prod state key)', () => {
      // MG-24: plan runs against the remote backend for prod's ISOLATED state.
      expect(raw).toMatch(/-backend-config=environments\/backend-prod\.hcl/);
    });

    it('guard derives has_creds from the OIDC identity vars (not a stored secret, not hardcoded)', () => {
      assertGuardDerivesCredsFromOidcVars(wf, raw);
    });

    it('gates the deploy job on the guard credential check', () => {
      const jobs = wf.jobs ?? {};
      const gated = Object.values(jobs).filter(
        j => typeof j.if === 'string' && /needs\.guard\.outputs\.has_creds\s*==\s*'true'/.test(j.if)
      );
      expect(gated.length).toBeGreaterThanOrEqual(1);
      for (const j of gated) {
        const needs = Array.isArray(j.needs) ? j.needs : [j.needs];
        expect(needs).toContain('guard');
      }
    });
  });

  describe('ci.yml (deploy-prod split out by MG-21; the PR path made credentialless by MG-23)', () => {
    const wf = readWorkflow('ci.yml');
    const raw = rawWorkflow('ci.yml');
    const jobs = wf.jobs ?? {};

    it('is named "CI/CD Pipeline" so the workflow_run triggers resolve', () => {
      // BOTH app-deploy-prod.yml and MG-23's infra-apply-dev.yml key their
      // `workflow_run` trigger off this exact name. Renaming this workflow
      // silently stops the automatic dev apply from ever firing.
      expect(wf.name).toBe('CI/CD Pipeline');
    });

    it('no longer contains a deploy-prod job', () => {
      expect(jobs).not.toHaveProperty('deploy-prod');
    });

    it('contains none of the retired dev infrastructure jobs', () => {
      // `deploy-dev` was gated on a branch this trunk-based repo does not have.
      // `infra-plan-dev` (the live PR plan) and `detect_infra_changes` (which
      // existed only to decide whether that plan ran) were both removed by the
      // 2026-07-27 re-scope along with the identity they depended on.
      // `validate-infrastructure` is the single, credentialless replacement.
      for (const retired of ['deploy-dev', 'infra-plan-dev', 'detect_infra_changes']) {
        expect(jobs).not.toHaveProperty(retired);
      }
      expect(Object.keys(jobs)).toContain('validate-infrastructure');
    });

    // The SHA-pin invariant that used to live here targeted `infra-plan-dev` and
    // `detect_infra_changes`; both jobs are gone. It is NOT dropped — it now
    // lives where the credentials actually are, in infra-apply-dev.spec.ts
    // ("SHA-pins every `uses:` (40-hex)"), which guards the one workflow that
    // holds an Azure identity. The credentialless validation job is deliberately
    // NOT newly pinned here: pinning a job that can mint no token is
    // supply-chain hardening of a different scope (MG-39), not this ticket.
    it('is trunk-based: both branch lists name main only', () => {
      const on = triggers(wf);
      const push = (on['push'] ?? {}) as { branches?: string[] };
      const pr = (on['pull_request'] ?? {}) as { branches?: string[] };
      // The `push` list is load-bearing under MG-23: a green run on a listed
      // branch is what triggers the automatic dev infrastructure apply.
      expect(push.branches).toEqual(['main']);
      expect(pr.branches).toEqual(['main']);
    });

    it('no longer uploads the TypeScript build artifact (it fed only the retired dev deploy job)', () => {
      // Verified before removal: nothing in the repo runs `download-artifact`.
      // build-go's upload is deliberately retained (MG-36 territory), so assert
      // specifically that the build-typescript job has no upload step rather than
      // that the file has none.
      const tsUploads = (jobs['build-typescript']?.steps ?? []).filter(
        s => typeof s.uses === 'string' && s.uses.startsWith('actions/upload-artifact')
      );
      expect(tsUploads).toEqual([]);
      expect(raw).not.toMatch(/download-artifact/);
    });

    it('ci.yml binds NO GitHub Environment while prod still binds production', () => {
      // REPLACES "dev and prod bind SEPARATE environments". Separation is no
      // longer the invariant — ABSENCE is. ci.yml is the PR-reachable workflow
      // and it binds nothing at all, so there is no environment whose protection
      // rules could be misconfigured and no identity it could assume.
      const ciEnvs = Object.values(jobs)
        .map(j => j.environment)
        .filter(Boolean);
      expect(ciEnvs).toEqual([]);

      const prodInfra = readWorkflow('infra-deploy-prod.yml');
      const prodEnvs = Object.values(prodInfra.jobs ?? {})
        .map(j => j.environment)
        .filter(Boolean);
      expect(prodEnvs).toContain('production');
      expect(prodEnvs).not.toContain('development');
    });

    it('the PR infrastructure job is CREDENTIALLESS and proves it at runtime', () => {
      // The positive counterpart to all the deleted plan-job assertions. Each
      // clause below independently prevents an Azure token from existing in this
      // workflow; together they mean restoring the credential path takes a
      // visible, multi-line change rather than a one-line edit.
      expect(raw).not.toMatch(/azure\/login/);
      expect(raw).not.toMatch(/secrets\.AZURE_/);
      expect(raw).not.toMatch(/id-token/);
      expect((wf.permissions ?? {})['id-token']).toBeUndefined();

      const infraJob = jobs['validate-infrastructure'];
      expect(infraJob).toBeDefined();
      expect((infraJob?.permissions ?? {})['id-token']).toBeUndefined();
      // Least privilege, declared explicitly rather than inherited from a repo
      // setting that is invisible in this diff.
      expect(infraJob?.permissions).toEqual({ contents: 'read' });

      // assert-credentialless.sh runs BEFORE any terraform step, so a credential
      // is caught before anything exists that could use one.
      const steps = infraJob?.steps ?? [];
      const guardIdx = steps.findIndex(st =>
        /assert-credentialless\.sh/.test(String(st.run ?? ''))
      );
      const firstTfIdx = steps.findIndex(st => /\bterraform\s/.test(String(st.run ?? '')));
      expect(guardIdx).toBeGreaterThan(-1);
      expect(firstTfIdx).toBeGreaterThan(-1);
      expect(guardIdx).toBeLessThan(firstTfIdx);
    });
  });
});
