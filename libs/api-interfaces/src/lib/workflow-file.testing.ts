/**
 * #908: the one way a spec reads a GitHub Actions workflow file.
 *
 * An agent's token cannot push .github/workflows/, so a workflow change is staged
 * at .github/staged-workflows/<name> and its pull request's merge installs it
 * (agent-install-workflows.yml). While a staged copy exists it is the version the
 * merge will install, so specs read it; otherwise they read the installed one.
 * Test-only: excluded from the library build (tsconfig.lib.json).
 */
import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '../../../../');
const INSTALLED_DIR = path.join('.github', 'workflows');
const STAGED_DIR = path.join('.github', 'staged-workflows');

/** Absolute path of workflow `name` (`ci.yml`): the staged copy when one exists, else the installed one. */
export function workflowPath(name: string, root: string = REPO_ROOT): string {
  if (name !== path.basename(name) || name === '' || name === '.' || name === '..') {
    throw new Error(`workflowPath takes a workflow file name, not a path: ${name}`);
  }
  const staged = path.join(root, STAGED_DIR, name);
  return fs.existsSync(staged) ? staged : path.join(root, INSTALLED_DIR, name);
}

/** The text of workflow `name`, staged copy first. Throws when neither copy exists. */
export function readWorkflow(name: string, root: string = REPO_ROOT): string {
  return fs.readFileSync(workflowPath(name, root), 'utf8');
}

/**
 * Every workflow file name (`*.yml`, `*.yaml`) in .github/workflows/ or
 * .github/staged-workflows/, once each, sorted. Read each with readWorkflow.
 * Throws when .github/workflows/ is unreadable.
 */
export function workflowNames(root: string = REPO_ROOT): string[] {
  const yamlIn = (dir: string) => fs.readdirSync(dir).filter(f => /\.ya?ml$/.test(f));
  const installed = yamlIn(path.join(root, INSTALLED_DIR));
  const stagedDir = path.join(root, STAGED_DIR);
  const staged = fs.existsSync(stagedDir) ? yamlIn(stagedDir) : [];
  return [...new Set([...installed, ...staged])].sort();
}
