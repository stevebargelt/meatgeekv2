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
        project: 'api',
        root: 'apps/api',
        files: [
          { path: 'apps/api/src/lib/cook-manager.ts', ranges: [[41, 42]] },
          { path: 'apps/api/src/lib/smoke-alarm.ts', ranges: [[1, 4]] },
        ],
        mutate: ['apps/api/src/lib/cook-manager.ts:41-42', 'apps/api/src/lib/smoke-alarm.ts:1-4'],
      },
    ],
  });
});

test('changed lines: a one-line change and a hunk that grows', () => {
  const plan = planFromDiff(diff('changed.diff'));
  assert.deepEqual(plan.projects[0].files, [
    {
      path: 'apps/api/src/lib/validation.ts',
      ranges: [
        [12, 12],
        [20, 22],
      ],
    },
  ]);
  assert.deepEqual(plan.projects[0].mutate, [
    'apps/api/src/lib/validation.ts:12-12',
    'apps/api/src/lib/validation.ts:20-22',
  ]);
});

test('deleted lines and a deleted file produce nothing', () => {
  assert.deepEqual(planFromDiff(diff('deleted.diff')), { projects: [] });
});

test('several hunks in several files: ranges per file, sorted, and a pure deletion skipped', () => {
  const ranges = changedRanges(diff('multi.diff'));
  assert.deepEqual(ranges.get('apps/api/src/lib/temperature-calculator.ts'), [
    [5, 5],
    [10, 11],
    [16, 16],
    [32, 34],
  ]);
  // Line 100 changed and line 101 added: one range.
  assert.deepEqual(ranges.get('apps/api/src/lib/cook-manager.ts'), [[100, 101]]);
  assert.deepEqual(planFromDiff(diff('multi.diff')).projects[0].mutate, [
    'apps/api/src/lib/cook-manager.ts:100-101',
    'apps/api/src/lib/temperature-calculator.ts:5-5',
    'apps/api/src/lib/temperature-calculator.ts:10-11',
    'apps/api/src/lib/temperature-calculator.ts:16-16',
    'apps/api/src/lib/temperature-calculator.ts:32-34',
  ]);
});

test('an added line that starts with "++ " is hunk content, not a file header', () => {
  // multi.diff's fourth hunk adds `++ not a header...`, which the diff shows
  // as `+++ not a header...`. Read as a header, it would rename the file.
  const files = [...changedRanges(diff('multi.diff')).keys()];
  assert.deepEqual(files, [
    'apps/api/src/lib/temperature-calculator.ts',
    'apps/api/src/lib/cook-manager.ts',
  ]);
});

test('a renamed file: the new path with its changed lines; a pure rename gives nothing', () => {
  assert.deepEqual(planFromDiff(diff('renamed.diff')).projects, [
    {
      project: 'api',
      root: 'apps/api',
      files: [{ path: 'apps/api/src/lib/validators.ts', ranges: [[7, 7]] }],
      mutate: ['apps/api/src/lib/validators.ts:7-7'],
    },
  ]);
});

test('files outside covered projects, and non-source files inside one, produce nothing', () => {
  // libs/api-interfaces, libs/utils, a project whose name only starts with
  // apps/api, apps/api's jest config and README.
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

test('several covered projects come in list order, each with its own repo-relative paths', () => {
  const projects = [
    { name: 'api', root: 'apps/api' },
    { name: 'utils', root: 'libs/utils' },
  ];
  const text = diff('uncovered-project.diff') + diff('changed.diff');
  const plan = planFromDiff(text, projects);
  assert.deepEqual(
    plan.projects.map(p => [p.project, p.mutate]),
    [
      ['api', ['apps/api/src/lib/validation.ts:12-12', 'apps/api/src/lib/validation.ts:20-22']],
      ['utils', ['libs/utils/src/lib/date-utils.ts:4-4']],
    ]
  );
});

test('a quoted path (git quotes unusual names) is unquoted', () => {
  const text = [
    'diff --git "a/apps/api/src/lib/sp ace.ts" "b/apps/api/src/lib/sp ace.ts"',
    '--- "a/apps/api/src/lib/sp ace.ts"',
    '+++ "b/apps/api/src/lib/sp ace.ts"',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    '',
  ].join('\n');
  assert.deepEqual([...changedRanges(text).keys()], ['apps/api/src/lib/sp ace.ts']);
});

test('projectForSource: only TypeScript under src/ of a covered project', () => {
  const yes = ['apps/api/src/index.ts', 'apps/api/src/lib/cook-manager.ts'];
  const no = [
    'apps/api/jest.config.ts',
    'apps/api/src/lib/notes.md',
    'apps/api/src/lib/x.spec.ts',
    'apps/api/src/lib/x.emulator.spec.ts',
    'apps/api/src/test/helper.ts',
    'apps/apix/src/lib/x.ts',
  ];
  for (const f of yes) assert.equal(projectForSource(f)?.name, 'api', f);
  for (const f of no) assert.equal(projectForSource(f), null, f);
});

test('the entry points each Stryker config leaves out are never planned', () => {
  // --mutate replaces the config's mutate list, so its exclusions must be repeated here.
  for (const f of [
    'apps/api/src/main.ts',
    'apps/web/src/main.tsx',
    'apps/web/src/silent-renew/main.ts',
    'apps/web/src/test/render.tsx',
  ]) {
    assert.equal(projectForSource(f), null, f);
  }
  assert.equal(projectForSource('apps/api/src/functions/main-helpers.ts')?.name, 'api');
  assert.equal(projectForSource('apps/web/src/silent-renew/renew.ts')?.name, 'web');
  assert.equal(projectForSource('apps/web/src/App.tsx')?.name, 'web');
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
