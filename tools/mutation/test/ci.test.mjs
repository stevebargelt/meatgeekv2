// ci.mjs, the workflow's two steps, end to end with fake `npx` and `gh` on
// PATH: `pr` runs each planned project's mutate target on its ranges only and
// writes the comment; `comment` creates or updates the one marked comment.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMMENT_MARKER } from '../lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CI = path.join(HERE, '..', 'ci.mjs');
const DIFFS = path.join(HERE, 'fixtures', 'diffs');
const REPORTS = path.join(HERE, 'fixtures', 'reports');

// A fake command, configured by fake.json next to it (not the environment, so
// test-repeat's env scan sees no unlisted variable): logs its arguments (one
// JSON line per call to LOG) and exits EXIT when set; for npx, copies REPORT
// to the project's report path; for gh, prints COMMENTS for the list call.
const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'fake.json'), 'utf8'));
let args = process.argv.slice(2);
if (path.basename(process.argv[1]) === 'gremlins') {
  // Where it ran and the git setting it ran with, then its arguments.
  // As git itself sees it, the way Gremlins' own \`git diff\` will.
  const git = (cfg.GIT_KEYS || ['diff.relative', 'diff.context']).map(key => {
    const r = require('child_process').spawnSync('git', ['config', '--get', key], {
      encoding: 'utf8',
    });
    return key + '=' + (r.stdout || '').trim();
  });
  args = ['gremlins', path.relative(cfg.ROOT, process.cwd()), ...git, ...args];
}
fs.appendFileSync(cfg.LOG, JSON.stringify(args) + '\\n');
if (cfg.EXIT) process.exit(Number(cfg.EXIT));
if (args[0] === 'gremlins' && cfg.GO_REPORT) {
  fs.copyFileSync(cfg.GO_REPORT, args[args.indexOf('--output') + 1]);
}
if (args[0] === 'nx' && cfg.REPORT) {
  const project = args[2].split(':')[0];
  const out = 'reports/stryker/' + project + '/mutation.json';
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.copyFileSync(cfg.REPORT, out);
}
if (args[0] === 'api' && !args.includes('-X')) process.stdout.write(cfg.COMMENTS || '[]');
`;

function withRepo(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mutation-ci-'));
  try {
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    for (const name of ['npx', 'gh', 'gremlins']) {
      writeFileSync(path.join(bin, name), FAKE);
      chmodSync(path.join(bin, name), 0o755);
    }
    for (const p of ['api', 'web']) {
      mkdirSync(path.join(dir, 'apps', p), { recursive: true });
      writeFileSync(
        path.join(dir, 'apps', p, 'stryker.config.json'),
        JSON.stringify({ jsonReporter: { fileName: `reports/stryker/${p}/mutation.json` } })
      );
    }
    for (const m of ['data-pusher', 'device-controller']) {
      mkdirSync(path.join(dir, 'apps', m), { recursive: true });
    }
    const log = path.join(dir, 'calls.log');
    const run = (args, fake = {}, env = {}) => {
      const cfg = { LOG: log, ROOT: dir };
      for (const [k, v] of Object.entries(fake)) cfg[k.replace(/^FAKE_/, '')] = v;
      writeFileSync(path.join(bin, 'fake.json'), JSON.stringify(cfg));
      return spawnSync(process.execPath, [CI, ...args], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
      });
    };
    const calls = () =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map(l => JSON.parse(l))
        : [];
    return fn({ dir, run, calls });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('pr runs the mutate target on the planned ranges only and writes the comment', () =>
  withRepo(({ dir, run, calls }) => {
    const out = path.join(dir, 'out');
    const r = run(['pr', '--diff', path.join(DIFFS, 'changed.diff'), '--out', out], {
      FAKE_REPORT: path.join(REPORTS, 'mixed.json'),
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(calls(), [
      [
        'nx',
        'run',
        'api:mutate',
        '--mutate',
        'apps/api/src/lib/validation.ts:12-12,apps/api/src/lib/validation.ts:20-22',
      ],
    ]);
    const comment = readFileSync(path.join(out, 'comment.md'), 'utf8');
    assert.ok(comment.startsWith(COMMENT_MARKER), comment);
    const summary = JSON.parse(readFileSync(path.join(out, 'summary.json'), 'utf8'));
    assert.equal(summary.nothingToMutate, false);
    assert.ok(summary.findings > 0, JSON.stringify(summary));
    assert.equal(typeof summary.runtimeMs, 'number');
    assert.ok(Array.isArray(JSON.parse(readFileSync(path.join(out, 'findings.json'), 'utf8'))));
    assert.deepEqual(
      JSON.parse(readFileSync(path.join(out, 'plan.json'), 'utf8')).projects.map(p => p.project),
      ['api']
    );
  }));

test('pr runs Gremlins in each planned Go module, in diff mode, with its tags and exclusions', () =>
  withRepo(({ dir, run, calls }) => {
    const out = path.join(dir, 'out');
    const r = run(
      ['pr', '--diff', path.join(DIFFS, 'go.diff'), '--out', out, '--base', 'origin/main'],
      { FAKE_GO_REPORT: path.join(REPORTS, 'gremlins-mixed.json') }
    );
    assert.equal(r.status, 0, r.stderr);
    const helpers = [
      ...['--exclude-files', '_test\\.go$'],
      ...['--exclude-files', '(^|/)[a-z0-9_]+test/'],
      ...['--exclude-files', '(^|/)(testdata|vendor)/'],
    ];
    const report = m => ['--output', path.join(dir, 'reports', 'gremlins', m, 'gremlins.json')];
    assert.deepEqual(calls(), [
      [
        'gremlins',
        path.join('apps', 'data-pusher'),
        'diff.relative=true',
        'diff.context=0',
        ...['unleash', '--diff', 'origin/main', ...helpers, ...report('data-pusher'), '.'],
      ],
      [
        'gremlins',
        path.join('apps', 'device-controller'),
        'diff.relative=true',
        'diff.context=0',
        ...['unleash', '--diff', 'origin/main', '--tags', 'testserver', ...helpers],
        ...['--exclude-files', '^test-main\\.go$', ...report('device-controller'), '.'],
      ],
    ]);
    const summary = JSON.parse(readFileSync(path.join(out, 'summary.json'), 'utf8'));
    // The fixture is data-pusher's: device-controller's rtd.go is not in it.
    assert.equal(summary.mutants, 5);
    assert.deepEqual(summary.missing, ['apps/device-controller/internal/rtd/rtd.go']);
    const comment = readFileSync(path.join(out, 'comment.md'), 'utf8');
    assert.match(comment, /on changed lines in `data-pusher`, `device-controller`/);
  }));

test('pr defaults the Gremlins base to HEAD^1, and a failed Gremlins run fails the run', () =>
  withRepo(({ dir, run, calls }) => {
    const r = run(['pr', '--diff', path.join(DIFFS, 'go.diff'), '--out', 'out'], {
      FAKE_EXIT: '3',
    });
    assert.equal(r.status, 1);
    assert.deepEqual(calls()[0].slice(4, 7), ['unleash', '--diff', 'HEAD^1']);
    assertFailedRun(dir, /gremlins in apps\/data-pusher exited 3/);
  }));

// Gremlins' git settings go after the caller's GIT_CONFIG_* entries, never
// over them.
test('pr appends the Gremlins git settings to GIT_CONFIG_* the caller already set', () =>
  withRepo(({ dir, run, calls }) => {
    const r = run(
      ['pr', '--diff', path.join(DIFFS, 'go.diff'), '--out', path.join(dir, 'out')],
      {
        FAKE_GO_REPORT: path.join(REPORTS, 'gremlins-mixed.json'),
        FAKE_GIT_KEYS: ['caller.kept', 'diff.relative', 'diff.context'],
      },
      { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'caller.kept', GIT_CONFIG_VALUE_0: 'yes' }
    );
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(calls()[0].slice(2, 5), [
      'caller.kept=yes',
      'diff.relative=true',
      'diff.context=0',
    ]);
  }));

test('pr fails when Gremlins wrote no report, never reading one an earlier run left', () =>
  withRepo(({ dir, run }) => {
    const stale = path.join(dir, 'reports', 'gremlins', 'data-pusher', 'gremlins.json');
    mkdirSync(path.dirname(stale), { recursive: true });
    writeFileSync(stale, JSON.stringify({ go_module: 'm', files: [] }));
    const r = run(['pr', '--diff', path.join(DIFFS, 'go.diff'), '--out', 'out']);
    assert.equal(r.status, 1);
    assertFailedRun(dir, /wrote no Gremlins report/);
  }));

test('pr deletes a report left from an earlier run before StrykerJS runs', () =>
  withRepo(({ dir, run }) => {
    mkdirSync(path.join(dir, 'reports', 'stryker', 'api'), { recursive: true });
    writeFileSync(path.join(dir, 'reports', 'stryker', 'api', 'mutation.json'), '{}');
    // The fake writes no report, so a stale one must not be read.
    const r = run(['pr', '--diff', path.join(DIFFS, 'changed.diff'), '--out', 'out']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /no StrykerJS report/);
    assertFailedRun(dir, /no StrykerJS report/);
  }));

test('pr with nothing to mutate runs no StrykerJS and says so', () =>
  withRepo(({ dir, run, calls }) => {
    const r = run(['pr', '--diff', path.join(DIFFS, 'test-files.diff'), '--out', 'out']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(calls(), []);
    const summary = JSON.parse(readFileSync(path.join(dir, 'out', 'summary.json'), 'utf8'));
    assert.equal(summary.nothingToMutate, true);
    assert.ok(readFileSync(path.join(dir, 'out', 'comment.md'), 'utf8').startsWith(COMMENT_MARKER));
  }));

// A failed run must not leave an earlier push's findings reading as current:
// it writes a marked comment that says it failed, and no findings.
function assertFailedRun(dir, reason) {
  const out = path.join(dir, 'out');
  const comment = readFileSync(path.join(out, 'comment.md'), 'utf8');
  assert.ok(comment.startsWith(COMMENT_MARKER), comment);
  assert.match(comment, /failed/);
  assert.doesNotMatch(comment, /body from an earlier run/);
  const summary = JSON.parse(readFileSync(path.join(out, 'summary.json'), 'utf8'));
  assert.equal(summary.failed, true);
  assert.match(summary.reason, reason);
  assert.equal(existsSync(path.join(out, 'findings.json')), false);
}

// What an earlier run left in the out directory.
function staleOut(dir) {
  const out = path.join(dir, 'out');
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, 'comment.md'), `${COMMENT_MARKER}\nbody from an earlier run\n`);
  writeFileSync(path.join(out, 'findings.json'), '[]');
}

test('pr fails when a mutate target fails, and writes a comment saying so', () =>
  withRepo(({ dir, run }) => {
    staleOut(dir);
    const r = run(['pr', '--diff', path.join(DIFFS, 'changed.diff'), '--out', 'out'], {
      FAKE_EXIT: '1',
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /api:mutate exited 1/);
    assertFailedRun(dir, /api:mutate exited 1/);
  }));

test('pr fails when the report fails, and writes a comment saying so', () =>
  withRepo(({ dir, run }) => {
    staleOut(dir);
    const bad = path.join(dir, 'bad.json');
    writeFileSync(bad, 'not json');
    const r = run(['pr', '--diff', path.join(DIFFS, 'changed.diff'), '--out', 'out'], {
      FAKE_REPORT: bad,
    });
    assert.equal(r.status, 1);
    assertFailedRun(dir, /the report failed/);
  }));

function writeOut(dir, { nothingToMutate, failed }) {
  const out = path.join(dir, 'out');
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, 'comment.md'), `${COMMENT_MARKER}\nbody\n`);
  writeFileSync(path.join(out, 'summary.json'), JSON.stringify({ nothingToMutate, failed }));
  return out;
}

const OURS = { id: 7, user: { login: 'github-actions[bot]' }, body: `${COMMENT_MARKER}\nold` };
const QUOTED = { id: 5, user: { login: 'someone' }, body: `${COMMENT_MARKER}\nquoted` };
const OTHER = { id: 3, user: { login: 'github-actions[bot]' }, body: 'unrelated' };

test('comment creates the comment when the pull request has none of ours', () =>
  withRepo(({ dir, run, calls }) => {
    const out = writeOut(dir, { nothingToMutate: false });
    const r = run(['comment', '--repo', 'o/r', '--pr', '12', '--out', out], {
      FAKE_COMMENTS: JSON.stringify([[OTHER, QUOTED]]),
    });
    assert.equal(r.status, 0, r.stderr);
    const [list, post] = calls();
    assert.deepEqual(list, ['api', '--paginate', '--slurp', 'repos/o/r/issues/12/comments']);
    assert.deepEqual(post, [
      'api',
      '-X',
      'POST',
      'repos/o/r/issues/12/comments',
      '-F',
      `body=@${path.join(out, 'comment.md')}`,
    ]);
    assert.equal(calls().length, 2);
  }));

test('comment updates our marked comment, on any page, instead of adding one', () =>
  withRepo(({ dir, run, calls }) => {
    const out = writeOut(dir, { nothingToMutate: false });
    const r = run(['comment', '--repo', 'o/r', '--pr', '12', '--out', out], {
      FAKE_COMMENTS: JSON.stringify([[OTHER, QUOTED], [OURS]]),
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(calls()[1], [
      'api',
      '-X',
      'PATCH',
      'repos/o/r/issues/comments/7',
      '-F',
      `body=@${path.join(out, 'comment.md')}`,
    ]);
    assert.equal(calls().length, 2);
  }));

test('comment with nothing to mutate updates an existing comment but never adds one', () =>
  withRepo(({ dir, run, calls }) => {
    const out = writeOut(dir, { nothingToMutate: true });
    const none = run(['comment', '--repo', 'o/r', '--pr', '12', '--out', out], {
      FAKE_COMMENTS: JSON.stringify([[OTHER]]),
    });
    assert.equal(none.status, 0, none.stderr);
    assert.equal(calls().length, 1);
    const some = run(['comment', '--repo', 'o/r', '--pr', '12', '--out', out], {
      FAKE_COMMENTS: JSON.stringify([[OURS]]),
    });
    assert.equal(some.status, 0, some.stderr);
    assert.equal(calls()[2][2], 'PATCH');
  }));

test('comment after a failed run replaces our earlier findings but never adds a comment', () =>
  withRepo(({ dir, run, calls }) => {
    const out = writeOut(dir, { nothingToMutate: false, failed: true });
    const none = run(['comment', '--repo', 'o/r', '--pr', '12', '--out', out], {
      FAKE_COMMENTS: JSON.stringify([[OTHER]]),
    });
    assert.equal(none.status, 0, none.stderr);
    assert.equal(calls().length, 1);
    const some = run(['comment', '--repo', 'o/r', '--pr', '12', '--out', out], {
      FAKE_COMMENTS: JSON.stringify([[OURS]]),
    });
    assert.equal(some.status, 0, some.stderr);
    assert.deepEqual(calls()[2].slice(0, 4), ['api', '-X', 'PATCH', 'repos/o/r/issues/comments/7']);
  }));

test('comment fails when gh fails', () =>
  withRepo(({ dir, run }) => {
    const out = writeOut(dir, { nothingToMutate: false });
    const r = run(['comment', '--repo', 'o/r', '--pr', '12', '--out', out], { FAKE_EXIT: '1' });
    assert.notEqual(r.status, 0);
  }));

test('usage errors exit 2', () =>
  withRepo(({ run }) => {
    assert.equal(run([]).status, 2);
    assert.equal(run(['pr', '--out', 'x']).status, 2);
    assert.equal(run(['comment', '--repo', 'o/r', '--out', 'x']).status, 2);
    assert.equal(run(['comment', '--repo', 'o/r', '--pr', 'abc', '--out', 'x']).status, 2);
  }));
