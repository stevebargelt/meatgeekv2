// #417 (part of #409): the Go modules. The planner reads Go source out of a
// diff, and the reporter reads Gremlins 0.6 JSON reports (`gremlins unleash
// -o FILE`) into the same findings and comment as StrykerJS's. The plan is
// go.diff's: data-pusher's internal/wire/mapper.go lines 10 and 21-22, and
// device-controller's internal/rtd/rtd.go lines 50-51.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  COMMENT_MARKER,
  gremlinsCode,
  planFromDiff,
  projectForSource,
  renderComment,
  reportFindings,
} from '../lib.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const goPlan = planFromDiff(readFileSync(path.join(FIXTURES, 'diffs', 'go.diff'), 'utf8'));
const report = name =>
  JSON.parse(readFileSync(path.join(FIXTURES, 'reports', `${name}.json`), 'utf8'));

const FILE = 'apps/data-pusher/internal/wire/mapper.go';
/** mapper.go as the pull request leaves it, around the planned lines. */
const MAPPER = Object.assign(Array(30).fill('\t// ...'), {
  9: '\tif r.Temp >= 0 {',
  14: '\treturn a * b',
  20: '\ttotal += r.Temp',
  21: '\tn++',
}).join('\n');
/** The plan for data-pusher alone (go.diff also plans device-controller). */
const plan = { projects: goPlan.projects.filter(p => p.project === 'data-pusher') };
const run = (name, sources = { [FILE]: MAPPER }) =>
  reportFindings(plan, { 'data-pusher': report(name) }, { sources });

test('Go source: .go files of each module, never tests, test helpers, testdata or fakes', () => {
  assert.deepEqual(
    goPlan.projects.map(p => [p.project, p.root, p.files]),
    [
      [
        'data-pusher',
        'apps/data-pusher',
        [
          {
            path: FILE,
            ranges: [
              [10, 10],
              [21, 22],
            ],
          },
        ],
      ],
      [
        'device-controller',
        'apps/device-controller',
        [{ path: 'apps/device-controller/internal/rtd/rtd.go', ranges: [[50, 51]] }],
      ],
    ]
  );
  assert.equal(projectForSource('apps/data-pusher/cmd/main.go')?.name, 'data-pusher');
  assert.equal(projectForSource('apps/device-controller/main.go')?.name, 'device-controller');
  for (const notSource of [
    'apps/data-pusher/internal/wire/mapper_test.go',
    'apps/data-pusher/internal/iothub/iothubtest/broker.go',
    'apps/data-pusher/internal/rtd/testdata/gen.go',
    'apps/data-pusher/vendor/x/y.go',
    'apps/data-pusher/go.mod',
    'apps/device-controller/test-main.go',
  ]) {
    assert.equal(projectForSource(notSource), null, notSource);
  }
});

test('Gremlins mixed statuses: only changed lines count; uncovered first, with the code', () => {
  const { findings, summary } = run('gremlins-mixed');
  assert.deepEqual(findings, [
    {
      project: 'data-pusher',
      file: FILE,
      line: 21,
      status: 'NoCoverage',
      mutator: 'INVERT_ASSIGNMENTS',
      original: 'total += r.Temp',
      mutated: 'total -= r.Temp',
    },
    {
      project: 'data-pusher',
      file: FILE,
      line: 10,
      status: 'Survived',
      mutator: 'CONDITIONALS_BOUNDARY',
      original: 'if r.Temp >= 0 {',
      mutated: 'if r.Temp > 0 {',
    },
  ]);
  // Line 15's survivor and messageid.go are not on changed lines; SKIPPED
  // (outside --diff) is not counted. KILLED and TIMED OUT are detected; NOT
  // VIABLE is invalid. The runtime is Gremlins' elapsed_time.
  assert.deepEqual(summary, {
    mutants: 5,
    killed: 1,
    timeout: 1,
    survived: 1,
    uncovered: 1,
    invalid: 1,
    score: 50,
    runtimeMs: 83400,
    missing: [],
    failing: 2,
    static: 0,
    suppressed: 0,
  });
});

test('the Gremlins comment: the same table, and how to treat an equivalent Go mutant', () => {
  const comment = renderComment(plan, run('gremlins-mixed'));
  assert.equal(comment.split('\n')[0], COMMENT_MARKER);
  assert.match(comment, /\*\*1 uncovered, 1 survived\*\* on changed lines in `data-pusher`/);
  assert.match(comment, /Score: 50%\. Runtime: 1m 23s\./);
  const rows = comment.split('\n').filter(l => /^\| \*\*fails\*\* /.test(l));
  assert.deepEqual(rows, [
    `| **fails** | uncovered | \`${FILE}\` | 21 | INVERT_ASSIGNMENTS | <code>total += r.Temp</code> | <code>total -= r.Temp</code> |`,
    `| **fails** | survived | \`${FILE}\` | 10 | CONDITIONALS_BOUNDARY | <code>if r.Temp &gt;= 0 {</code> | <code>if r.Temp &gt; 0 {</code> |`,
  ]);
  assert.match(comment, /Gremlins \(Go\) has no suppression comment/);
  assert.match(comment, /docs\/development\/mutation-testing\.md`, which this check reads/);
});

test('Gremlins all killed: no findings, and the comment says so', () => {
  const result = run('gremlins-all-killed');
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.summary, {
    mutants: 2,
    killed: 2,
    timeout: 0,
    survived: 0,
    uncovered: 0,
    invalid: 0,
    score: 100,
    runtimeMs: 12000,
    missing: [],
    failing: 0,
    static: 0,
    suppressed: 0,
  });
  assert.match(
    renderComment(plan, result),
    /No findings: every valid mutant on a changed line in `data-pusher` was killed or timed out\./
  );
});

test('Gremlins not covered: every mutant uncovered, score 0', () => {
  const { findings, summary } = run('gremlins-not-covered');
  assert.deepEqual(
    findings.map(f => [f.status, f.line, f.mutated]),
    [
      ['NoCoverage', 10, 'if r.Temp > 0 {'],
      ['NoCoverage', 10, 'if r.Temp < 0 {'],
      ['NoCoverage', 21, 'total -= r.Temp'],
    ]
  );
  assert.equal(summary.uncovered, 3);
  assert.equal(summary.score, 0);
});

test('Gremlins no mutants on the changed lines: zero counts and its own sentence', () => {
  const result = run('gremlins-no-mutants');
  assert.deepEqual(result.findings, []);
  assert.equal(result.summary.mutants, 0);
  assert.equal(result.summary.score, null);
  assert.match(
    renderComment(plan, result),
    /No mutants: the changed lines in `data-pusher` gave Gremlins nothing to mutate\./
  );
});

test('a SKIPPED mutant on a changed line is an error: Gremlins saw another diff', () => {
  // What a run looks like when git printed repo-relative paths to Gremlins in
  // a module root: every mutant skipped, which must not read as "no mutants".
  assert.throws(
    () => run('gremlins-skipped-changed'),
    /Gremlins skipped 2 mutant\(s\) on changed lines of data-pusher \(apps\/data-pusher\/internal\/wire\/mapper\.go:10, apps\/data-pusher\/internal\/wire\/mapper\.go:10\): its --diff did not see the lines the plan did/
  );
});

test('a planned Go file Gremlins made no mutants in is named as missing from its report', () => {
  const result = reportFindings(goPlan, {
    'data-pusher': report('gremlins-mixed'),
    'device-controller': { go_module: 'm', files: [] },
  });
  assert.deepEqual(result.summary.missing, ['apps/device-controller/internal/rtd/rtd.go']);
  assert.match(
    renderComment(goPlan, result),
    /\*\*Not in the Gremlins report:\*\* `apps\/device-controller\/internal\/rtd\/rtd\.go`\./
  );
});

test('without the source, a Go finding shows its mutant type', () => {
  const { findings } = run('gremlins-mixed', {});
  assert.deepEqual(
    findings.map(f => [f.original, f.mutated]),
    [
      ['', 'INVERT_ASSIGNMENTS'],
      ['', 'CONDITIONALS_BOUNDARY'],
    ]
  );
});

test("Gremlins' token swaps: the longest token at the column, per mutant type", () => {
  const swap = (line, column, type) => gremlinsCode(line, column, type).mutated;
  assert.equal(swap('x <= y', 3, 'CONDITIONALS_BOUNDARY'), 'x < y');
  assert.equal(swap('x <= y', 3, 'CONDITIONALS_NEGATION'), 'x > y');
  assert.equal(swap('a && b || c', 8, 'INVERT_LOGICAL'), 'a && b && c');
  assert.equal(swap('x <<= 2', 3, 'INVERT_BWASSIGN'), 'x >>= 2');
  assert.equal(swap('x <<= 2', 3, 'REMOVE_SELF_ASSIGNMENTS'), 'x = 2');
  assert.equal(swap('x &^ y', 3, 'INVERT_BITWISE'), 'x & y');
  assert.equal(swap('return -x', 8, 'INVERT_NEGATIVES'), 'return +x');
  assert.equal(swap('i--', 2, 'INCREMENT_DECREMENT'), 'i++');
  assert.equal(swap('\t\tbreak', 3, 'INVERT_LOOPCTRL'), 'continue');
  // A column that is not on a token the type mutates: the type, not a guess.
  assert.equal(swap('x + y', 1, 'ARITHMETIC_BASE'), 'ARITHMETIC_BASE');
});

test('a report of the wrong shape for its project is an error', () => {
  assert.throws(
    () => reportFindings(plan, { 'data-pusher': report('mixed') }),
    /not a Gremlins JSON report/
  );
  assert.throws(
    () =>
      reportFindings(
        planFromDiff(readFileSync(path.join(FIXTURES, 'diffs', 'changed.diff'), 'utf8')),
        {
          api: report('gremlins-mixed'),
        }
      ),
    /not a StrykerJS JSON report/
  );
});
