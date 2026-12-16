// The CLI end to end: the plan for a diff, the comment for a report, the JSON
// files a workflow reads, and usage errors.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMMENT_MARKER } from '../lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'mutation.mjs');
const DIFFS = path.join(HERE, 'fixtures', 'diffs');
const REPORTS = path.join(HERE, 'fixtures', 'reports');

const cli = (args, input) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', input: input ?? '' });

function withTmp(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mutation-cli-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('plan --diff FILE prints the plan as JSON', () => {
  const r = cli(['plan', '--diff', path.join(DIFFS, 'changed.diff')]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).projects[0].mutate, [
    'apps/api/src/lib/validation.ts:12-12',
    'apps/api/src/lib/validation.ts:20-22',
  ]);
});

test('plan reads the diff from stdin, and --project prints only the --mutate value', () => {
  const diff = readFileSync(path.join(DIFFS, 'changed.diff'), 'utf8');
  const r = cli(['plan', '--project', 'api'], diff);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    r.stdout,
    'apps/api/src/lib/validation.ts:12-12,apps/api/src/lib/validation.ts:20-22\n'
  );
  const none = cli(['plan', '--project', 'api'], '');
  assert.equal(none.stdout, '\n');
});

// #975: the workflow runs on every pull request and sets up only the tools
// the plan needs, from these lines in $GITHUB_OUTPUT.
test('plan --tools prints which tools the plan needs, for $GITHUB_OUTPUT', () => {
  const tools = name => cli(['plan', '--tools', '--diff', path.join(DIFFS, name)]);
  assert.equal(tools('changed.diff').stdout, 'stryker=true\ngremlins=false\n');
  assert.equal(tools('go.diff').stdout, 'stryker=false\ngremlins=true\n');
  assert.equal(tools('test-files.diff').stdout, 'stryker=false\ngremlins=false\n');
  const both = cli(['plan', '--tools', '--project', 'api'], '');
  assert.equal(both.status, 2);
  assert.match(both.stderr, /one or the other/);
});

test('report prints the comment and writes the summary and findings JSON', () =>
  withTmp(dir => {
    const plan = path.join(dir, 'plan.json');
    writeFileSync(plan, cli(['plan', '--diff', path.join(DIFFS, 'changed.diff')]).stdout);
    const summary = path.join(dir, 'summary.json');
    const findings = path.join(dir, 'findings.json');
    const r = cli([
      'report',
      '--plan',
      plan,
      '--report',
      `api=${path.join(REPORTS, 'many.json')}`,
      '--cap',
      '3',
      '--runtime-ms',
      '65000',
      '--summary',
      summary,
      '--findings',
      findings,
    ]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.split('\n')[0], COMMENT_MARKER);
    assert.match(r.stdout, /…and 25 more not shown\./);
    // many.json has no performance block, like a real StrykerJS 10 report.
    assert.match(r.stdout, /Runtime: 1m 05s\./);
    assert.deepEqual(JSON.parse(readFileSync(summary, 'utf8')), {
      nothingToMutate: false,
      mutants: 28,
      killed: 0,
      timeout: 0,
      survived: 25,
      uncovered: 3,
      invalid: 0,
      score: 0,
      runtimeMs: 65000,
      missing: [],
      findings: 28,
      failing: 28,
      static: 0,
      suppressed: 0,
    });
    const written = JSON.parse(readFileSync(findings, 'utf8'));
    assert.equal(written.length, 28);
    // #975: each finding says whether it fails the check, for `ci.mjs gate`.
    assert.deepEqual([...new Set(written.map(f => f.fails))], [true]);
  }));

test('report on an empty plan prints the nothing-to-mutate comment without a report', () =>
  withTmp(dir => {
    const plan = path.join(dir, 'plan.json');
    writeFileSync(plan, cli(['plan', '--diff', path.join(DIFFS, 'test-files.diff')]).stdout);
    const summary = path.join(dir, 'summary.json');
    const r = cli(['report', '--plan', plan, '--summary', summary]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^\*\*This check passes\.\*\* Nothing to mutate:/m);
    const s = JSON.parse(readFileSync(summary, 'utf8'));
    assert.equal(s.nothingToMutate, true);
    assert.equal(s.mutants, 0);
  }));

test('usage errors exit 2 and say what is wrong', () =>
  withTmp(dir => {
    const plan = path.join(dir, 'plan.json');
    writeFileSync(plan, cli(['plan', '--diff', path.join(DIFFS, 'changed.diff')]).stdout);
    const cases = [
      [[], /no command/],
      [['frobnicate'], /unknown command frobnicate/],
      [['plan', '--bogus', 'x'], /unknown option --bogus/],
      [['plan', '--diff'], /--diff needs a value/],
      [['plan', '--diff', path.join(dir, 'missing.diff')], /cannot read diff/],
      [['report'], /report needs --plan FILE/],
      [['report', '--plan', plan], /no report for planned project api/],
      [['report', '--plan', plan, '--report', 'nofile'], /--report wants PROJECT=FILE/],
      [['report', '--plan', plan, '--cap', '-1'], /--cap must be a whole number/],
      [['report', '--plan', plan, '--runtime-ms', '1.5s'], /--runtime-ms must be a whole number/],
      [['report', '--plan', path.join(dir, 'missing.json')], /cannot read plan/],
    ];
    for (const [args, message] of cases) {
      const r = cli(args);
      assert.equal(r.status, 2, args.join(' '));
      assert.match(r.stderr, message, args.join(' '));
    }
  }));
