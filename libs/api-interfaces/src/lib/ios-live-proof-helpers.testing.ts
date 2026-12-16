/**
 * #936: the helper scripts the live iOS proof runs, found from what runs them
 * rather than from a list, so a new helper fails the path specs until both
 * path lists (ios.yml's LIVE_PROOF_PATHS, ios-live-proof.yml's push.paths)
 * name it.
 *
 * A helper is an `apps/ios/scripts/<name>.mjs` (not under test/) that
 * run-live-proof.sh names on a line that is not a comment, or that a step of
 * ios-live-proof.yml names in its `run:` outside a comment line. Paths
 * filters and comments (in the runner or in a `run:`) do not
 * count, so listing a script there never makes it a helper.
 * live-activity-push.mjs, the owner's hand tool (#248), is not one.
 * Test-only: excluded from the library build (tsconfig.lib.json).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { readWorkflow } from './workflow-file.testing';

const REPO_ROOT = path.resolve(__dirname, '../../../../');
const SCRIPTS = 'apps/ios/scripts';

interface Steps {
  jobs?: Record<string, { steps?: { run?: string }[] }>;
}
const hasJobs = (v: unknown): v is Steps => typeof v === 'object' && v !== null && 'jobs' in v;

/** Shell text without its whole-line comments. */
const withoutComments = (sh: string): string =>
  sh
    .split('\n')
    .filter(line => !/^\s*#/.test(line))
    .join('\n');

/** The text that runs commands: run-live-proof.sh and every `run:` of ios-live-proof.yml, without comments. */
function commandText(root: string): string {
  const runner = fs.readFileSync(path.join(root, SCRIPTS, 'run-live-proof.sh'), 'utf8');
  const wf: unknown = yaml.load(readWorkflow('ios-live-proof.yml', root));
  if (!hasJobs(wf)) throw new Error('ios-live-proof.yml has no jobs:');
  const runs = Object.values(wf.jobs ?? {}).flatMap(j => (j.steps ?? []).map(s => s.run ?? ''));
  return [runner, ...runs].map(withoutComments).join('\n');
}

/** Repo-relative paths of the proof's helper scripts, sorted. */
export function liveProofHelpers(root: string = REPO_ROOT): string[] {
  const text = commandText(root);
  return fs
    .readdirSync(path.join(root, SCRIPTS))
    .filter(f => f.endsWith('.mjs') && text.includes(`${SCRIPTS}/${f}`))
    .map(f => `${SCRIPTS}/${f}`)
    .sort();
}
