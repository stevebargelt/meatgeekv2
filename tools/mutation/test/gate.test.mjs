// #975: on a pull request, a surviving or uncovered mutant on a changed line
// fails the check, unless a suppression gives its reason. A static survivor
// (#965) is listed and passes. Each case is a recorded StrykerJS report
// (fixtures/reports/gate-*.json) against changed.diff's plan (validation.ts
// lines 12 and 20-22), run through the reporter and then `ci.mjs gate`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  failsCheck,
  namesMutator,
  parseGoEquivalents,
  planFromDiff,
  renderComment,
  reportFindings,
} from '../lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, '..', '..', '..');
const FIXTURES = path.join(HERE, 'fixtures');
const MUTATION = path.join(HERE, '..', 'mutation.mjs');
const CI = path.join(HERE, '..', 'ci.mjs');
const DIFF = path.join(FIXTURES, 'diffs', 'changed.diff');
const plan = planFromDiff(readFileSync(DIFF, 'utf8'));
const reportFile = name => path.join(FIXTURES, 'reports', `${name}.json`);
const run = name =>
  reportFindings(plan, { api: JSON.parse(readFileSync(reportFile(name), 'utf8')) });
const FILE = 'apps/api/src/lib/validation.ts';

/**
 * The workflow's two steps on a recorded report: `mutation.mjs report` (what
 * `ci.mjs pr` runs once StrykerJS has written the report) into an out
 * directory, then `ci.mjs gate` on it.
 */
function gateOn(reportName, { planDiff = DIFF } = {}) {
  const out = mkdtempSync(path.join(tmpdir(), 'mutation-gate-'));
  try {
    const planFile = path.join(out, 'plan.json');
    writeFileSync(planFile, JSON.stringify(planFromDiff(readFileSync(planDiff, 'utf8'))));
    const report = spawnSync(
      process.execPath,
      [
        MUTATION,
        'report',
        ...['--plan', planFile],
        ...(reportName ? ['--report', `api=${reportFile(reportName)}`] : []),
        ...['--summary', path.join(out, 'summary.json')],
        ...['--findings', path.join(out, 'findings.json')],
      ],
      { encoding: 'utf8' }
    );
    assert.equal(report.status, 0, report.stderr);
    writeFileSync(path.join(out, 'comment.md'), report.stdout);
    const gate = spawnSync(process.execPath, [CI, 'gate', '--out', out], { encoding: 'utf8' });
    return {
      status: gate.status,
      stdout: gate.stdout,
      stderr: gate.stderr,
      comment: report.stdout,
    };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

test('a survivor on a changed line fails the check, named by file, line and mutator', () => {
  const { findings, summary } = run('gate-survived');
  assert.deepEqual(
    findings.map(f => [f.status, f.line, f.mutator, failsCheck(f)]),
    [['Survived', 12, 'EqualityOperator', true]]
  );
  assert.equal(summary.failing, 1);
  const g = gateOn('gate-survived');
  assert.equal(g.status, 1, g.stdout);
  assert.match(
    g.stderr,
    /fails the check: apps\/api\/src\/lib\/validation\.ts:12 EqualityOperator \(Survived\)/
  );
  assert.match(g.stderr, /1 mutant\(s\) on changed lines no test noticed/);
  assert.match(g.comment, /^\*\*This check fails:\*\* 1 mutant\(s\)/m);
  assert.match(
    g.comment,
    /^\| \*\*fails\*\* \| survived \| `apps\/api\/src\/lib\/validation\.ts` \| 12 \| EqualityOperator \|/m
  );
});

test('an uncovered mutant on a changed line fails the check', () => {
  const { findings, summary } = run('gate-uncovered');
  assert.deepEqual(
    findings.map(f => [f.status, f.line, f.mutator, failsCheck(f)]),
    [['NoCoverage', 21, 'BooleanLiteral', true]]
  );
  assert.equal(summary.failing, 1);
  const g = gateOn('gate-uncovered');
  assert.equal(g.status, 1, g.stdout);
  assert.match(g.stderr, /validation\.ts:21 BooleanLiteral \(NoCoverage\)/);
  assert.match(g.comment, /^\| \*\*fails\*\* \| uncovered \|/m);
});

test('the same mutants suppressed with a reason pass, and the comment lists each reason', () => {
  const { findings, suppressions, summary } = run('gate-suppressed');
  assert.deepEqual(findings, []);
  assert.deepEqual(suppressions, [
    {
      project: 'api',
      file: FILE,
      line: 12,
      mutator: 'EqualityOperator',
      reason: 't is never 0 here: validateTemperature runs after the zero check',
    },
    {
      project: 'api',
      file: FILE,
      line: 21,
      mutator: 'BooleanLiteral',
      reason: 'an over-long name is rejected by the schema before this runs',
    },
  ]);
  // Suppressed mutants never ran: not counted as mutants.
  assert.deepEqual(
    [summary.mutants, summary.killed, summary.failing, summary.suppressed],
    [1, 1, 0, 2]
  );
  const g = gateOn('gate-suppressed');
  assert.equal(g.status, 0, g.stderr);
  assert.match(g.stdout, /no failing mutant on a changed line \(1 mutants\): passes/);
  assert.match(g.comment, /^\*\*This check passes\.\*\*$/m);
  assert.match(g.comment, /^Suppressed: 2, each an equivalent mutant with its reason/m);
  assert.match(
    g.comment,
    /^\| `apps\/api\/src\/lib\/validation\.ts` \| 21 \| BooleanLiteral \| an over-long name/m
  );
});

test('a suppression that gives no reason fails the check', () => {
  const { findings, suppressions, summary } = run('gate-no-reason');
  assert.deepEqual(suppressions, []);
  assert.deepEqual(
    findings.map(f => [f.status, f.line, f.mutator, failsCheck(f)]),
    [['Ignored', 12, 'EqualityOperator', true]]
  );
  assert.equal(summary.failing, 1);
  const g = gateOn('gate-no-reason');
  assert.equal(g.status, 1);
  assert.match(g.stderr, /validation\.ts:12 EqualityOperator \(Ignored\)/);
  assert.match(g.comment, /^\| \*\*fails\*\* \| suppressed, no reason or no mutator named \|/m);
});

test('a static survivor (#965) is listed and passes; one ignoreStatic left out is not counted', () => {
  const { findings, suppressions, summary } = run('gate-static');
  assert.deepEqual(
    findings.map(f => [f.status, f.line, f.mutator, f.static, failsCheck(f)]),
    [['Survived', 20, 'StringLiteral', true, false]]
  );
  assert.deepEqual(suppressions, []);
  // A static survivor counts as static, not survived, and leaves the score (#965).
  assert.deepEqual([summary.failing, summary.static, summary.survived], [0, 1, 0]);
  const g = gateOn('gate-static');
  assert.equal(g.status, 0, g.stderr);
  assert.match(
    g.stdout,
    /listed, does not fail the check: .*validation\.ts:20 StringLiteral \(static Survived\)/
  );
  assert.match(g.comment, /^\*\*This check passes\.\*\* 1 static survivor\(s\) are listed/m);
  assert.match(
    g.comment,
    /^\| listed \| static survivor \| `apps\/api\/src\/lib\/validation\.ts` \| 20 \| StringLiteral \|/m
  );
  assert.match(g.comment, /A static survivor is a mutant StrykerJS ran only against the tests/);
});

test('a failing finding is listed before a static one, so the cap never hides it', () => {
  const report = JSON.parse(readFileSync(reportFile('gate-static'), 'utf8'));
  const [survived] = JSON.parse(readFileSync(reportFile('gate-survived'), 'utf8')).files[
    'src/lib/validation.ts'
  ].mutants;
  report.files['src/lib/validation.ts'].mutants.push(survived);
  const result = reportFindings(plan, { api: report });
  assert.deepEqual(
    result.findings.map(f => [f.line, failsCheck(f)]),
    [
      [12, true],
      [20, false],
    ]
  );
  assert.match(renderComment(plan, result, { cap: 1 }), /^\| \*\*fails\*\* \|.*\| 12 \|/m);
});

test('nothing to mutate passes and says so', () => {
  const g = gateOn(null, { planDiff: path.join(FIXTURES, 'diffs', 'test-files.diff') });
  assert.equal(g.status, 0, g.stderr);
  assert.match(g.stdout, /nothing to mutate: the check passes/);
  assert.match(g.comment, /^\*\*This check passes\.\*\* Nothing to mutate/m);
});

test('a planned project with no report fails: the report step errors and the gate has nothing to pass', () => {
  assert.throws(() => reportFindings(plan, {}), /no report for planned project api/);
  const out = mkdtempSync(path.join(tmpdir(), 'mutation-gate-'));
  try {
    const planFile = path.join(out, 'plan.json');
    writeFileSync(planFile, JSON.stringify(plan));
    const report = spawnSync(
      process.execPath,
      [MUTATION, 'report', '--plan', planFile, '--summary', path.join(out, 'summary.json')],
      { encoding: 'utf8' }
    );
    assert.equal(report.status, 2);
    assert.match(report.stderr, /no report for planned project api/);
    const gate = spawnSync(process.execPath, [CI, 'gate', '--out', out], { encoding: 'utf8' });
    assert.equal(gate.status, 1);
    assert.match(gate.stderr, /the mutation run did not finish, so the check fails/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('the gate fails a run that failed, and findings without a `fails` mark', () => {
  const out = mkdtempSync(path.join(tmpdir(), 'mutation-gate-'));
  const gate = () => spawnSync(process.execPath, [CI, 'gate', '--out', out], { encoding: 'utf8' });
  try {
    writeFileSync(
      path.join(out, 'summary.json'),
      JSON.stringify({ nothingToMutate: false, failed: true, reason: 'api:mutate exited 1' })
    );
    let g = gate();
    assert.equal(g.status, 1);
    assert.match(g.stderr, /the mutation run failed: api:mutate exited 1/);

    writeFileSync(path.join(out, 'summary.json'), JSON.stringify({ nothingToMutate: false }));
    g = gate();
    assert.equal(g.status, 1);
    assert.match(g.stderr, /findings\.json: the mutation run did not finish/);

    const unmarked = { file: FILE, line: 12, mutator: 'EqualityOperator', status: 'Survived' };
    writeFileSync(path.join(out, 'findings.json'), JSON.stringify([unmarked]));
    g = gate();
    assert.equal(g.status, 1);
    assert.match(g.stderr, /fails the check: .*validation\.ts:12 EqualityOperator/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('Go: a row in the equivalent-mutant tables suppresses that file, line and mutator only', () => {
  const equivalents = parseGoEquivalents(
    readFileSync(path.join(FIXTURES, 'go-equivalents.md'), 'utf8')
  );
  assert.deepEqual(equivalents, [
    {
      file: 'apps/data-pusher/internal/wire/mapper.go',
      line: 10,
      mutators: ['CONDITIONALS_BOUNDARY', 'CONDITIONALS_NEGATION'],
      reason: 'A reading of exactly 0 maps the same either way.',
    },
    {
      file: 'apps/data-pusher/internal/wire/mapper.go',
      line: 21,
      mutators: ['ARITHMETIC_BASE'],
      reason: 'Another mutator: does not suppress INVERT_ASSIGNMENTS.',
    },
  ]);
  const goPlan = planFromDiff(readFileSync(path.join(FIXTURES, 'diffs', 'go.diff'), 'utf8'));
  const dataPusher = { projects: goPlan.projects.filter(p => p.project === 'data-pusher') };
  const report = JSON.parse(readFileSync(reportFile('gremlins-mixed'), 'utf8'));
  const { findings, suppressions, summary } = reportFindings(
    dataPusher,
    { 'data-pusher': report },
    { goEquivalents: equivalents }
  );
  // Line 10's LIVED boundary mutant is in the table; line 21's NOT COVERED
  // INVERT_ASSIGNMENTS is not (its row names another mutator).
  assert.deepEqual(
    suppressions.map(x => [x.line, x.mutator]),
    [[10, 'CONDITIONALS_BOUNDARY']]
  );
  assert.deepEqual(
    findings.map(f => [f.status, f.line, f.mutator, failsCheck(f)]),
    [['NoCoverage', 21, 'INVERT_ASSIGNMENTS', true]]
  );
  assert.equal(summary.failing, 1);
});

test('Go: the tables in docs/development/mutation-testing.md parse, every row with a reason', () => {
  const doc = readFileSync(path.join(REPO, 'docs', 'development', 'mutation-testing.md'), 'utf8');
  const equivalents = parseGoEquivalents(doc);
  // Every table row under a package heading parses: none is dropped silently.
  const rows = doc.split('\n').filter(l => /^\|\s*`[^`]+\.go:\d+`/.test(l.trim()));
  assert.equal(equivalents.length, rows.length);
  assert.ok(equivalents.length >= 20, `only ${equivalents.length} rows`);
  assert.deepEqual(
    equivalents.find(e => e.file === 'apps/data-pusher/internal/queue/queue.go' && e.line === 62),
    {
      file: 'apps/data-pusher/internal/queue/queue.go',
      line: 62,
      mutators: ['CONDITIONALS_BOUNDARY', 'CONDITIONALS_NEGATION'],
      reason:
        '_Not observable_: the interval only changes when the background flush ticks, which needs real time.',
    }
  );
  for (const e of equivalents) assert.ok(e.reason.length > 10, JSON.stringify(e));
});

test('a suppression counts only when its comment names the mutator: never `all`', () => {
  const src = (...lines) => lines.join('\n');
  const nextLine = '// Stryker disable next-line EqualityOperator,BooleanLiteral: why';
  assert.equal(namesMutator(src(nextLine, 'a < b'), 2, 'EqualityOperator'), true);
  assert.equal(namesMutator(src(nextLine, 'a < b'), 2, 'BooleanLiteral'), true);
  assert.equal(namesMutator(src(nextLine, 'a < b'), 2, 'StringLiteral'), false);
  assert.equal(namesMutator(src(nextLine, 'x', 'a < b'), 3, 'EqualityOperator'), false);
  assert.equal(
    namesMutator(src('// Stryker disable next-line all: why', 'a < b'), 2, 'EqualityOperator'),
    false
  );
  assert.equal(
    namesMutator(src('// Stryker disable all: why', 'x', 'a < b'), 3, 'EqualityOperator'),
    false
  );
  // Stryker reads every leading comment of the node, and names without case.
  assert.equal(namesMutator(src(nextLine, '// eslint', '', 'a < b'), 4, 'BooleanLiteral'), true);
  assert.equal(namesMutator(src(nextLine, 'a < b'), 2, 'equalityoperator'), true);
  const range = '// Stryker disable EqualityOperator: why';
  const restore = '// Stryker restore EqualityOperator';
  assert.equal(namesMutator(src(range, 'x', 'a < b', restore), 3, 'EqualityOperator'), true);
  assert.equal(namesMutator(src(range, 'x', 'a < b', '// Stryker restore all'), 3, 'x'), false);
  // File-wide (no restore below) is never a suppression.
  assert.equal(namesMutator(src(range, 'x', 'a < b'), 3, 'EqualityOperator'), false);
  assert.equal(
    namesMutator(src(range, '// Stryker restore EqualityOperator', 'a < b'), 3, 'EqualityOperator'),
    false
  );
  assert.equal(
    namesMutator(src(range, '// Stryker restore all', 'a < b'), 3, 'EqualityOperator'),
    false
  );
  assert.equal(
    namesMutator(
      src('{/* Stryker disable next-line EqualityOperator */}', 'a < b'),
      2,
      'EqualityOperator'
    ),
    true
  );
  assert.equal(namesMutator(undefined, 2, 'EqualityOperator'), false);

  // The recorded report with its two comments rewritten to `all`: both fail.
  const report = JSON.parse(readFileSync(reportFile('gate-suppressed'), 'utf8'));
  const entry = report.files['src/lib/validation.ts'];
  entry.source = entry.source.replace(
    /next-line (EqualityOperator|BooleanLiteral):/g,
    'next-line all:'
  );
  const { findings, suppressions } = reportFindings(plan, { api: report });
  assert.deepEqual(suppressions, []);
  assert.deepEqual(
    findings.map(f => [f.status, f.line, f.mutator, failsCheck(f)]),
    [
      ['Ignored', 12, 'EqualityOperator', true],
      ['Ignored', 21, 'BooleanLiteral', true],
    ]
  );
});
