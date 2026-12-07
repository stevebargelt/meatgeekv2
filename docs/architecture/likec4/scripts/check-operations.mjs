#!/usr/bin/env node
// Operations check for the LikeC4 model: every operation in the API contract is named on the
// API, and every operation a client calls is named on that client's edges to the API.
//
// Usage: node scripts/check-operations.mjs [workspace-dir] [repo-root]
//   (defaults: this package's directory, and the repository three levels above it)
//
// Each operation is named by its operationId, as a whole word (getCook does not count inside
// getCookChart). Fails (exit 1, naming each one and where it was found) when:
//
//   1. an operationId in libs/api-specs/spec/ is not named inside the `api = app` element of
//      model.c4 (the app or one of its components);
//   2. an operation the web client calls (`api.GET('/cooks/{cookId}', …)` in apps/web/src) is not
//      named on any relationship from `web` or one of its components to `cloud.api` or one of
//      its components;
//   3. an operation the iOS client calls through its generated client (`api.getCook(` in
//      apps/ios) is not named on any relationship from `mobile` or one of its components to
//      the API.
//
// A deliberate omission goes in scripts/complete-allowlist.json as `"<scope>:<operationId>"`
// (scope `api`, `web` or `ios`) with the reason as its value.
// Exit codes: 0 clean, 1 missing names, 2 a source unreadable or yielding no operations.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

/** The `paths:` of openapi.yaml as [{ path, file, key }] (each a $ref into spec/paths/). */
export function pathRefs(openapiYaml) {
  const refs = [];
  const lines = openapiYaml.split('\n');
  const start = lines.findIndex(l => /^paths:\s*$/.test(l));
  if (start < 0) return refs;
  let path = null;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break; // the next top-level key
    const p = line.match(/^ {2}(\/\S*):\s*$/);
    if (p) {
      path = p[1];
      continue;
    }
    const r = line.match(/^ {4}\$ref:\s*['"]?([^'"#\s]+)#\/([^'"\s]+)['"]?\s*$/);
    if (r && path) refs.push({ path, file: r[1], key: r[2] });
  }
  return refs;
}

/** The operations of one path item in a spec/paths file, as [{ method, operationId, line }]. */
export function pathItemOperations(pathsYaml, key) {
  const lines = pathsYaml.split('\n');
  const start = lines.findIndex(l => l.replace(/\s+$/, '') === `${key}:`);
  if (start < 0) return [];
  const ops = [];
  let method = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\S/.test(line)) break; // the next path item
    const m = line.match(/^ {2}([a-z]+):\s*$/);
    if (m) {
      method = METHODS.includes(m[1]) ? m[1] : null;
      continue;
    }
    const o = line.match(/^ {4}operationId:\s*['"]?([A-Za-z0-9_]+)['"]?\s*$/);
    if (o && method) ops.push({ method, operationId: o[1], line: i + 1 });
  }
  return ops;
}

/** The web client's typed calls, `api.GET('/path'`, as [{ method, path, line }]. */
export function webCalls(source) {
  const calls = [];
  const re = /\.\s*(GET|PUT|POST|DELETE|PATCH)\(\s*(['"`])(\/[^'"`]*)\2/g;
  for (const m of source.matchAll(re)) {
    calls.push({
      method: m[1].toLowerCase(),
      path: m[3],
      line: source.slice(0, m.index).split('\n').length,
    });
  }
  return calls;
}

/** The iOS client's generated-client calls, `api.<operationId>(`, for the known operationIds. */
export function iosCalls(source, operationIds) {
  const calls = [];
  const re = /\bapi\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  for (const m of source.matchAll(re)) {
    if (!operationIds.has(m[1])) continue;
    calls.push({ operationId: m[1], line: source.slice(0, m.index).split('\n').length });
  }
  return calls;
}

/**
 * The text of the statement that starts at `from`: up to the end of its line, or, when a `{`
 * opens on that line, up to the brace that closes it. Quoted strings (`'…'`, `"…"`, `'''…'''`)
 * and comments are skipped, so a `{cookId}` in a title or an apostrophe in a comment is not
 * taken for structure.
 */
export function statementAt(text, from) {
  let depth = 0;
  let i = from;
  while (i < text.length) {
    if (text.startsWith("'''", i)) {
      const end = text.indexOf("'''", i + 3);
      i = end < 0 ? text.length : end + 3;
      continue;
    }
    const c = text[i];
    if (c === "'" || c === '"') {
      i++;
      while (i < text.length && text[i] !== c && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
      i++;
      continue;
    }
    if (text.startsWith('//', i)) {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth <= 0) return text.slice(from, i + 1);
    } else if (c === '\n' && depth === 0) return text.slice(from, i);
    i++;
  }
  return text.slice(from);
}

/** The text of the API element (`api = app …`), its components included. */
export function apiElementText(modelText) {
  const m = modelText.match(/^[ \t]*api\s*=\s*app\b/m);
  return m ? statementAt(modelText, m.index) : '';
}

/** The text of every relationship from `client` (or one of its components) to the API. */
export function clientEdgesText(modelText, client) {
  const re = /^[ \t]*([A-Za-z0-9_.]+)\s+(?:->|-\[[A-Za-z0-9_]+\]->)\s+([A-Za-z0-9_.]+)/gm;
  const source = new RegExp(`^(meatgeek\\.)?${client}(\\.|$)`);
  const target = /^(meatgeek\.)?cloud\.api(\.|$)/;
  const edges = [];
  for (const m of modelText.matchAll(re)) {
    if (source.test(m[1]) && target.test(m[2])) edges.push(statementAt(modelText, m.index));
  }
  return edges.join('\n');
}

export function namesWord(text, name) {
  return new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`).test(text);
}

/**
 * Checks the found operations against the model. `inputs`: { model, operations, webCalls,
 * iosCalls, allowlist }, where operations are [{ operationId, method, path, from }], web calls
 * [{ method, path, from }] and iOS calls [{ operationId, from }]. Returns { code, lines }.
 */
export function checkOperations({ model, operations, webCalls, iosCalls, allowlist }) {
  if (operations.length === 0 || webCalls.length === 0 || iosCalls.length === 0) {
    return {
      code: 2,
      lines: [
        `check-operations: found ${operations.length} contract operations, ${webCalls.length} web ` +
          `calls and ${iosCalls.length} iOS calls; a source moved or its shape changed, so this ` +
          'check would pass by finding nothing',
      ],
    };
  }
  const api = apiElementText(model);
  const scopes = {
    api: { text: api, where: 'inside the API element (`api = app`)' },
    web: { text: clientEdgesText(model, 'web'), where: 'on any edge from `web` to `cloud.api`' },
    ios: {
      text: clientEdgesText(model, 'mobile'),
      where: 'on any edge from `mobile` to `cloud.api`',
    },
  };
  if (!api) return { code: 2, lines: ['check-operations: model.c4 has no `api = app` element'] };

  const byRoute = new Map(operations.map(o => [`${o.method} ${o.path}`, o]));
  const lines = [];
  const seen = new Set();
  const require = (scope, operationId, from) => {
    const id = `${scope}:${operationId}`;
    if (seen.has(id) || Object.hasOwn(allowlist, id)) return;
    seen.add(id);
    if (namesWord(scopes[scope].text, operationId)) return;
    lines.push(
      `check-operations: ${scope} operation '${operationId}' (${from}) is not named ` +
        `${scopes[scope].where} in model.c4. Name it there, or add "${id}" to ` +
        'scripts/complete-allowlist.json with the reason it does not belong.'
    );
  };
  for (const o of operations) require('api', o.operationId, o.from);
  for (const c of webCalls) {
    const op = byRoute.get(`${c.method} ${c.path}`);
    if (!op) {
      lines.push(
        `check-operations: web call ${c.method.toUpperCase()} ${c.path} (${c.from}) is not an ` +
          'operation in the contract'
      );
      continue;
    }
    require('web', op.operationId, c.from);
  }
  for (const c of iosCalls) require('ios', c.operationId, c.from);
  return { code: lines.length ? 1 : 0, lines };
}

function walk(dir, keep, skipDir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (!skipDir(name)) out.push(...walk(full, keep, skipDir));
    } else if (keep(name)) out.push(full);
  }
  return out;
}

/** Reads every source under `repo` and returns the inputs checkOperations takes. */
export function readSources(repo, workspace) {
  const specDir = join(repo, 'libs/api-specs/spec');
  const operations = [];
  for (const ref of pathRefs(readFileSync(join(specDir, 'openapi.yaml'), 'utf8'))) {
    const file = join(specDir, ref.file);
    const text = readFileSync(file, 'utf8');
    for (const op of pathItemOperations(text, ref.key))
      operations.push({ ...op, path: ref.path, from: `${relative(repo, file)}:${op.line}` });
  }

  const webFiles = walk(
    join(repo, 'apps/web/src'),
    n => /\.tsx?$/.test(n) && !/\.(spec|test)\.tsx?$/.test(n),
    n => n === 'test' || n === 'generated'
  );
  const web = webFiles.flatMap(f =>
    webCalls(readFileSync(f, 'utf8')).map(c => ({ ...c, from: `${relative(repo, f)}:${c.line}` }))
  );

  const ids = new Set(operations.map(o => o.operationId));
  const iosFiles = walk(
    join(repo, 'apps/ios'),
    n => n.endsWith('.swift'),
    n => /Tests$/.test(n) || n === 'MeatGeekAPI' || n.startsWith('.') || n === 'build'
  );
  const ios = iosFiles.flatMap(f =>
    iosCalls(readFileSync(f, 'utf8'), ids).map(c => ({
      ...c,
      from: `${relative(repo, f)}:${c.line}`,
    }))
  );

  return {
    model: readFileSync(join(workspace, 'model.c4'), 'utf8'),
    operations,
    webCalls: web,
    iosCalls: ios,
    allowlist: JSON.parse(readFileSync(join(SCRIPTS, 'complete-allowlist.json'), 'utf8')),
  };
}

function main() {
  const workspace = resolve(process.argv[2] ?? join(SCRIPTS, '..'));
  const repo = resolve(process.argv[3] ?? join(workspace, '..', '..', '..'));
  let inputs;
  try {
    inputs = readSources(repo, workspace);
  } catch (error) {
    console.error(`check-operations: cannot read a source: ${error.message}`);
    process.exit(2);
  }
  const { code, lines } = checkOperations(inputs);
  for (const line of lines) console.error(line);
  if (code === 0)
    console.log(
      `check-operations: OK (${inputs.operations.length} contract operations, ` +
        `${inputs.webCalls.length} web calls, ${inputs.iosCalls.length} iOS calls named)`
    );
  process.exit(code);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
