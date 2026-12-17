/**
 * #917, prod by promotion: with the repository variable API_PROMOTION,
 * app-deploy-prod.yml stops deploying main after green CI (deploy-api skips)
 * and, after each Agent promote run, deploys the commit agent-promote.yml last
 * promoted (tools/promotion/api-to-promote.sh, tested by api-to-promote.test.sh)
 * and records `prod-api` on it. This reads the wiring no script test sees:
 * which job runs on which trigger and variable, which commit is built, and
 * that the status the script reads is the one the job writes.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { readWorkflow } from './workflow-file.testing';

interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
}
interface Job {
  if?: string;
  needs?: string | string[];
  environment?: string;
  permissions?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  env?: Record<string, unknown>;
  steps?: Step[];
}
interface Workflow {
  jobs: Record<string, Job>;
}

function isWorkflow(v: unknown): v is Workflow {
  return typeof v === 'object' && v !== null && 'jobs' in v;
}
const LOADED: unknown = yaml.load(readWorkflow('app-deploy-prod.yml'));
if (!isWorkflow(LOADED)) throw new Error('app-deploy-prod.yml has no jobs');
const JOBS = LOADED.jobs;
const oneLine = (s: unknown) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
const SCRIPT = fs.readFileSync(
  path.resolve(__dirname, '../../../../tools/promotion/api-to-promote.sh'),
  'utf8'
);

describe('app-deploy-prod.yml: the promoted commit, behind API_PROMOTION (#917)', () => {
  const resolve = JOBS['resolve-promoted'];
  const promote = JOBS['promote-api'];
  const steps = promote?.steps ?? [];

  it('deploy-api runs only on CI and only without API_PROMOTION', () => {
    const cond = oneLine(JOBS['deploy-api']?.if);
    expect(cond).toContain("github.event.workflow_run.name == 'CI/CD Pipeline' &&");
    expect(cond).toContain("vars.API_PROMOTION != 'true' &&");
  });

  it('resolve-promoted runs only after Agent promote or Deploy Prod Infrastructure, with API_PROMOTION and PROD_DEPLOY_ENABLED', () => {
    expect(oneLine(resolve?.if)).toBe(
      "(github.event.workflow_run.name == 'Agent promote' || github.event.workflow_run.name == 'Deploy Prod Infrastructure') && vars.API_PROMOTION == 'true' && vars.PROD_DEPLOY_ENABLED == 'true'"
    );
    expect(resolve?.environment).toBeUndefined();
    const pick = (resolve?.steps ?? []).find(s => s.id === 'pick');
    expect(pick?.run).toContain('bash tools/promotion/api-to-promote.sh');
    expect(resolve?.outputs?.['sha']).toBe('${{ steps.pick.outputs.sha }}');
  });

  it('with INFRA_PROMOTION the API waits for prod-infra, the status infra-deploy-prod.yml records', () => {
    const pick = (resolve?.steps ?? []).find(s => s.id === 'pick');
    expect(pick?.env?.['REQUIRE_CONTEXT']).toBe(
      "${{ vars.INFRA_PROMOTION == 'true' && 'prod-infra' || '' }}"
    );
    expect(pick?.env?.['DEPLOYED_CONTEXT']).toBeUndefined(); // the script's default, prod-api
    expect(SCRIPT).toContain('DEPLOYED_CONTEXT="${DEPLOYED_CONTEXT:-prod-api}"');
    expect(SCRIPT).toContain('newest "$sha" "$REQUIRE_CONTEXT"');
    expect(readWorkflow('infra-deploy-prod.yml')).toContain('context=prod-infra');
  });

  it('promote-api builds and deploys exactly the picked commit, only when there is one', () => {
    expect(promote?.needs).toBe('resolve-promoted');
    expect(promote?.if).toBe("needs.resolve-promoted.outputs.sha != ''");
    const checkout = steps.find(s => (s.uses ?? '').startsWith('actions/checkout'));
    expect(checkout?.with?.['ref']).toBe('${{ needs.resolve-promoted.outputs.sha }}');
    const order = [
      'nx build api',
      'verify-func-package.js',
      'nx deploy api',
      'context=prod-api',
    ].map(text => steps.findIndex(s => (s.run ?? '').includes(text)));
    expect(order.every(i => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(steps.findIndex(s => s === checkout)).toBeLessThan(order[0]);
  });

  it('records prod-api, the status the script reads, whatever the outcome', () => {
    const record = steps.find(s => (s.run ?? '').includes('context=prod-api'));
    expect(record?.if).toBe('always()');
    expect(record?.env?.['OUTCOME']).toBe('${{ job.status }}');
    expect(promote?.env?.['SHA']).toBe('${{ needs.resolve-promoted.outputs.sha }}');
    expect(promote?.permissions?.['statuses']).toBe('write');
    expect(SCRIPT).toContain('newest "$sha" "$DEPLOYED_CONTEXT"');
    expect(SCRIPT).toContain('newest "$sha" prod-promoted');
    expect(SCRIPT).toContain('newest "$sha" dev-proven');
  });
});
