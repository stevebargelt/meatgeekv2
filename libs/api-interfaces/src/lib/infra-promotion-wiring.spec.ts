/**
 * #917, prod by promotion: with the repository variable INFRA_PROMOTION,
 * infra-deploy-prod.yml applies prod after each Agent promote run, and only the
 * commit agent-promote.yml last promoted (tools/promotion/api-to-promote.sh with
 * DEPLOYED_CONTEXT=prod-infra, tested by api-to-promote.test.sh). This reads the
 * wiring no script test sees: which job runs on which trigger and variable,
 * which commit is planned, that the gates run on the saved plan before its
 * apply, that no destroy is ever authorized, and which status is recorded.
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
  on?: Record<string, unknown>;
  jobs: Record<string, Job>;
}

function isWorkflow(v: unknown): v is Workflow {
  return typeof v === 'object' && v !== null && 'jobs' in v;
}
const LOADED: unknown = yaml.load(readWorkflow('infra-deploy-prod.yml'));
if (!isWorkflow(LOADED)) throw new Error('infra-deploy-prod.yml has no jobs');
const WF = LOADED;
const JOBS = WF.jobs;
const oneLine = (s: unknown) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
const SCRIPT = fs.readFileSync(
  path.resolve(__dirname, '../../../../tools/promotion/api-to-promote.sh'),
  'utf8'
);

describe('infra-deploy-prod.yml: the promoted commit, behind INFRA_PROMOTION (#917)', () => {
  const resolve = JOBS['resolve-promoted'];
  const promote = JOBS['promote-infra'];
  const steps = promote?.steps ?? [];
  const runOf = (name: string) => steps.find(s => s.name === name);
  const indexOf = (text: string) => steps.findIndex(s => (s.run ?? '').includes(text));

  it('runs after Agent promote, and by hand', () => {
    expect(WF.on?.['workflow_run']).toEqual({
      workflows: ['Agent promote'],
      types: ['completed'],
    });
    expect(Object.keys(WF.on ?? {})).toContain('workflow_dispatch');
    expect(Object.keys(WF.on ?? {})).not.toContain('push');
  });

  it('resolve-promoted runs only after Agent promote, with INFRA_PROMOTION, and picks by prod-infra', () => {
    expect(oneLine(resolve?.if)).toBe(
      "github.event_name == 'workflow_run' && github.event.workflow_run.name == 'Agent promote' && vars.INFRA_PROMOTION == 'true'"
    );
    expect(resolve?.environment).toBeUndefined();
    const pick = (resolve?.steps ?? []).find(s => s.id === 'pick');
    expect(pick?.run).toContain('bash tools/promotion/api-to-promote.sh');
    expect(pick?.env?.['DEPLOYED_CONTEXT']).toBe('prod-infra');
    expect(resolve?.outputs?.['sha']).toBe('${{ steps.pick.outputs.sha }}');
  });

  it('promote-infra plans exactly the picked commit against prod state, only when there is one', () => {
    expect(promote?.needs).toBe('resolve-promoted');
    expect(promote?.if).toBe("needs.resolve-promoted.outputs.sha != ''");
    expect(promote?.environment).toBe('production');
    const checkout = steps.find(s => (s.uses ?? '').startsWith('actions/checkout'));
    expect(checkout?.with?.['ref']).toBe('${{ needs.resolve-promoted.outputs.sha }}');
    expect(checkout?.with?.['persist-credentials']).toBe(false);
    const login = steps.find(s => (s.uses ?? '').startsWith('azure/login'));
    expect(login?.with?.['client-id']).toBe('${{ vars.AZURE_INFRA_APPLY_CLIENT_ID }}');
    expect(promote?.env?.['ARM_CLIENT_ID']).toBe('${{ vars.AZURE_INFRA_APPLY_CLIENT_ID }}');
    expect(steps.find(s => (s.run ?? '').includes('terraform init'))?.run).toContain(
      'environments/backend-prod.hcl'
    );
  });

  it('refuses empty prod state, then gates the saved plan, then applies exactly that plan', () => {
    const order = [
      'terraform state list',
      'plan -input=false -lock-timeout=5m -var-file=environments/prod.tfvars -out=tfplan.bin',
      'tf-plan-secret-inspection.sh tfplan.bin',
      'tf-plan-destroy-guard.sh tfplan.bin',
      'terraform apply -input=false -lock-timeout=5m -auto-approve tfplan.bin',
      'context=prod-infra',
    ].map(indexOf);
    expect(order.every(i => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The gates and the apply run only when every earlier step passed.
    for (const i of order.slice(0, 5)) expect(steps[i].if).toBeUndefined();
    expect(steps[order[0]].run).toContain('[ -z "$ADDRS" ]');
    // One apply, on the saved plan.
    const applies = steps.filter(s => /terraform\s+apply\b/.test(s.run ?? ''));
    expect(applies).toHaveLength(1);
  });

  it('never authorizes a destroy: any delete, replace or forget holds the commit for the owner', () => {
    const guard = runOf('Destroy circuit-breaker (fail-closed, on the saved plan)');
    expect(guard?.id).toBe('guard');
    expect(guard?.env?.['TF_DESTROY_GUARD_AUTHORIZED_CHANGES']).toBe('');
    expect(guard?.env?.['TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE']).toBe('');
    expect(promote?.env?.['TF_DESTROY_GUARD_AUTHORIZED_CHANGES']).toBeUndefined();
    expect(JSON.stringify(WF)).not.toContain('destroy-authorization');
  });

  it('runs the post-apply gates on prod', () => {
    expect(
      indexOf('terraform show -json | scripts/tf-plan-secret-inspection.sh -')
    ).toBeGreaterThan(indexOf('terraform apply'));
    expect(indexOf('-detailed-exitcode -var-file=environments/prod.tfvars')).toBeGreaterThan(
      indexOf('terraform apply')
    );
    expect(indexOf('scripts/assert-live-host-storage.sh --account-name "$SA"')).toBeGreaterThan(
      indexOf('terraform apply')
    );
  });

  it('records prod-infra whatever the outcome: success, error when a gate held it, else failure', () => {
    const record = runOf('Record prod-infra');
    expect(record?.if).toBe('always()');
    expect(record?.env?.['OUTCOME']).toBe('${{ job.status }}');
    expect(oneLine(record?.env?.['HELD'])).toBe(
      "${{ steps.existing.outcome == 'failure' || steps.secrets.outcome == 'failure' || steps.guard.outcome == 'failure' }}"
    );
    expect(record?.run).toContain('state=error');
    expect(promote?.env?.['SHA']).toBe('${{ needs.resolve-promoted.outputs.sha }}');
    expect(promote?.permissions?.['statuses']).toBe('write');
    // The script reads the same context and never retries a held (error) commit.
    expect(SCRIPT).toContain('if [ "$deployed" = error ]; then');
    expect(steps.map(s => s.id)).toEqual(expect.arrayContaining(['existing', 'secrets', 'guard']));
  });

  it('a held apply opens or updates one needs-owner issue', () => {
    const issue = runOf('Open or update the held prod apply issue');
    expect(oneLine(issue?.if)).toBe(
      "always() && (steps.existing.outcome == 'failure' || steps.secrets.outcome == 'failure' || steps.guard.outcome == 'failure')"
    );
    expect(issue?.run).toContain('--label needs-owner');
    expect(promote?.permissions?.['issues']).toBe('write');
  });
});
