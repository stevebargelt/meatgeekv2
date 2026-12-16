#!/usr/bin/env node
// #411 (part of #409) — the mutation-testing CLI. See README.md.
//
//   node tools/mutation/mutation.mjs plan [--diff FILE] [--project NAME | --tools]
//   node tools/mutation/mutation.mjs report --plan FILE --report NAME=FILE ...
//        [--cap N] [--runtime-ms MS] [--summary FILE] [--findings FILE]
//        [--go-equivalents FILE]
//
// Exit codes: 0 done (findings are not a failure here: `ci.mjs gate` fails
// the check), 2 a usage or input error.
import { readFileSync, writeFileSync } from 'node:fs';
import {
  COVERED_PROJECTS,
  DEFAULT_CAP,
  failsCheck,
  parseGoEquivalents,
  planFromDiff,
  renderComment,
  reportFindings,
  toolOf,
} from './lib.mjs';

const USAGE = `usage:
  mutation.mjs plan [--diff FILE] [--project NAME | --tools]
      Reads a unified diff (git diff -U0 origin/main...HEAD) from FILE or stdin and
      prints the plan as JSON. With --project, prints only that project's
      --mutate value (comma-separated, empty when it has nothing to mutate).
      With --tools, prints \`stryker=true|false\` and \`gremlins=true|false\`
      (whether the plan needs each tool), for $GITHUB_OUTPUT.
  mutation.mjs report --plan FILE [--report PROJECT=FILE ...] [--cap N]
                      [--runtime-ms MS] [--summary FILE] [--findings FILE]
                      [--go-equivalents FILE]
      Prints the pull-request comment (Markdown) for the JSON report of each
      planned project: StrykerJS's, or Gremlins' (-o) for a Go module, whose
      planned files it reads (from the current directory) for the code a
      finding shows. --summary and --findings write JSON. --runtime-ms is
      the run's measured time: StrykerJS 10's JSON report carries none.
      --go-equivalents is the Markdown with the Go equivalent-mutant tables
      (docs/development/mutation-testing.md): Gremlins' suppressions. Each
      finding in --findings carries \`fails\`: whether it fails the check.`;

function fail(message) {
  console.error(`mutation: ${message}`);
  console.error(USAGE);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { report: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) fail(`unexpected argument ${arg}`);
    const name = arg.slice(2);
    if (name === 'help') {
      console.log(USAGE);
      process.exit(0);
    }
    if (name === 'tools') {
      opts.tools = true;
      continue;
    }
    const value = argv[++i];
    if (value === undefined) fail(`${arg} needs a value`);
    if (name === 'report') opts.report.push(value);
    else opts[name] = value;
  }
  return opts;
}

function readJson(file, what) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    fail(`cannot read ${what} ${file}: ${err.message}`);
  }
}

/**
 * The text of each planned file of a Gremlins project, read from the current
 * directory (the repository root): Gremlins' report carries no code. A file
 * that cannot be read is left out; its findings then show the mutant type.
 */
function goSources(plan) {
  const sources = {};
  for (const p of plan.projects) {
    const covered = COVERED_PROJECTS.find(c => c.name === p.project);
    if (!covered || toolOf(covered) !== 'gremlins') continue;
    for (const f of p.files) {
      try {
        sources[f.path] = readFileSync(f.path, 'utf8');
      } catch {
        // Not there (a fixture plan, say): the finding shows the mutant type.
      }
    }
  }
  return sources;
}

const [command, ...rest] = process.argv.slice(2);
const opts = parseArgs(rest);

if (command === 'plan') {
  const known = new Set(['diff', 'project', 'report', 'tools']);
  for (const k of Object.keys(opts)) if (!known.has(k)) fail(`unknown option --${k}`);
  if (opts.report.length) fail('--report belongs to the report command');
  if (opts.tools && opts.project !== undefined) fail('--tools and --project are one or the other');
  let diff;
  try {
    diff = readFileSync(opts.diff ?? 0, 'utf8');
  } catch (err) {
    fail(`cannot read diff ${opts.diff ?? 'from stdin'}: ${err.message}`);
  }
  const plan = planFromDiff(diff);
  if (opts.tools) {
    const used = new Set(
      plan.projects.map(p => toolOf(COVERED_PROJECTS.find(c => c.name === p.project)))
    );
    console.log(`stryker=${used.has('stryker')}\ngremlins=${used.has('gremlins')}`);
  } else if (opts.project !== undefined) {
    const p = plan.projects.find(x => x.project === opts.project);
    console.log(p ? p.mutate.join(',') : '');
  } else {
    console.log(JSON.stringify(plan, null, 2));
  }
} else if (command === 'report') {
  const known = new Set([
    'plan',
    'report',
    'cap',
    'runtime-ms',
    'summary',
    'findings',
    'go-equivalents',
  ]);
  for (const k of Object.keys(opts)) if (!known.has(k)) fail(`unknown option --${k}`);
  if (!opts.plan) fail('report needs --plan FILE');
  const plan = readJson(opts.plan, 'plan');
  if (!Array.isArray(plan?.projects)) fail(`${opts.plan} is not a plan (no "projects" list)`);
  const cap = opts.cap === undefined ? DEFAULT_CAP : Number(opts.cap);
  if (!Number.isInteger(cap) || cap < 0) fail(`--cap must be a whole number, got ${opts.cap}`);
  const runtimeArg = opts['runtime-ms'];
  const runtimeMs = runtimeArg === undefined ? undefined : Number(runtimeArg);
  if (runtimeMs !== undefined && !(Number.isInteger(runtimeMs) && runtimeMs >= 0)) {
    fail(`--runtime-ms must be a whole number of milliseconds, got ${runtimeArg}`);
  }
  const reports = {};
  for (const spec of opts.report) {
    const eq = spec.indexOf('=');
    if (eq < 1) fail(`--report wants PROJECT=FILE, got ${spec}`);
    reports[spec.slice(0, eq)] = readJson(spec.slice(eq + 1), 'report');
  }
  let goEquivalents = [];
  if (opts['go-equivalents'] !== undefined) {
    try {
      goEquivalents = parseGoEquivalents(readFileSync(opts['go-equivalents'], 'utf8'));
    } catch (err) {
      fail(`cannot read --go-equivalents ${opts['go-equivalents']}: ${err.message}`);
    }
  }
  let result = null;
  if (plan.projects.length > 0) {
    try {
      result = reportFindings(plan, reports, { sources: goSources(plan), goEquivalents });
    } catch (err) {
      fail(err.message);
    }
    // The measured time wins over the report's (StrykerJS 10 writes none).
    if (runtimeMs !== undefined) result.summary.runtimeMs = runtimeMs;
  }
  if (opts.summary) {
    const summary = result
      ? { nothingToMutate: false, ...result.summary, findings: result.findings.length }
      : {
          nothingToMutate: true,
          ...{ mutants: 0, killed: 0, timeout: 0, survived: 0, uncovered: 0, invalid: 0 },
          ...{ score: null, runtimeMs: null, missing: [], findings: 0 },
          ...{ failing: 0, static: 0, suppressed: 0 },
        };
    writeFileSync(opts.summary, JSON.stringify(summary, null, 2) + '\n');
  }
  if (opts.findings) {
    const findings = (result?.findings ?? []).map(f => ({ ...f, fails: failsCheck(f) }));
    writeFileSync(opts.findings, JSON.stringify(findings, null, 2) + '\n');
  }
  process.stdout.write(renderComment(plan, result, { cap }));
} else {
  fail(command ? `unknown command ${command}` : 'no command');
}
