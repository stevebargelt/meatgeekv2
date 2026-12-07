import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BASELINE_RULES, compare, inScope, prune, report, tally, toScopes } from '../lib.mjs';

const ROOT = '/repo';
const ASSERT = '@typescript-eslint/consistent-type-assertions';
const FLOAT = '@typescript-eslint/no-floating-promises';

const msg = (ruleId, line = 1, severity = 2) => ({
  ruleId,
  severity,
  line,
  column: 3,
  message: `${ruleId} here`,
});

// Lints, compares and reports, the way check.mjs does after ESLint returns.
function check(results, baseline, scopes = ['apps/web']) {
  const { counts, locations, errors } = tally(results, ROOT);
  const { added, stale } = compare(baseline, counts, scopes);
  return report({ added, stale, errors, locations });
}

test('the baseline covers the issue’s seven rules', () => {
  assert.deepEqual([...BASELINE_RULES].sort(), [
    '@typescript-eslint/consistent-type-assertions',
    '@typescript-eslint/no-explicit-any',
    '@typescript-eslint/no-floating-promises',
    '@typescript-eslint/no-misused-promises',
    '@typescript-eslint/no-non-null-assertion',
    '@typescript-eslint/only-throw-error',
    '@typescript-eslint/switch-exhaustiveness-check',
  ]);
});

test('passes when every file holds exactly its recorded counts', () => {
  const results = [
    { filePath: '/repo/apps/web/src/a.ts', messages: [msg(ASSERT, 1), msg(ASSERT, 2)] },
  ];
  const r = check(results, { 'apps/web/src/a.ts': { [ASSERT]: 2 } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.lines, []);
});

test('fails when a baselined file gains a violation, naming where they are', () => {
  const results = [
    {
      filePath: '/repo/apps/web/src/a.ts',
      messages: [msg(ASSERT, 1), msg(ASSERT, 2), msg(ASSERT, 9)],
    },
  ];
  const r = check(results, { 'apps/web/src/a.ts': { [ASSERT]: 2 } });
  assert.equal(r.ok, false);
  assert.equal(r.lines.length, 1);
  assert.match(
    r.lines[0],
    /^apps\/web\/src\/a\.ts {2}@typescript-eslint\/consistent-type-assertions: 3 violations, the baseline allows 2\./
  );
  assert.match(r.lines[0], /At 1:3, 2:3, 9:3\.$/);
});

test('fails on a violation in a file the baseline does not name', () => {
  const results = [{ filePath: '/repo/apps/web/src/new.ts', messages: [msg(FLOAT, 4)] }];
  const r = check(results, {});
  assert.equal(r.ok, false);
  assert.match(
    r.lines[0],
    /new\.ts {2}@typescript-eslint\/no-floating-promises: 1 violations, the baseline allows 0/
  );
});

test('counts a baseline rule an eslint-disable comment silences, and no other silenced rule', () => {
  const results = [
    {
      filePath: '/repo/apps/web/src/a.ts',
      messages: [],
      suppressedMessages: [
        msg('@typescript-eslint/no-non-null-assertion', 3),
        msg('no-console', 4),
      ],
    },
  ];
  const r = check(results, {});
  assert.equal(r.ok, false);
  assert.equal(r.lines.length, 1);
  assert.match(
    r.lines[0],
    /no-non-null-assertion: 1 violations, the baseline allows 0\. .* At 3:3\.$/
  );
});

test('fails on a new rule in a file the baseline names for another rule', () => {
  const results = [{ filePath: '/repo/apps/web/src/a.ts', messages: [msg(ASSERT), msg(FLOAT)] }];
  const r = check(results, { 'apps/web/src/a.ts': { [ASSERT]: 1 } });
  assert.equal(r.ok, false);
  assert.equal(r.lines.length, 1);
  assert.match(r.lines[0], /no-floating-promises/);
});

test('fails on a stale entry: a count above today’s', () => {
  const results = [{ filePath: '/repo/apps/web/src/a.ts', messages: [msg(ASSERT)] }];
  const r = check(results, { 'apps/web/src/a.ts': { [ASSERT]: 2 } });
  assert.equal(r.ok, false);
  assert.match(
    r.lines[0],
    /1 violations, the baseline records 2\. Lower it: node tools\/lint-baseline\/check\.mjs --prune$/
  );
});

test('fails on a stale entry for a file that is gone or now clean', () => {
  const results = [{ filePath: '/repo/apps/web/src/a.ts', messages: [] }];
  const r = check(results, {
    'apps/web/src/a.ts': { [ASSERT]: 1 },
    'apps/web/src/deleted.ts': { [FLOAT]: 1 },
  });
  assert.equal(r.ok, false);
  assert.equal(r.lines.length, 2);
});

test('judges only the projects it linted', () => {
  const results = [{ filePath: '/repo/apps/web/src/a.ts', messages: [] }];
  const r = check(results, { 'apps/api/src/b.ts': { [ASSERT]: 5 } }, ['apps/web']);
  assert.equal(r.ok, true);
});

test('scopes match whole directories, not prefixes', () => {
  assert.equal(inScope('apps/web/src/a.ts', ['apps/web']), true);
  assert.equal(inScope('apps/web-e2e/src/a.ts', ['apps/web']), false);
  assert.equal(inScope('apps/web-e2e/src/a.ts', ['apps/web-e2e/']), true);
});

test('a root named with ./, a trailing slash, an absolute path or from a subdirectory still judges its files', () => {
  const want = ['apps/web'];
  assert.deepEqual(toScopes(['apps/web'], ROOT, ROOT), want);
  assert.deepEqual(toScopes(['./apps/web/'], ROOT, ROOT), want);
  assert.deepEqual(toScopes(['/repo/apps/web'], '/elsewhere', ROOT), want);
  assert.deepEqual(toScopes(['web'], '/repo/apps', ROOT), want);
  const results = [{ filePath: '/repo/apps/web/src/a.ts', messages: [msg(ASSERT)] }];
  assert.equal(check(results, {}, toScopes(['./apps/web/'], ROOT, ROOT)).ok, false);
});

test('any other error fails without a baseline, a warning does not', () => {
  const results = [
    {
      filePath: '/repo/apps/web/src/a.ts',
      messages: [msg('@nx/enforce-module-boundaries', 7), msg('no-console', 8, 1)],
    },
  ];
  const { errors, warnings } = tally(results, ROOT);
  assert.equal(warnings, 1);
  const r = check(results, {});
  assert.equal(r.ok, false);
  assert.deepEqual(r.lines, [
    'apps/web/src/a.ts:7:3  error  @nx/enforce-module-boundaries here  @nx/enforce-module-boundaries',
  ]);
  assert.equal(errors.length, 1);
});

test('a parsing error fails', () => {
  const results = [
    {
      filePath: '/repo/apps/web/x.ts',
      messages: [{ ruleId: null, fatal: true, severity: 2, message: 'Parsing error' }],
    },
  ];
  const r = check(results, {});
  assert.equal(r.ok, false);
  assert.match(r.lines[0], /Parsing error {2}\(fatal\)$/);
});

test('prune lowers and removes in-scope entries, and never raises or adds one', () => {
  const baseline = {
    'apps/web/a.ts': { [ASSERT]: 3, [FLOAT]: 1 },
    'apps/web/b.ts': { [ASSERT]: 1 },
    'apps/api/c.ts': { [ASSERT]: 4 },
  };
  const counts = { 'apps/web/a.ts': { [ASSERT]: 5 }, 'apps/web/new.ts': { [FLOAT]: 2 } };
  assert.deepEqual(prune(baseline, counts, ['apps/web']), {
    'apps/web/a.ts': { [ASSERT]: 3 },
    'apps/api/c.ts': { [ASSERT]: 4 },
  });
});
