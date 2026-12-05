#!/usr/bin/env node
// Completeness check for the LikeC4 model: everything the API runs on its own, and every
// message it pushes, is named somewhere in the model.
//
// Usage: node scripts/check-complete.mjs [workspace-dir] [repo-root]
//   (defaults: this package's directory, and the repository three levels above it)
//
// Fails (exit 1, naming each one) when a name below appears in no `.c4` file as a whole word
// and is not in scripts/complete-allowlist.json:
//
//   1. every non-HTTP function apps/api/src/main.ts registers (app.timer, app.eventHub,
//      app.cosmosDB, …): they run with no request, so no route list shows them;
//   2. every SignalR message under `x-signalr.messages` in libs/api-specs/spec/openapi.yaml.
//
// HTTP routes are left out: the model groups them by area, and contract.spec.ts already keeps
// routes and the contract in step. Exit codes: 0 clean, 1 missing names, 2 a source unreadable.

import { readdirSync, readFileSync } from 'node:fs';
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

/** The names no model text mentions as a whole word and the allowlist does not excuse. */
export function missingNames(required, modelText, allowlist) {
  return required.filter(({ name }) => {
    if (Object.hasOwn(allowlist, name)) return false;
    const word = new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`);
    return !word.test(modelText);
  });
}

function main() {
  const workspace = resolve(process.argv[2] ?? join(SCRIPTS, '..'));
  const repo = resolve(process.argv[3] ?? join(workspace, '..', '..', '..'));
  let mainTs, openapi, modelText, allowlist;
  try {
    mainTs = readFileSync(join(repo, 'apps/api/src/main.ts'), 'utf8');
    openapi = readFileSync(join(repo, 'libs/api-specs/spec/openapi.yaml'), 'utf8');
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
  if (triggers.length === 0 || messages.length === 0) {
    console.error(
      `check-complete: found ${triggers.length} API triggers and ${messages.length} SignalR messages; ` +
        'a source moved or its shape changed, so this check would pass by finding nothing'
    );
    process.exit(2);
  }
  const missing = missingNames([...triggers, ...messages], modelText, allowlist);
  if (missing.length > 0) {
    for (const m of missing)
      console.error(
        `check-complete: ${m.kind} '${m.name}' (${m.from}) is not named in the model. ` +
          `Name it in model.c4 on the element that runs or carries it, or add it to ` +
          `scripts/complete-allowlist.json with the reason it does not belong.`
      );
    process.exit(1);
  }
  console.log(
    `check-complete: OK (${triggers.length} API triggers, ${messages.length} SignalR messages named)`
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
