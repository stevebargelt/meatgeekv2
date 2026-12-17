/**
 * #917, prod by promotion: with the repository variable WEB_PROMOTION,
 * Deploy Dev App's web-acceptance points the staging host at this commit's
 * staged build (tools/vercel/stage-alias.sh, tested by stage-alias.test.sh) and
 * runs the live browser proof there; without it, the proof runs on production
 * as before. This reads the wiring no unit test sees: which step runs when, on
 * which host, and that the bypass secret reaches the job only with WEB_PROMOTION.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { readWorkflow } from './workflow-file.testing';

interface Step {
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, unknown>;
}
interface Workflow {
  env?: Record<string, unknown>;
  permissions?: Record<string, unknown>;
  jobs: Record<string, { 'timeout-minutes'?: number; steps?: Step[] }>;
}

function isWorkflow(v: unknown): v is Workflow {
  return typeof v === 'object' && v !== null && 'jobs' in v;
}
const LOADED: unknown = yaml.load(readWorkflow('app-deploy-dev.yml'));
if (!isWorkflow(LOADED)) throw new Error('app-deploy-dev.yml has no jobs');
const WF = LOADED;
const JOB = WF.jobs['web-acceptance'];
const STEPS = JOB?.steps ?? [];
const ALIAS = STEPS.findIndex(s => (s.run ?? '').includes('tools/vercel/stage-alias.sh'));
const PROOF = STEPS.findIndex(s => (s.run ?? '').includes('npx nx e2e-live web-e2e'));
const GATED_BYPASS =
  "${{ env.WEB_PROMOTION == 'true' && secrets.VERCEL_AUTOMATION_BYPASS_SECRET || '' }}";

describe('app-deploy-dev.yml web-acceptance: the staged build, behind WEB_PROMOTION (#917)', () => {
  it('reads WEB_PROMOTION as a true/false string, and names one staging host', () => {
    expect(WF.env?.['WEB_PROMOTION']).toBe("${{ vars.WEB_PROMOTION == 'true' }}");
    expect(WF.env?.['STAGING_HOST']).toBe('meatgeekv2-web-staging.vercel.app');
    expect(WF.permissions?.['statuses']).toBe('read');
  });

  it("points the staging host at this commit's staged build, only with WEB_PROMOTION, before the proof", () => {
    expect(ALIAS).toBeGreaterThanOrEqual(0);
    expect(ALIAS).toBeLessThan(PROOF);
    const step = STEPS[ALIAS];
    expect(step.if).toBe("env.WEB_PROMOTION == 'true'");
    expect(step.run?.trim()).toBe('bash tools/vercel/stage-alias.sh "$SHA"');
    expect(step.env?.['SHA']).toBe('${{ needs.deploy.outputs.sha }}');
    expect(step.env?.['STAGING_HOST']).toBeUndefined();
  });

  it('proves the staging host with WEB_PROMOTION, production without, and the same commit either way', () => {
    const env = STEPS[PROOF].env ?? {};
    expect(env['WEB_BASE_URL']).toBe(
      "${{ env.WEB_PROMOTION == 'true' && format('https://{0}', env.STAGING_HOST) || 'https://meatgeekv2-web.vercel.app' }}"
    );
    expect(env['WEB_STAGED_BUILD']).toBe('${{ env.WEB_PROMOTION }}');
    expect(env['EXPECTED_WEB_SHA']).toBe(STEPS[ALIAS].env?.['SHA']);
  });

  it('hands the bypass secret only to the proof and the leak check, and only with WEB_PROMOTION', () => {
    const holders = STEPS.filter(s =>
      Object.values(s.env ?? {}).some(v => String(v).includes('VERCEL_AUTOMATION_BYPASS_SECRET'))
    ).map(s => s.name);
    expect(holders).toEqual([
      STEPS[PROOF].name,
      "Check the proof's output and sign-in diagnostics for leaked secrets",
    ]);
    for (const step of STEPS) {
      const value = step.env?.['VERCEL_AUTOMATION_BYPASS_SECRET'];
      if (value !== undefined) expect(value).toBe(GATED_BYPASS);
    }
  });

  it("the leak check's TOTP windows reach back past the job's timeout", () => {
    const script = fs.readFileSync(
      path.resolve(__dirname, '../../../../.github/scripts/web-acceptance-leak-check.cjs'),
      'utf8'
    );
    const minutes = Number(/const WINDOW_BEFORE_S = (\d+) \* 60;/.exec(script)?.[1]);
    expect(JOB?.['timeout-minutes']).toBe(45);
    expect(minutes).toBeGreaterThan(JOB?.['timeout-minutes'] ?? Infinity);
  });
});
