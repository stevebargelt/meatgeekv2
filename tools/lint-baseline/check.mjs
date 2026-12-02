#!/usr/bin/env node
// Lints TypeScript projects and holds the type-aware rules to the baseline
// (#674). Each TypeScript project's `nx lint` target runs this for its own root.
//
//   node tools/lint-baseline/check.mjs                 every TypeScript project
//   node tools/lint-baseline/check.mjs apps/web        one project (what `nx lint web` runs)
//   node tools/lint-baseline/check.mjs --prune         lower the baseline to today's counts
//   node tools/lint-baseline/check.mjs apps/web --fix  apply ESLint's fixes, then check
//
// Fails (exit 1) on any error outside the baseline rules, on a file holding
// more violations of a baseline rule than baseline.json records, and on a
// baseline entry above today's count. See tools/lint-baseline/README.md.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { PROJECT_ROOTS, compare, prune, report, tally, toScopes } from './lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE = path.join(ROOT, 'tools/lint-baseline/baseline.json');

const args = process.argv.slice(2);
const fix = args.includes('--fix');
const pruning = args.includes('--prune');
const unknown = args.filter(a => a.startsWith('--') && a !== '--fix' && a !== '--prune');
if (unknown.length > 0) {
  console.error(`lint-baseline: unknown option ${unknown.join(' ')}`);
  process.exit(2);
}
const scopes = toScopes(
  args.filter(a => !a.startsWith('--')),
  process.cwd(),
  ROOT
);
const roots = scopes.length > 0 ? scopes : PROJECT_ROOTS;

process.chdir(ROOT);
const eslint = new ESLint({ cwd: ROOT, extensions: ['.ts', '.tsx', '.js', '.jsx'], fix });
const results = await eslint.lintFiles(roots);
if (fix) await ESLint.outputFixes(results);

const { counts, locations, errors, warnings } = tally(results, ROOT);
const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));

if (pruning) {
  writeFileSync(BASELINE, `${JSON.stringify(prune(baseline, counts, roots), null, 2)}\n`);
  console.log('lint-baseline: lowered tools/lint-baseline/baseline.json to today’s counts');
}

const after = pruning ? JSON.parse(readFileSync(BASELINE, 'utf8')) : baseline;
const { added, stale } = compare(after, counts, roots);
const { ok, lines } = report({ added, stale, errors, locations });
for (const line of lines) console.error(line);
const total = Object.values(counts).reduce(
  (n, rules) => n + Object.values(rules).reduce((a, b) => a + b, 0),
  0
);
console.log(
  `lint-baseline: ${results.length} files in ${roots.join(', ')}; ${total} baselined violations, ` +
    `${warnings} warnings, ${lines.length} problems`
);
process.exit(ok ? 0 : 1);
