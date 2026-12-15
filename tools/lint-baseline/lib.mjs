// The lint baseline (#674): the type-aware rules are errors in every
// TypeScript project, and the violations that existed when they were turned on
// are recorded per file and rule in baseline.json. A file may hold at most its
// recorded count of each; a count that falls below the record fails too, until
// the record is lowered, so the baseline only shrinks.
//
// Pure functions only; check.mjs runs ESLint and calls these.

import path from 'node:path';

// The rules the baseline covers. Every other rule fails on any violation.
export const BASELINE_RULES = [
  '@typescript-eslint/switch-exhaustiveness-check',
  '@typescript-eslint/no-floating-promises',
  '@typescript-eslint/no-misused-promises',
  '@typescript-eslint/only-throw-error',
  '@typescript-eslint/no-explicit-any',
  '@typescript-eslint/no-non-null-assertion',
  '@typescript-eslint/consistent-type-assertions',
];

// Every TypeScript Nx project. A new one goes here and gets a lint target that
// runs check.mjs (see tools/lint-baseline/README.md).
export const PROJECT_ROOTS = [
  'apps/api',
  'apps/web',
  'apps/web-e2e',
  'libs/api-interfaces',
  'libs/api-specs',
  'libs/live-proofs',
];

const toPosix = p => p.split(path.sep).join('/');

/**
 * Splits ESLint results (the shape of `ESLint#lintFiles`) into baseline counts
 * and the messages that fail outright.
 *
 * @param {Array<{filePath: string, messages: Array<{ruleId: string|null, severity: number, line?: number, column?: number, message: string}>, suppressedMessages?: Array<{ruleId: string|null, severity: number, line?: number, column?: number, message: string}>}>} results
 * @param {string} root the repository root; baseline keys are paths relative to it
 * @returns {{counts: Record<string, Record<string, number>>, locations: Record<string, Record<string, string[]>>, errors:Array<{file: string, line?: number, column?: number, ruleId: string|null, message: string}>, warnings: number}}
 */
export function tally(results, root) {
  const counts = {};
  const locations = {};
  const errors = [];
  let warnings = 0;
  for (const result of results) {
    const file = toPosix(path.relative(root, result.filePath));
    // A baseline rule silenced by an eslint-disable comment still counts, or a
    // disable comment would add a violation the baseline never sees.
    const silenced = (result.suppressedMessages ?? []).filter(
      m => m.ruleId !== null && BASELINE_RULES.includes(m.ruleId)
    );
    for (const m of [...result.messages, ...silenced]) {
      if (m.ruleId !== null && BASELINE_RULES.includes(m.ruleId)) {
        counts[file] ??= {};
        counts[file][m.ruleId] = (counts[file][m.ruleId] ?? 0) + 1;
        locations[file] ??= {};
        (locations[file][m.ruleId] ??= []).push(`${m.line ?? 0}:${m.column ?? 0}`);
      } else if (m.severity === 2 || m.fatal === true) {
        errors.push({ file, line: m.line, column: m.column, ruleId: m.ruleId, message: m.message });
      } else {
        warnings += 1;
      }
    }
  }
  return { counts, locations, errors, warnings };
}

/**
 * The scopes the caller named (`apps/web`, `./apps/web/`, an absolute path, or
 * a path relative to `cwd`) as directories relative to the repository root,
 * the form baseline keys use, so no spelling of a root silently judges nothing.
 */
export function toScopes(args, cwd, root) {
  return args.map(a => toPosix(path.relative(root, path.resolve(cwd, a))));
}

/** True when `file` lies in one of `scopes` (directories relative to the root). */
export function inScope(file, scopes) {
  return scopes.some(s => file === s || file.startsWith(`${s.replace(/\/$/, '')}/`));
}

/**
 * Compares today's counts with the baseline, within `scopes`.
 *
 * - added: a file holds more violations of a rule than the baseline records
 *   (a file or rule the baseline does not name records 0).
 * - stale: the baseline records more than the file holds now, including a file
 *   that no longer exists or is no longer linted.
 *
 * @param {Record<string, Record<string, number>>} baseline
 * @param {Record<string, Record<string, number>>} counts
 * @param {string[]} scopes
 */
export function compare(baseline, counts, scopes) {
  const added = [];
  const stale = [];
  const files = new Set([...Object.keys(baseline), ...Object.keys(counts)]);
  for (const file of [...files].sort()) {
    if (!inScope(file, scopes)) continue;
    const rules = new Set([
      ...Object.keys(baseline[file] ?? {}),
      ...Object.keys(counts[file] ?? {}),
    ]);
    for (const rule of [...rules].sort()) {
      const recorded = baseline[file]?.[rule] ?? 0;
      const now = counts[file]?.[rule] ?? 0;
      if (now > recorded) added.push({ file, rule, recorded, now });
      else if (now < recorded) stale.push({ file, rule, recorded, now });
    }
  }
  return { added, stale };
}

/**
 * The baseline with every in-scope entry lowered to today's count, and entries
 * at 0 removed. Never raises a count or adds an entry: a new violation is fixed,
 * not recorded.
 */
export function prune(baseline, counts, scopes) {
  const out = {};
  for (const file of Object.keys(baseline).sort()) {
    const rules = {};
    for (const rule of Object.keys(baseline[file]).sort()) {
      const recorded = baseline[file][rule];
      const kept = inScope(file, scopes) ? Math.min(recorded, counts[file]?.[rule] ?? 0) : recorded;
      if (kept > 0) rules[rule] = kept;
    }
    if (Object.keys(rules).length > 0) out[file] = rules;
  }
  return out;
}

/** The text check.mjs prints, and whether it passes. */
export function report({ added, stale, errors, locations = {} }) {
  const lines = [];
  for (const e of errors) {
    lines.push(
      `${e.file}:${e.line ?? 0}:${e.column ?? 0}  error  ${e.message}  ${e.ruleId ?? '(fatal)'}`
    );
  }
  for (const a of added) {
    const at = locations[a.file]?.[a.rule] ?? [];
    lines.push(
      `${a.file}  ${a.rule}: ${a.now} violations, the baseline allows ${a.recorded}. Fix the new one; never raise the baseline.` +
        (at.length > 0 ? ` At ${at.join(', ')}.` : '')
    );
  }
  for (const s of stale) {
    lines.push(
      `${s.file}  ${s.rule}: ${s.now} violations, the baseline records ${s.recorded}. ` +
        'Lower it: node tools/lint-baseline/check.mjs --prune'
    );
  }
  return { ok: lines.length === 0, lines };
}
