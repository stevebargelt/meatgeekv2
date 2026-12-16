/**
 * #932: Deploy Dev App's live browser proof warms the API it just published
 * before a browser starts. The warm-up itself (apps/ios/scripts/api-warm.mjs)
 * and the proof's global setup that runs it have their own tests; this reads
 * the wiring no unit test sees: the proof step hands the setup the API's URL,
 * the same one the API acceptance suite calls.
 */
import * as yaml from 'js-yaml';
import { readWorkflow } from './workflow-file.testing';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

const WF: unknown = yaml.load(readWorkflow('app-deploy-dev.yml'));

/** The step of `job` whose `run` holds `command`; its `env`, or undefined. */
function envOfStepRunning(job: string, command: string): Obj | undefined {
  const jobs = isObj(WF) && isObj(WF['jobs']) ? WF['jobs'] : {};
  const steps = isObj(jobs[job]) ? jobs[job]['steps'] : undefined;
  const step = (Array.isArray(steps) ? steps : []).find(
    (s: unknown) => isObj(s) && typeof s['run'] === 'string' && s['run'].includes(command)
  );
  return isObj(step) && isObj(step['env']) ? step['env'] : undefined;
}

describe('app-deploy-dev.yml: the web proof warms the API first (#932)', () => {
  it("passes the web proof ACCEPTANCE_API_BASE_URL, the published API's URL", () => {
    const proof = envOfStepRunning('web-acceptance', 'npx nx e2e-live web-e2e');
    expect(proof?.['ACCEPTANCE_API_BASE_URL']).toBe(
      'https://${{ needs.deploy.outputs.hostname }}/api'
    );
  });

  it('the same URL the API acceptance suite calls', () => {
    const suite = envOfStepRunning('acceptance', 'api:acceptance');
    const proof = envOfStepRunning('web-acceptance', 'npx nx e2e-live web-e2e');
    expect(suite?.['ACCEPTANCE_BASE_URL']).toBeDefined();
    expect(proof?.['ACCEPTANCE_API_BASE_URL']).toBe(suite?.['ACCEPTANCE_BASE_URL']);
  });
});
