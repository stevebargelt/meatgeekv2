// The planner: a unified diff in, per covered project the changed line ranges
// of non-test source out. Each test reads a fixture diff and checks the plan.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { changedRanges, mergeRanges, planFromDiff, projectForSource } from '../lib.mjs';

const DIFFS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'diffs');
const diff = name => readFileSync(path.join(DIFFS, name), 'utf8');

test('added lines: a new file and an insertion into an existing one', () => {
  assert.deepEqual(planFromDiff(diff('added.diff')), {
    projects: [
      {
        project: 'data-models',
        root: 'libs/data-models',
        files: [
          { path: 'libs/data-models/src/lib/cook-manager.ts', ranges: [[41, 42]] },
          { path: 'libs/data-models/src/lib/smoke-alarm.ts', ranges: [[1, 4]] },
        ],
        mutate: ['src/lib/cook-manager.ts:41-42', 'src/lib/smoke-alarm.ts:1-4'],
      },
    ],
  });
});

test('changed lines: a one-line change and a hunk that grows', () => {
  const plan = planFromDiff(diff('changed.diff'));
  assert.deepEqual(plan.projects[0].files, [
    {
      path: 'libs/data-models/src/lib/validation.ts',
      ranges: [
        [12, 12],
        [20, 22],
      ],
    },
  ]);
  assert.deepEqual(plan.projects[0].mutate, [
    'src/lib/validation.ts:12-12',
    'src/lib/validation.ts:20-22',
  ]);
});

test('deleted lines and a deleted file produce nothing', () => {
  assert.deepEqual(planFromDiff(diff('deleted.diff')), { projects: [] });
});

test('several hunks in several files: ranges per file, sorted, and a pure deletion skipped', () => {
  const ranges = changedRanges(diff('multi.diff'));
  assert.deepEqual(ranges.get('libs/data-models/src/lib/temperature-calculator.ts'), [
    [5, 5],
    [10, 11],
    [16, 16],
    [32, 34],
  ]);
  // Line 100 changed and line 101 added: one range.
  assert.deepEqual(ranges.get('libs/data-models/src/lib/cook-manager.ts'), [[100, 101]]);
  assert.deepEqual(planFromDiff(diff('multi.diff')).projects[0].mutate, [
    'src/lib/cook-manager.ts:100-101',
    'src/lib/temperature-calculator.ts:5-5',
    'src/lib/temperature-calculator.ts:10-11',
    'src/lib/temperature-calculator.ts:16-16',
    'src/lib/temperature-calculator.ts:32-34',
  ]);
});

test('an added line that starts with "++ " is hunk content, not a file header', () => {
  // multi.diff's fourth hunk adds `++ not a header...`, which the diff shows
  // as `+++ not a header...`. Read as a header, it would rename the file.
  const files = [...changedRanges(diff('multi.diff')).keys()];
  assert.deepEqual(files, [
    'libs/data-models/src/lib/temperature-calculator.ts',
    'libs/data-models/src/lib/cook-manager.ts',
  ]);
});

test('a renamed file: the new path with its changed lines; a pure rename gives nothing', () => {
  assert.deepEqual(planFromDiff(diff('renamed.diff')).projects, [
    {
      project: 'data-models',
      root: 'libs/data-models',
      files: [{ path: 'libs/data-models/src/lib/validators.ts', ranges: [[7, 7]] }],
      mutate: ['src/lib/validators.ts:7-7'],
    },
  ]);
});

test('files outside covered projects, and non-source files inside one, produce nothing', () => {
  // apps/api, libs/utils, a project whose name only starts with data-models,
  // data-models' jest config and README.
  assert.equal(changedRanges(diff('uncovered-project.diff')).size, 5);
  assert.deepEqual(planFromDiff(diff('uncovered-project.diff')), { projects: [] });
});

test('test files, emulator specs, test helpers, generated code, declarations and mocks produce nothing', () => {
  assert.equal(changedRanges(diff('test-files.diff')).size, 8);
  assert.deepEqual(planFromDiff(diff('test-files.diff')), { projects: [] });
});

test('an empty diff is an empty plan', () => {
  assert.deepEqual(planFromDiff(diff('empty.diff')), { projects: [] });
});

test('several covered projects come in list order, each with its own project-relative paths', () => {
  const projects = [
    { name: 'data-models', root: 'libs/data-models' },
    { name: 'utils', root: 'libs/utils' },
  ];
  const text = diff('uncovered-project.diff') + diff('changed.diff');
  const plan = planFromDiff(text, projects);
  assert.deepEqual(
    plan.projects.map(p => [p.project, p.mutate]),
    [
      ['data-models', ['src/lib/validation.ts:12-12', 'src/lib/validation.ts:20-22']],
      ['utils', ['src/lib/date-utils.ts:4-4']],
    ]
  );
});

test('a quoted path (git quotes unusual names) is unquoted', () => {
  const text = [
    'diff --git "a/libs/data-models/src/lib/sp ace.ts" "b/libs/data-models/src/lib/sp ace.ts"',
    '--- "a/libs/data-models/src/lib/sp ace.ts"',
    '+++ "b/libs/data-models/src/lib/sp ace.ts"',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    '',
  ].join('\n');
  assert.deepEqual([...changedRanges(text).keys()], ['libs/data-models/src/lib/sp ace.ts']);
});

test('projectForSource: only TypeScript under src/ of a covered project', () => {
  const yes = ['libs/data-models/src/index.ts', 'libs/data-models/src/lib/cook-manager.ts'];
  const no = [
    'libs/data-models/jest.config.ts',
    'libs/data-models/src/lib/notes.md',
    'libs/data-models/src/lib/x.spec.ts',
    'libs/data-models/src/lib/x.emulator.spec.ts',
    'libs/data-models/src/test/helper.ts',
    'libs/data-modelsx/src/lib/x.ts',
  ];
  for (const f of yes) assert.equal(projectForSource(f)?.name, 'data-models', f);
  for (const f of no) assert.equal(projectForSource(f), null, f);
});

test('mergeRanges joins overlapping and adjacent ranges only', () => {
  assert.deepEqual(
    mergeRanges([
      [10, 12],
      [1, 2],
      [3, 3],
      [5, 6],
      [11, 15],
    ]),
    [
      [1, 3],
      [5, 6],
      [10, 15],
    ]
  );
});
