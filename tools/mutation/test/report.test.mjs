// The reporter: a StrykerJS JSON report plus the plan in, findings, a summary
// and the comment out. The plan is always changed.diff's: validation.ts lines
// 12 and 20-22.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  COMMENT_MARKER,
  formatRuntime,
  planFromDiff,
  renderComment,
  reportFindings,
} from '../lib.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const plan = planFromDiff(readFileSync(path.join(FIXTURES, 'diffs', 'changed.diff'), 'utf8'));
const report = name =>
  JSON.parse(readFileSync(path.join(FIXTURES, 'reports', `${name}.json`), 'utf8'));
const run = name => reportFindings(plan, { api: report(name) });

const FILE = 'apps/api/src/lib/validation.ts';

test('mixed statuses: only changed lines count; uncovered first, then survived', () => {
  const { findings, summary } = run('mixed');
  assert.deepEqual(findings, [
    {
      project: 'api',
      file: FILE,
      line: 20,
      status: 'NoCoverage',
      mutator: 'BlockStatement',
      original:
        'if (!name) return false;\n  if (name.length > 100) return false;\n  return true;\n}',
      mutated: '{}',
    },
    {
      project: 'api',
      file: FILE,
      line: 21,
      status: 'NoCoverage',
      mutator: 'BooleanLiteral',
      original: 'false',
      mutated: 'true',
    },
    {
      project: 'api',
      file: FILE,
      line: 12,
      status: 'Survived',
      mutator: 'EqualityOperator',
      original: 't > 0',
      mutated: 't <= 0',
    },
    {
      project: 'api',
      file: FILE,
      line: 20,
      status: 'Survived',
      mutator: 'StringLiteral',
      original: '!name',
      mutated: '"a|b<c>"',
    },
  ]);
  // Line 5's survivor and cook-manager.ts are not on changed lines; the
  // Ignored mutant is not counted. Killed 1 and Timeout 1 are detected;
  // CompileError and RuntimeError are invalid.
  assert.deepEqual(summary, {
    mutants: 8,
    killed: 1,
    timeout: 1,
    survived: 2,
    uncovered: 2,
    invalid: 2,
    score: 33.3,
    runtimeMs: 65000,
    missing: [],
    failing: 4,
    static: 0,
    suppressed: 1,
  });
});

test('the findings comment: marker first, counts, a table and how to act', () => {
  const comment = renderComment(plan, run('mixed'));
  assert.equal(comment.split('\n')[0], COMMENT_MARKER);
  assert.match(comment, /\*\*2 uncovered, 2 survived\*\* on changed lines in `api`/);
  assert.match(
    comment,
    /Mutants: 8 \(killed 1, timed out 1, survived 2, uncovered 2, invalid 2\)\. Score: 33\.3%\. Runtime: 1m 05s\./
  );
  assert.match(comment, /^\*\*This check fails:\*\* 4 mutant\(s\) on changed lines/m);
  const rows = comment.split('\n').filter(l => l.startsWith('| **fails**'));
  assert.deepEqual(rows, [
    `| **fails** | uncovered | \`${FILE}\` | 20 | BlockStatement | <code>if (!name) return false; if (name.length &gt; 100) return false; return true; }</code> | <code>{}</code> |`,
    `| **fails** | uncovered | \`${FILE}\` | 21 | BooleanLiteral | <code>false</code> | <code>true</code> |`,
    `| **fails** | survived | \`${FILE}\` | 12 | EqualityOperator | <code>t &gt; 0</code> | <code>t &lt;= 0</code> |`,
    `| **fails** | survived | \`${FILE}\` | 20 | StringLiteral | <code>!name</code> | <code>"a&#124;b&lt;c&gt;"</code> |`,
  ]);
  // The suppressed mutant on line 22 is listed with its reason, not as a finding.
  assert.match(
    comment,
    new RegExp(
      `^\\| \`${FILE}\` \\| 22 \\| BooleanLiteral \\| fixture: returning false here is the early return above \\|$`,
      'm'
    )
  );
  assert.match(comment, /Stryker disable next-line/);
  assert.doesNotMatch(comment, /more not shown/);
});

test('all killed: no findings, and the comment says so', () => {
  const result = run('all-killed');
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.summary, {
    mutants: 2,
    killed: 1,
    timeout: 1,
    survived: 0,
    uncovered: 0,
    invalid: 0,
    score: 100,
    runtimeMs: 42000,
    missing: [],
    failing: 0,
    static: 0,
    suppressed: 0,
  });
  const comment = renderComment(plan, result);
  assert.equal(comment.split('\n')[0], COMMENT_MARKER);
  assert.match(
    comment,
    /No findings: every valid mutant on a changed line in `api` was killed or timed out\./
  );
  assert.match(comment, /Score: 100%\. Runtime: 42s\./);
  assert.match(comment, /^\*\*This check passes\.\*\*$/m);
  assert.doesNotMatch(comment, /\| Status \|/);
});

test('no mutants: zero counts, no score, and its own sentence', () => {
  const result = run('no-mutants');
  assert.deepEqual(result.findings, []);
  assert.equal(result.summary.mutants, 0);
  assert.equal(result.summary.score, null);
  const comment = renderComment(plan, result);
  assert.match(
    comment,
    /No mutants: the changed lines in `api` gave StrykerJS nothing to mutate\./
  );
  assert.match(comment, /Score: n\/a\. Runtime: 2s\./);
});

test('compile errors only: counted as invalid, no findings, no score; repo-relative keys match too', () => {
  const result = run('compile-errors-only');
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.summary, {
    mutants: 2,
    killed: 0,
    timeout: 0,
    survived: 0,
    uncovered: 0,
    invalid: 2,
    score: null,
    runtimeMs: null,
    missing: [],
    failing: 0,
    static: 0,
    suppressed: 0,
  });
  const comment = renderComment(plan, result);
  assert.match(comment, /Runtime: unknown\./);
  // Not one mutant was killed, so the comment must not say every mutant was.
  assert.doesNotMatch(comment, /killed\./);
  assert.match(
    comment,
    /No valid mutants: every mutant on a changed line in `api` failed to compile or run/
  );
});

test('more findings than the cap: the cap is listed, uncovered first, the rest counted', () => {
  const result = run('many');
  assert.equal(result.findings.length, 28);
  assert.deepEqual(
    result.findings.slice(0, 4).map(f => [f.status, f.mutated]),
    [
      ['NoCoverage', 'n0'],
      ['NoCoverage', 'n1'],
      ['NoCoverage', 'n2'],
      ['Survived', 'x0'],
    ]
  );
  const comment = renderComment(plan, result);
  const rows = comment.split('\n').filter(l => /^\| \*\*fails\*\* /.test(l));
  assert.equal(rows.length, 20);
  assert.match(comment, /…and 8 more not shown\./);
  assert.match(comment, /\*\*3 uncovered, 25 survived\*\*/);

  const small = renderComment(plan, result, { cap: 5 });
  assert.equal(small.split('\n').filter(l => /^\| \*\*fails\*\* /.test(l)).length, 5);
  assert.match(small, /…and 23 more not shown\./);
});

test('nothing to mutate: an empty plan has its own comment', () => {
  const comment = renderComment({ projects: [] }, null);
  assert.equal(
    comment,
    `${COMMENT_MARKER}\n## Mutation testing: changed lines\n\n` +
      '**This check passes.** Nothing to mutate: this pull request changes no non-test source in a covered project (`apps/api`, `apps/web`, `apps/data-pusher`, `apps/device-controller`).\n'
  );
});

test('a planned project with no report is an error, and so is a report with no files', () => {
  assert.throws(() => reportFindings(plan, {}), /no report for planned project api/);
  assert.throws(
    () => reportFindings(plan, { api: { schemaVersion: '2' } }),
    /not a StrykerJS JSON report/
  );
});

test('a planned file the report has no entry for is named, never read as a clean pass', () => {
  // StrykerJS leaves a file out when it made no mutants in it or the run did
  // not match it (wrong --mutate paths): the comment names it either way.
  const result = reportFindings(plan, {
    api: { files: { 'apps/api/src/other.ts': { source: '', mutants: [] } } },
  });
  assert.deepEqual(result.summary.missing, [FILE]);
  const comment = renderComment(plan, result);
  assert.match(comment, new RegExp(`\\*\\*Not in the StrykerJS report:\\*\\* \`${FILE}\`\\. `));
  assert.doesNotMatch(comment, /gave StrykerJS nothing to mutate/);
  assert.match(comment, /No mutants on the changed lines in `api` that the report has\./);
  // Relative keys (a report written from the project root) still match.
  assert.deepEqual(run('mixed').summary.missing, []);
});

test('a long original is cut to one line with an ellipsis', () => {
  const long = 'x'.repeat(200);
  const comment = renderComment(plan, {
    findings: [
      {
        project: 'api',
        file: FILE,
        line: 12,
        status: 'Survived',
        mutator: 'M',
        original: long,
        mutated: 'y',
      },
    ],
    summary: {
      mutants: 1,
      killed: 0,
      timeout: 0,
      survived: 1,
      uncovered: 0,
      invalid: 0,
      score: 0,
      runtimeMs: 0,
    },
  });
  assert.match(comment, new RegExp(`<code>${'x'.repeat(79)}…</code>`));
});

test('formatRuntime', () => {
  assert.equal(formatRuntime(null), 'unknown');
  assert.equal(formatRuntime(0), '0s');
  assert.equal(formatRuntime(59_400), '59s');
  assert.equal(formatRuntime(60_000), '1m 00s');
  assert.equal(formatRuntime(725_000), '12m 05s');
});
