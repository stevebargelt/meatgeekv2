#!/usr/bin/env node
// Runs the lint baseline's own tests (test/*.test.mjs) and refuses a vacuous
// pass, like tools/no-real-time/run-tests.mjs: `node --test` exits 0 when it
// finds nothing, so the file and executed test counts are floored. Plain Node,
// no install: the tests import lib.mjs only, never ESLint.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'test');
// Honest counts at the time of writing (#674). Raise them when the suite grows.
const MIN_FILES = 1;
const MIN_TESTS = 13;

const files = readdirSync(DIR)
  .filter(f => f.endsWith('.test.mjs'))
  .sort()
  .map(f => path.join(DIR, f));
if (files.length < MIN_FILES) {
  console.error(
    `lint-baseline self-tests: found ${files.length} test files, expected at least ${MIN_FILES}`
  );
  process.exit(1);
}

const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit'],
});
process.stdout.write(r.stdout);
if (r.status !== 0) process.exit(r.status ?? 1);
const passed = Number(/^# pass (\d+)/m.exec(r.stdout)?.[1] ?? 0);
if (passed < MIN_TESTS) {
  console.error(`lint-baseline self-tests: ${passed} tests passed, expected at least ${MIN_TESTS}`);
  process.exit(1);
}
