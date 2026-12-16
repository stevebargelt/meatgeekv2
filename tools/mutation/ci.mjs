#!/usr/bin/env node
// #413 (part of #409) — the mutation workflow's pull-request steps. See README.md.
//
//   node tools/mutation/ci.mjs pr --diff FILE --out DIR [--base REF]
//   node tools/mutation/ci.mjs gate --out DIR
//   node tools/mutation/ci.mjs comment --repo OWNER/NAME --pr N --out DIR
//
// Run from the repository root. Exit codes: 0 done, 1 a mutate target,
// StrykerJS report or gh call failed, or (gate, #975) a mutant on a changed
// line fails the check, 2 a usage error.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMENT_MARKER, COVERED_PROJECTS, GO_NOT_SOURCE, planFromDiff, toolOf } from './lib.mjs';

const MUTATION_CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mutation.mjs');
/**
 * The Go equivalent-mutant tables (Gremlins' suppressions), read from the
 * repository root when it is there.
 */
const GO_EQUIVALENTS = path.join('docs', 'development', 'mutation-testing.md');
/** The login of the token a workflow's GITHUB_TOKEN comments as. */
const WORKFLOW_BOT = 'github-actions[bot]';

const USAGE = `usage:
  ci.mjs pr --diff FILE --out DIR [--base REF]
      Plans FILE (git diff -U0), runs \`npx nx run <project>:mutate --mutate <ranges>\`
      for each planned StrykerJS project and \`gremlins unleash --diff REF\` (default
      HEAD^1, the merge commit's base) in each planned Go module, and writes plan.json, comment.md, summary.json and
      findings.json to DIR. With nothing to mutate, runs no StrykerJS. When a
      target or the report fails, writes a comment.md and summary.json that say
      so, and exits 1.
  ci.mjs gate --out DIR
      The check (#975): reads DIR/summary.json and DIR/findings.json and exits 1,
      naming each (file, line, mutator), when a mutant on a changed line fails
      it; also when the run failed or wrote no summary. Passes with nothing to
      mutate. A static survivor is listed and passes.
  ci.mjs comment --repo OWNER/NAME --pr N --out DIR
      Updates the workflow's marked comment on pull request N with DIR/comment.md,
      or creates it. With nothing to mutate or a failed run (DIR/summary.json),
      only updates.`;

function usage(message) {
  console.error(`ci: ${message}`);
  console.error(USAGE);
  process.exit(2);
}

function die(message) {
  console.error(`ci: ${message}`);
  process.exit(1);
}

function parseArgs(argv, known, optional = {}) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (!name || !(known.includes(name) || Object.hasOwn(optional, name))) {
      usage(`unexpected argument ${argv[i]}`);
    }
    if (argv[i + 1] === undefined) usage(`${argv[i]} needs a value`);
    opts[name] = argv[i + 1];
  }
  for (const k of known) if (opts[k] === undefined) usage(`needs --${k}`);
  return { ...optional, ...opts };
}

/**
 * The project's JSON report path, repo-relative: a StrykerJS project's from
 * its stryker.config.json, a Gremlins project's under reports/gremlins/.
 */
function reportPath(covered) {
  if (toolOf(covered) === 'gremlins') {
    return path.join('reports', 'gremlins', covered.name, 'gremlins.json');
  }
  const config = JSON.parse(readFileSync(path.join(covered.root, 'stryker.config.json'), 'utf8'));
  return config.jsonReporter.fileName;
}

/**
 * The Gremlins command for a Go module, run in its root: diff mode against
 * `base`, the module's tags, and the files the plan skips left out.
 *
 * Gremlins reads its changed lines from `git diff --merge-base <base>` run in
 * the module root, and matches them against module-relative file names, but
 * git prints repo-relative ones: nothing would match, and every mutant would
 * be SKIPPED. `diff.relative` makes git print (and limit the diff to) paths
 * relative to the module root. It is set for this command only, through
 * GIT_CONFIG_* in the environment.
 */
function gremlinsCommand(covered, base, report) {
  const excludes = [
    ...GO_NOT_SOURCE,
    ...(covered.exclude ?? []).map(
      f => '^' + f.slice(covered.root.length + 1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'
    ),
  ];
  const args = [
    'unleash',
    '--diff',
    base,
    ...(covered.tags ? ['--tags', covered.tags] : []),
    ...excludes.flatMap(e => ['--exclude-files', e]),
    '--output',
    path.resolve(report),
    '.',
  ];
  return { args, env: withGitConfig(process.env, GREMLINS_GIT_CONFIG) };
}

/**
 * Git settings for Gremlins' own `git diff`:
 * - `diff.relative`: module-relative file names (see gremlinsCommand).
 * - `diff.context=0`: Gremlins 0.6.0 reads each hunk as one range, from
 *   `NewPosition + LeadingContext` over `LinesAdded` lines
 *   (`internal/diff/diff.go`). That is right only for hunks with no context:
 *   with git's default 3 lines, two changed lines within 6 of each other share
 *   a hunk, and the second is SKIPPED while an unchanged line is mutated.
 */
const GREMLINS_GIT_CONFIG = [
  ['diff.relative', 'true'],
  ['diff.context', '0'],
];

/** `env` with `pairs` appended to any GIT_CONFIG_* entries it already has. */
function withGitConfig(env, pairs) {
  const start = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  const out = { ...env, GIT_CONFIG_COUNT: String(start + pairs.length) };
  pairs.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${start + i}`] = key;
    out[`GIT_CONFIG_VALUE_${start + i}`] = value;
  });
  return out;
}

/**
 * A failed run replaces the marked comment's findings: an earlier push's
 * comment must not read as this push's result. `comment` only updates with it.
 */
function failRun(out, reason) {
  writeFileSync(
    path.join(out, 'comment.md'),
    [
      COMMENT_MARKER,
      '## Mutation testing: changed lines',
      '',
      `The run on the latest push failed: ${reason}. No findings are listed, and those of an ` +
        'earlier push no longer apply. See the `mutation pull request` job log.',
      '',
    ].join('\n')
  );
  writeFileSync(
    path.join(out, 'summary.json'),
    JSON.stringify({ nothingToMutate: false, failed: true, reason }, null, 2) + '\n'
  );
  die(reason);
}

function pr(opts) {
  const plan = planFromDiff(readFileSync(opts.diff, 'utf8'));
  mkdirSync(opts.out, { recursive: true });
  // Written only on success; a failed run writes its own (failRun).
  for (const f of ['comment.md', 'summary.json', 'findings.json']) {
    rmSync(path.join(opts.out, f), { force: true });
  }
  const planFile = path.join(opts.out, 'plan.json');
  writeFileSync(planFile, JSON.stringify(plan, null, 2) + '\n');

  const reportArgs = [];
  const started = Date.now();
  for (const { project, mutate } of plan.projects) {
    const covered = COVERED_PROJECTS.find(p => p.name === project);
    const report = reportPath(covered);
    // A report an earlier run left in the workspace must not stand in for this one.
    rmSync(report, { force: true });
    if (toolOf(covered) === 'gremlins') {
      mkdirSync(path.dirname(report), { recursive: true });
      const { args, env } = gremlinsCommand(covered, opts.base, report);
      console.log(`ci: (cd ${covered.root} && gremlins ${args.join(' ')})`);
      const r = spawnSync('gremlins', args, { cwd: covered.root, env, stdio: 'inherit' });
      const what = `gremlins in ${covered.root}`;
      if (r.status !== 0) failRun(opts.out, `${what} exited ${r.status ?? r.signal}`);
      if (!existsSync(report)) failRun(opts.out, `${what} wrote no Gremlins report at ${report}`);
    } else {
      const target = `${project}:mutate`;
      console.log(`ci: npx nx run ${target} --mutate ${mutate.join(',')}`);
      const r = spawnSync('npx', ['nx', 'run', target, '--mutate', mutate.join(',')], {
        stdio: 'inherit',
      });
      if (r.status !== 0) failRun(opts.out, `${target} exited ${r.status ?? r.signal}`);
      if (!existsSync(report)) {
        failRun(opts.out, `${target} wrote no StrykerJS report at ${report}`);
      }
    }
    reportArgs.push('--report', `${project}=${report}`);
  }
  const runtimeMs = Date.now() - started;

  const r = spawnSync(
    process.execPath,
    [
      MUTATION_CLI,
      'report',
      ...['--plan', planFile, ...reportArgs],
      ...['--summary', path.join(opts.out, 'summary.json')],
      ...['--findings', path.join(opts.out, 'findings.json')],
      ...(plan.projects.length ? ['--runtime-ms', String(runtimeMs)] : []),
      ...(existsSync(GO_EQUIVALENTS) ? ['--go-equivalents', GO_EQUIVALENTS] : []),
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }
  );
  if (r.status !== 0) failRun(opts.out, `the report failed (exit ${r.status})`);
  writeFileSync(path.join(opts.out, 'comment.md'), r.stdout);
}

function readOut(out, name) {
  const file = path.join(out, name);
  if (!existsSync(file)) die(`no ${file}: the mutation run did not finish, so the check fails`);
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    return die(`cannot read ${file}: ${err.message}`);
  }
}

/**
 * The check (#975): fails on every finding failsCheck marks (each `fails` in
 * findings.json), and on a run that did not finish. It never passes because it
 * found nothing to read: no summary, or no findings file after a run that
 * planned something, fails.
 */
function gate(opts) {
  const summary = readOut(opts.out, 'summary.json');
  if (summary.failed) die(`the mutation run failed: ${summary.reason ?? 'no reason given'}`);
  if (summary.nothingToMutate === true) {
    console.log('ci: nothing to mutate: the check passes');
    return;
  }
  const findings = readOut(opts.out, 'findings.json');
  if (!Array.isArray(findings)) die(`${opts.out}/findings.json is not a list`);
  const where = f => `${f.file}:${f.line} ${f.mutator} (${f.static ? 'static ' : ''}${f.status})`;
  // Only a finding marked `fails: false` passes: one without the mark fails.
  const listed = findings.filter(f => f.fails === false);
  for (const f of listed) console.log(`ci: listed, does not fail the check: ${where(f)}`);
  const failing = findings.filter(f => f.fails !== false);
  if (failing.length > 0) {
    for (const f of failing) console.error(`ci: fails the check: ${where(f)}`);
    die(
      `${failing.length} mutant(s) on changed lines no test noticed. Add a test that fails on ` +
        'each, or, only for an equivalent mutant, suppress it with its mutator and reason ' +
        '(docs/development/mutation-testing.md).'
    );
  }
  console.log(`ci: no failing mutant on a changed line (${summary.mutants ?? 0} mutants): passes`);
}

function gh(args) {
  const r = spawnSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  if (r.status !== 0) die(`gh ${args.join(' ')} exited ${r.status ?? r.signal}`);
  return r.stdout;
}

function comment(opts) {
  if (!/^[1-9]\d*$/.test(opts.pr)) usage(`--pr must be a pull request number, got ${opts.pr}`);
  const body = path.join(opts.out, 'comment.md');
  const { nothingToMutate, failed } = JSON.parse(
    readFileSync(path.join(opts.out, 'summary.json'), 'utf8')
  );
  // --slurp: one JSON array of pages, so the marked comment is found on any page.
  const pages = JSON.parse(
    gh(['api', '--paginate', '--slurp', `repos/${opts.repo}/issues/${opts.pr}/comments`])
  );
  // Ours only: a person quoting the marker keeps their comment.
  const existing = pages
    .flat()
    .find(c => c.user?.login === WORKFLOW_BOT && c.body?.startsWith(COMMENT_MARKER));
  if (existing) {
    gh([
      'api',
      '-X',
      'PATCH',
      `repos/${opts.repo}/issues/comments/${existing.id}`,
      '-F',
      `body=@${body}`,
    ]);
    console.log(`ci: updated comment ${existing.id}`);
  } else if (nothingToMutate || failed) {
    // A pull request that changed only tests gets no new comment saying so,
    // and a failed run is red already: it only replaces an earlier result.
    console.log(
      `ci: ${failed ? 'the run failed' : 'nothing to mutate'} and no earlier comment; not commenting`
    );
  } else {
    gh([
      'api',
      '-X',
      'POST',
      `repos/${opts.repo}/issues/${opts.pr}/comments`,
      '-F',
      `body=@${body}`,
    ]);
    console.log('ci: created the comment');
  }
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'pr') pr(parseArgs(rest, ['diff', 'out'], { base: 'HEAD^1' }));
else if (command === 'gate') gate(parseArgs(rest, ['out']));
else if (command === 'comment') comment(parseArgs(rest, ['repo', 'pr', 'out']));
else usage(command ? `unknown command ${command}` : 'no command');
