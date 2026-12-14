#!/usr/bin/env node
// Completeness check for the LikeC4 model: everything the API runs on its own, every
// message it pushes, and every GitHub Actions workflow is named somewhere in the model.
//
// Usage: node scripts/check-complete.mjs [workspace-dir] [repo-root]
//   (defaults: this package's directory, and the repository three levels above it)
//
// Fails (exit 1, naming each one) when a name below appears in no `.c4` file as a whole word
// and is not in scripts/complete-allowlist.json:
//
//   1. every non-HTTP function apps/api/src/main.ts registers (app.timer, app.eventHub,
//      app.cosmosDB, …): they run with no request, so no route list shows them;
//   2. every SignalR message under `x-signalr.messages` in libs/api-specs/spec/openapi.yaml;
//   3. every workflow file in .github/workflows/, by its file name (`ci.yml`): the Delivery
//      pipeline names each on the element that is that workflow (#867). A file name counts
//      only whole: `ios.yml` inside `agent-ios.yml` or `ios.yml.bak` does not. A file staged in
//      .github/staged-workflows/ counts too, so the pull request that adds a workflow fails,
//      not main after the merge installs it. A glob in the model (`agent*.yml`: a prefix, one
//      `*`, the extension) names every workflow file it matches: the Kit installs and owns the
//      `agent*.yml` files, and the model shows them as one element, the Agent runner (#945).
//
// HTTP routes are left out: the model groups them by area, and contract.spec.ts already keeps
// routes and the contract in step. Exit codes: 0 clean, 1 missing names, 2 a source unreadable
// or empty.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = dirname(fileURLToPath(import.meta.url));

/** The non-HTTP functions main.ts registers, as [{ kind, name }]. */
export function apiTriggers(mainTs) {
  const found = [];
  const re =
    /app\.(timer|eventHub|eventGrid|storageQueue|storageBlob|serviceBusQueue|serviceBusTopic|cosmosDB|generic)\(\s*'([^']+)'/g;
  for (const m of mainTs.matchAll(re)) found.push({ kind: m[1], name: m[2] });
  return found;
}

/** The message keys under `x-signalr:` → `messages:` in openapi.yaml. */
export function signalrMessages(openapiYaml) {
  const lines = openapiYaml.split('\n');
  const start = lines.findIndex(l => /^x-signalr:\s*$/.test(l));
  if (start < 0) return [];
  const names = [];
  let inMessages = false;
  let keyIndent = -1;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break; // the next top-level key
    if (/^\s+messages:\s*$/.test(line)) {
      inMessages = true;
      continue;
    }
    if (!inMessages) continue;
    const m = line.match(/^(\s+)([A-Za-z0-9_]+):\s*$/);
    if (!m) continue;
    if (keyIndent < 0) keyIndent = m[1].length;
    if (m[1].length === keyIndent) names.push(m[2]);
    else if (m[1].length < keyIndent) break;
  }
  return names;
}

/** The workflow files among a directory's entries, as [{ kind, name, fileName: true }], sorted. */
export function workflowFiles(entries) {
  return entries
    .filter(f => /^[^.].*\.ya?ml$/.test(f))
    .sort()
    .map(name => ({ kind: 'workflow', name, fileName: true }));
}

/**
 * The workflow files of a repository: .github/workflows/ and, when it exists,
 * .github/staged-workflows/, each with the directory it came from (`from`). A file in both counts
 * once, from .github/workflows/. Throws when .github/workflows/ is unreadable.
 */
export function repoWorkflows(repo) {
  const dirs = ['.github/workflows', '.github/staged-workflows'].filter(
    (dir, i) => i === 0 || existsSync(join(repo, dir))
  );
  return dirs
    .flatMap(from => workflowFiles(readdirSync(join(repo, from))).map(w => ({ ...w, from })))
    .filter((w, i, all) => all.findIndex(o => o.name === w.name) === i);
}

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A pattern that finds `name` as a whole word or, for a file name, as a whole file name. */
function wholeName({ name, fileName }) {
  if (fileName)
    // A file name ends at anything but a name character, or a dot that ends a sentence.
    return new RegExp(`(^|[^A-Za-z0-9_.-])${escape(name)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`);
  return new RegExp(`(^|[^A-Za-z0-9_])${escape(name)}([^A-Za-z0-9_]|$)`);
}

/**
 * The workflow-file globs the model names (`agent*.yml`): a literal prefix, one `*`, then
 * `.yml` or `.yaml`, as a whole file name. Nothing wider (`*.yml`, `a*b.yml`) is a glob here, so
 * the model cannot name every workflow at once.
 */
export function modelGlobs(modelText) {
  const re = /(?:^|[^A-Za-z0-9_.*-])([A-Za-z0-9_-]+\*\.ya?ml)(?![A-Za-z0-9_*-]|\.[A-Za-z0-9])/g;
  return [...new Set([...modelText.matchAll(re)].map(m => m[1]))];
}

/** Whether a file name matches a glob from modelGlobs (the `*` matches any file-name text). */
function matchesGlob(name, glob) {
  const [prefix, suffix] = glob.split('*');
  return (
    name.length >= prefix.length + suffix.length &&
    name.startsWith(prefix) &&
    name.endsWith(suffix) &&
    /^[A-Za-z0-9_.-]*$/.test(name.slice(prefix.length, name.length - suffix.length))
  );
}

/**
 * The names no model text mentions whole and the allowlist does not excuse. A workflow file also
 * counts as named when it matches a glob the model names (the Kit's `agent*.yml` workflows, all
 * one element: the Agent runner; #945).
 */
export function missingNames(required, modelText, allowlist) {
  const globs = modelGlobs(modelText);
  return required.filter(item => {
    if (Object.hasOwn(allowlist, item.name)) return false;
    if (item.fileName && globs.some(glob => matchesGlob(item.name, glob))) return false;
    return !wholeName(item).test(modelText);
  });
}

function main() {
  const workspace = resolve(process.argv[2] ?? join(SCRIPTS, '..'));
  const repo = resolve(process.argv[3] ?? join(workspace, '..', '..', '..'));
  let mainTs, openapi, modelText, allowlist, workflows;
  try {
    mainTs = readFileSync(join(repo, 'apps/api/src/main.ts'), 'utf8');
    openapi = readFileSync(join(repo, 'libs/api-specs/spec/openapi.yaml'), 'utf8');
    workflows = repoWorkflows(repo);
    modelText = readdirSync(workspace)
      .filter(f => f.endsWith('.c4'))
      .map(f => readFileSync(join(workspace, f), 'utf8'))
      .join('\n');
    allowlist = JSON.parse(readFileSync(join(SCRIPTS, 'complete-allowlist.json'), 'utf8'));
  } catch (error) {
    console.error(`check-complete: cannot read a source: ${error.message}`);
    process.exit(2);
  }
  const triggers = apiTriggers(mainTs).map(t => ({ ...t, from: 'apps/api/src/main.ts' }));
  const messages = signalrMessages(openapi).map(name => ({
    kind: 'SignalR message',
    name,
    from: 'libs/api-specs/spec/openapi.yaml x-signalr',
  }));
  if (triggers.length === 0 || messages.length === 0 || workflows.length === 0) {
    console.error(
      `check-complete: found ${triggers.length} API triggers, ${messages.length} SignalR messages ` +
        `and ${workflows.length} workflow files; ` +
        'a source moved or its shape changed, so this check would pass by finding nothing'
    );
    process.exit(2);
  }
  const missing = missingNames([...triggers, ...messages, ...workflows], modelText, allowlist);
  if (missing.length > 0) {
    for (const m of missing)
      console.error(
        m.kind === 'workflow'
          ? `check-complete: workflow file '${m.from}/${m.name}' is not named in the model. ` +
              `Name it by its file name in model.c4 on its element in the Delivery pipeline ` +
              `(delivery), or add '${m.name}' to scripts/complete-allowlist.json with the reason ` +
              `it does not belong.`
          : `check-complete: ${m.kind} '${m.name}' (${m.from}) is not named in the model. ` +
              `Name it in model.c4 on the element that runs or carries it, or add it to ` +
              `scripts/complete-allowlist.json with the reason it does not belong.`
      );
    process.exit(1);
  }
  console.log(
    `check-complete: OK (${triggers.length} API triggers, ${messages.length} SignalR messages, ` +
      `${workflows.length} workflow files named)`
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
