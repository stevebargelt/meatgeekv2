// #411 (part of #409) — the diff planner and findings reporter for mutation
// testing. Pure functions only: no file system, no clock, no child process.
// mutation.mjs is the CLI around them.
//
//   planFromDiff(diffText)            unified diff (-U0) -> per covered project,
//                                     the changed line ranges of non-test source
//   reportFindings(plan, reports)     StrykerJS and Gremlins JSON report(s) + plan
//                                     -> findings and a summary
//   renderComment(plan, result)       -> the pull-request comment body
//   failsCheck(finding)               -> whether a finding fails the check (#975)
//   parseGoEquivalents(markdown)      -> the Go equivalent-mutant tables of
//                                        docs/development/mutation-testing.md

/**
 * The projects the mutation check covers, in rollout order (#409). One list.
 *
 * `tool` is `stryker` (the default) or `gremlins`:
 *
 * - **stryker:** an Nx project with a `stryker.config.json` and a `mutate`
 *   target. `exclude` repeats the repo-relative files its config leaves out by
 *   name (route wiring, entry points): a `--mutate` list replaces the config's,
 *   so its `!` patterns no longer apply and the plan must skip them.
 * - **gremlins** (#417): a Go module, run with Gremlins 0.6 in its own diff
 *   mode from the module root. `exclude` names the repo-relative files the
 *   run leaves out (ci.mjs passes each as an `--exclude-files` pattern), on
 *   top of GO_NOT_SOURCE. `tags` is its `--tags` value.
 *
 * @typedef {{
 *   name: string, root: string, tool?: 'stryker' | 'gremlins',
 *   exclude?: string[], tags?: string
 * }} CoveredProject
 * @type {CoveredProject[]}
 */
export const COVERED_PROJECTS = [
  // apps/api/stryker.config.json
  { name: 'api', root: 'apps/api', exclude: ['apps/api/src/main.ts'] },
  // apps/web/stryker.config.json (its src/test/** is a NOT_SOURCE pattern)
  {
    name: 'web',
    root: 'apps/web',
    exclude: ['apps/web/src/main.tsx', 'apps/web/src/silent-renew/main.ts'],
  },
  { name: 'data-pusher', root: 'apps/data-pusher', tool: 'gremlins' },
  // test-main.go is the mock controller API (`make dev`), built only with the
  // testserver tag: a fake, like the *test helper packages.
  {
    name: 'device-controller',
    root: 'apps/device-controller',
    tool: 'gremlins',
    tags: 'testserver',
    exclude: ['apps/device-controller/test-main.go'],
  },
];

/** The tool a covered project is mutated with. */
export function toolOf(project) {
  return project.tool ?? 'stryker';
}

/** The first line of every comment: a workflow finds its one comment by it. */
export const COMMENT_MARKER = '<!-- meatgeek-mutation-report -->';

/** How many findings the comment lists before it only counts the rest. */
export const DEFAULT_CAP = 20;

const SOURCE_EXT = /\.(ts|tsx|mts|cts)$/;

/**
 * Paths inside a covered project that are never mutated: tests (the emulator
 * and integration specs are `*.spec.ts` too), test-only helpers, type
 * declarations, generated code and Jest's mock and fixture folders.
 */
const NOT_SOURCE = [
  /\.(spec|test)\.(ts|tsx|mts|cts)$/,
  /\.testing\.(ts|tsx)$/,
  /\.d\.(ts|mts|cts)$/,
  /(^|\/)generated\//,
  /(^|\/)__(mocks|fixtures|tests)__\//,
  /(^|\/)test\//,
];

/**
 * Paths inside a Go module that are never mutated, matched against the
 * module-relative path (the path Gremlins walks; ci.mjs passes each one as an
 * `--exclude-files` regexp, so the plan and the run skip the same files):
 * tests, test-helper packages (Go's `httptest` convention: `clocktest/`,
 * `iothubtest/`), `testdata/` and `vendor/`. Gremlins itself skips only
 * `_test.go`.
 */
export const GO_NOT_SOURCE = ['_test\\.go$', '(^|/)[a-z0-9_]+test/', '(^|/)(testdata|vendor)/'];

/**
 * The covered project a repo-relative path belongs to, if it is mutable
 * source there. StrykerJS projects: under `<root>/src/`, a TypeScript file,
 * and not a test, helper, declaration or generated file. Gremlins projects:
 * a `.go` file under `<root>/` that GO_NOT_SOURCE does not match.
 *
 * @param {string} file repo-relative path
 * @param {CoveredProject[]} [projects]
 * @returns {CoveredProject | null}
 */
export function projectForSource(file, projects = COVERED_PROJECTS) {
  const project = projects.find(p =>
    file.startsWith(p.root + (toolOf(p) === 'gremlins' ? '/' : '/src/'))
  );
  if (!project) return null;
  if (project.exclude?.includes(file)) return null;
  if (toolOf(project) === 'gremlins') {
    const inModule = file.slice(project.root.length + 1);
    if (!inModule.endsWith('.go')) return null;
    if (GO_NOT_SOURCE.some(re => new RegExp(re).test(inModule))) return null;
    return project;
  }
  if (!SOURCE_EXT.test(file)) return null;
  if (NOT_SOURCE.some(re => re.test(file))) return null;
  return project;
}

/** Strips git's quoting (`"a/sp ace.ts"`) and the a/ or b/ prefix. */
function diffPath(raw) {
  let p = raw.trim();
  if (p === '/dev/null') return null;
  if (p.startsWith('"') && p.endsWith('"')) {
    p = JSON.parse(p);
  }
  return p.replace(/^[ab]\//, '');
}

/**
 * Parses a unified diff into, per file, the line ranges added or changed on
 * the new side. Pure deletions (`+c,0`) add nothing; a deleted file and a
 * rename with no content change produce no ranges. Hunk bodies are skipped by
 * count, so a content line that looks like a header (`+++ x`) is never read
 * as one.
 *
 * @param {string} diffText output of `git diff -U0 base...head`
 * @returns {Map<string, [number, number][]>} new path -> sorted, merged ranges
 */
export function changedRanges(diffText) {
  /** @type {Map<string, [number, number][]>} */
  const out = new Map();
  const lines = diffText.split('\n');
  let file = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      file = null;
      continue;
    }
    if (line.startsWith('+++ ')) {
      file = diffPath(line.slice(4));
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    const oldCount = hunk[1] === undefined ? 1 : Number(hunk[1]);
    const start = Number(hunk[2]);
    const newCount = hunk[3] === undefined ? 1 : Number(hunk[3]);
    // Skip the hunk body: oldCount '-' lines and newCount '+' lines (plus any
    // context and "\ No newline" lines a diff with context would carry).
    let left = oldCount + newCount;
    while (left > 0 && i + 1 < lines.length) {
      const body = lines[i + 1];
      if (body.startsWith('\\')) {
        i++;
        continue;
      }
      if (!/^[-+ ]/.test(body)) break;
      if (body.startsWith(' ')) left -= 2;
      else left -= 1;
      i++;
    }
    if (file === null || newCount === 0) continue;
    if (!out.has(file)) out.set(file, []);
    out.get(file).push([start, start + newCount - 1]);
  }
  for (const [file, ranges] of out) out.set(file, mergeRanges(ranges));
  return out;
}

/** Sorts ranges and joins overlapping or adjacent ones. */
export function mergeRanges(ranges) {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  /** @type {[number, number][]} */
  const merged = [];
  for (const [s, e] of sorted) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  return merged;
}

/**
 * @typedef {{ path: string, ranges: [number, number][] }} PlannedFile
 * @typedef {{ project: string, root: string, files: PlannedFile[], mutate: string[] }} PlannedProject
 * @typedef {{ projects: PlannedProject[] }} Plan
 */

/**
 * The plan: per covered project with changed source, the files and line
 * ranges, and the same ranges in StrykerJS's `--mutate path:start-end` form
 * with repo-relative paths: each project's `mutate` target runs StrykerJS
 * from the repository root (`npx stryker run apps/<name>/stryker.config.json`).
 * A Gremlins project's `mutate` list is the same ranges, for reading only:
 * Gremlins takes its lines from `git diff` itself (`--diff`).
 * Projects come in COVERED_PROJECTS order, files in path order.
 *
 * @param {string} diffText
 * @param {CoveredProject[]} [projects]
 * @returns {Plan}
 */
export function planFromDiff(diffText, projects = COVERED_PROJECTS) {
  const byProject = new Map();
  for (const [file, ranges] of changedRanges(diffText)) {
    const project = projectForSource(file, projects);
    if (!project) continue;
    if (!byProject.has(project.name)) byProject.set(project.name, []);
    byProject.get(project.name).push({ path: file, ranges });
  }
  return {
    projects: projects
      .filter(p => byProject.has(p.name))
      .map(p => {
        const files = byProject.get(p.name).sort((a, b) => (a.path < b.path ? -1 : 1));
        return {
          project: p.name,
          root: p.root,
          files,
          mutate: files.flatMap(f => f.ranges.map(([s, e]) => `${f.path}:${s}-${e}`)),
        };
      }),
  };
}

/**
 * StrykerJS mutant statuses (mutation-testing-elements schema) and what each
 * counts as here. Killed and Timeout: a test noticed. Survived: no test that
 * ran failed. NoCoverage: no test ran the line. CompileError and RuntimeError:
 * the mutant was invalid and says nothing about the tests. Pending is not
 * counted; Ignored is read by ignoredKind.
 *
 * A Survived mutant the report marks `static: true` counts as `static`, not
 * survived (#965). Its code runs when the module loads (a module-level
 * constant), and with `ignoreStatic` on, StrykerJS runs only the tests it saw
 * load the module inside a test: a spec that imports the module at file load,
 * the usual way, is attributed to no test and never runs against the mutant.
 * So a static survivor says nothing about whether a test pins the line, and
 * the score leaves it out.
 */
const STATUS_KIND = {
  Killed: 'killed',
  Timeout: 'timeout',
  Survived: 'survived',
  NoCoverage: 'uncovered',
  CompileError: 'invalid',
  RuntimeError: 'invalid',
};

/**
 * StrykerJS's reason for a `// Stryker disable` comment that gives none
 * (@stryker-mutator/instrumenter, directive-bookkeeper.js DEFAULT_REASON).
 */
export const NO_REASON = 'Ignored using a comment';

/**
 * What an Ignored StrykerJS mutant counts as (#975), from its statusReason:
 * - `ignoreStatic` left it out (`Static mutant (and "ignoreStatic" was
 *   enabled)`): not counted, as before;
 * - a disable comment with no reason (NO_REASON, or no statusReason at all):
 *   `unexplained`, a finding that fails the check;
 * - any other reason: `suppressed`, listed with its reason, never failing,
 *   when its comment names the mutator (namesMutator); `unexplained` when not.
 */
function ignoredKind(statusReason) {
  const reason = typeof statusReason === 'string' ? statusReason.trim() : '';
  if (/^Static mutant\b/.test(reason)) return undefined;
  if (reason === '' || reason === NO_REASON) return 'unexplained';
  return 'suppressed';
}

/** A `Stryker disable` or `restore` comment: its verb, `next-line`, and its mutator list. */
const DIRECTIVE = /Stryker\s+(disable|restore)\s+(next-line\s+)?([^:*\n]*?)\s*(?::|\*\/|$)/;

/**
 * Whether the comment that ignores a mutant starting on `line` of `source`
 * names its mutator, as the standards ask (#975): `Stryker disable next-line
 * <Mutator>: <reason>` in the comments right above the line (Stryker reads
 * every leading comment of the node, so blank and other comment lines may sit
 * between), or a `Stryker disable <Mutator>: <reason>` above it that a
 * `Stryker restore` below it ends (never file-wide). Names match without case,
 * as Stryker's do. `all` names no mutator, and a report with no source cannot
 * show the comment: both fail the check.
 */
export function namesMutator(source, line, mutator) {
  if (typeof source !== 'string' || !Number.isInteger(line) || !mutator) return false;
  const lines = source.split('\n');
  const want = mutator.toLowerCase();
  const names = d => d[3].split(',').map(s => s.trim().toLowerCase());
  for (let i = line - 2; i >= 0; i--) {
    const d = DIRECTIVE.exec(lines[i]);
    if (d?.[1] === 'disable' && d[2] && names(d).includes(want)) return true;
    if (!/^\s*(\/\/|\/\*|\*|\{\/\*|$)/.test(lines[i])) break;
  }
  for (let i = line - 2; i >= 0; i--) {
    const d = DIRECTIVE.exec(lines[i]);
    if (!d || d[2]) continue;
    const listed = names(d);
    if (listed.includes('all') && !listed.includes(want)) return false;
    if (!listed.includes(want)) continue;
    if (d[1] === 'restore') return false;
    return lines.slice(line).some(l => {
      const r = DIRECTIVE.exec(l);
      return r?.[1] === 'restore' && !r[2] && names(r).some(n => n === want || n === 'all');
    });
  }
  return false;
}

/**
 * A finding: a mutant on a changed line no test noticed. `status` is
 * NoCoverage (no test ran the line), Survived (tests ran it, none failed) or
 * Ignored (a disable comment that gives no reason). `static` marks a
 * survivor StrykerJS made static: it ran only the tests that load the module
 * inside a test, not every test file, so it cannot credit the tests that pin
 * it (#965). Every finding fails the check except a static one (failsCheck).
 *
 * @typedef {{
 *   project: string, file: string, line: number,
 *   status: 'NoCoverage' | 'Survived' | 'Ignored',
 *   mutator: string, original: string, mutated: string, static?: true
 * }} Finding
 * @typedef {{
 *   project: string, file: string, line: number, mutator: string, reason: string
 * }} Suppression
 * @typedef {{
 *   mutants: number, killed: number, timeout: number, survived: number,
 *   uncovered: number, invalid: number, score: number | null, runtimeMs: number | null,
 *   missing: string[], failing: number, static: number, suppressed: number
 * }} Summary
 */

/**
 * Whether a finding fails the pull request's check (#975): every finding but
 * a static survivor, which is listed only.
 * @param {Finding} finding
 */
export function failsCheck(finding) {
  return finding.static !== true;
}

/**
 * The Go equivalent-mutant tables of docs/development/mutation-testing.md:
 * under a `### \`apps/<module>/<package>\`` heading, rows of
 * `| \`file.go:line\` | \`MUTATOR\`, ... | reason |`. Gremlins has no
 * suppression comment, so a row there is a Go mutant's suppression (#975).
 * Any other heading ends a package's table.
 *
 * @param {string} markdown
 * @returns {{ file: string, line: number, mutators: string[], reason: string }[]}
 */
export function parseGoEquivalents(markdown) {
  const out = [];
  let dir = null;
  for (const raw of String(markdown).split('\n')) {
    const line = raw.trim();
    if (line.startsWith('#')) {
      dir = /^###\s+`(apps\/[^`]+?)\/?`\s*(\(.*\))?$/.exec(line)?.[1] ?? null;
      continue;
    }
    if (!dir) continue;
    const row = /^\|\s*`([^`:]+\.go):(\d+)`\s*\|([^|]*)\|(.*)\|$/.exec(line);
    if (!row) continue;
    const mutators = [...row[3].matchAll(/`([A-Z][A-Z_]+)`/g)].map(m => m[1]);
    const reason = row[4].trim();
    if (mutators.length === 0 || reason === '') continue;
    out.push({ file: `${dir}/${row[1]}`, line: Number(row[2]), mutators, reason });
  }
  return out;
}

/** The text a mutant's location covers in its file's source. */
function sliceSource(source, loc) {
  if (typeof source !== 'string' || !loc?.start || !loc?.end) return '';
  const lines = source.split('\n');
  const { start, end } = loc;
  // Lines and columns are 1-based; the end column is exclusive.
  if (start.line === end.line) {
    return (lines[start.line - 1] ?? '').slice(start.column - 1, end.column - 1);
  }
  const parts = [(lines[start.line - 1] ?? '').slice(start.column - 1)];
  for (let n = start.line; n < end.line - 1; n++) parts.push(lines[n] ?? '');
  parts.push((lines[end.line - 1] ?? '').slice(0, end.column - 1));
  return parts.join('\n');
}

/** Collapses whitespace runs and caps the length so a cell stays one line. */
export function oneLine(text, max = 80) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

/** The repo-relative path of a file key in a report run in `root`. */
function repoPath(key, root) {
  const k = key.replace(/\\/g, '/').replace(/^\.\//, '');
  return k.startsWith(root + '/') ? k : `${root}/${k}`;
}

function inRanges(line, ranges) {
  return ranges.some(([s, e]) => line >= s && line <= e);
}

/**
 * Gremlins 0.6 mutant statuses (its `-o` JSON) and what each counts as, the
 * same kinds as STATUS_KIND. LIVED is a survivor, NOT COVERED uncovered, NOT
 * VIABLE a mutant that did not build. SKIPPED is a line outside `--diff`:
 * never counted, and an error on a planned line (Gremlins' diff disagreed
 * with the plan). RUNNABLE (a dry run) is not counted.
 */
const GREMLINS_STATUS_KIND = {
  KILLED: 'killed',
  'TIMED OUT': 'timeout',
  LIVED: 'survived',
  'NOT COVERED': 'uncovered',
  'NOT VIABLE': 'invalid',
  SKIPPED: 'skipped',
};

/**
 * Each Gremlins mutant type's token replacements (Gremlins 0.6,
 * internal/engine/mappings.go), as source text: what the mutant changes the
 * token at its line and column to.
 */
const GREMLINS_MUTATIONS = {
  ARITHMETIC_BASE: { '+': '-', '*': '/', '/': '*', '%': '*', '-': '+' },
  CONDITIONALS_BOUNDARY: { '>=': '>', '>': '>=', '<=': '<', '<': '<=' },
  CONDITIONALS_NEGATION: { '==': '!=', '>=': '<', '>': '<=', '<=': '>', '<': '>=', '!=': '==' },
  INCREMENT_DECREMENT: { '--': '++', '++': '--' },
  INVERT_ASSIGNMENTS: { '+=': '-=', '*=': '/=', '/=': '*=', '%=': '%=', '-=': '+=' },
  INVERT_BITWISE: { '&': '|', '|': '&', '^': '&', '&^': '&', '<<': '>>', '>>': '<<' },
  INVERT_BWASSIGN: {
    '&=': '|=',
    '|=': '&=',
    '^=': '&=',
    '&^=': '&=',
    '<<=': '>>=',
    '>>=': '<<=',
  },
  INVERT_LOGICAL: { '&&': '||', '||': '&&' },
  INVERT_LOOPCTRL: { break: 'continue', continue: 'break' },
  INVERT_NEGATIVES: { '-': '+' },
  REMOVE_SELF_ASSIGNMENTS: Object.fromEntries(
    ['+=', '&=', '&^=', '*=', '|=', '/=', '%=', '<<=', '>>=', '-=', '^='].map(t => [t, '='])
  ),
};

/**
 * A Gremlins mutant as original and mutated code: the trimmed source line,
 * and the same line with the token at `column` (1-based, in bytes as Go
 * counts them; the same as characters on an ASCII line) replaced. Gremlins'
 * report carries neither. Without the source, the original is empty and the
 * mutated code is the mutant type.
 */
export function gremlinsCode(sourceLine, column, type) {
  if (typeof sourceLine !== 'string') return { original: '', mutated: type };
  const at = column - 1;
  const swaps = GREMLINS_MUTATIONS[type] ?? {};
  // The longest token the type mutates that the line has at the column.
  const from = Object.keys(swaps)
    .filter(t => sourceLine.startsWith(t, at))
    .sort((a, b) => b.length - a.length)[0];
  const original = sourceLine.trim();
  if (from === undefined) return { original, mutated: type };
  const mutated = sourceLine.slice(0, at) + swaps[from] + sourceLine.slice(at + from.length);
  return { original, mutated: mutated.trim() };
}

/**
 * One mutant on a planned file, whichever tool made it.
 * @typedef {{
 *   file: string, line: number, column: number, kind: string | undefined,
 *   status: string, mutator: string, original: string, mutated: string,
 *   static: boolean, reason: string
 * }} Mutant
 * `kind` adds two to STATUS_KIND's: `suppressed` (a StrykerJS disable comment
 * with a reason, or a Go row in the equivalent-mutant tables) and
 * `unexplained` (a disable comment with no reason, or naming no mutator). `reason` is the
 * suppression's.
 */

/**
 * A StrykerJS JSON report (mutation-testing-elements schema) as mutants on
 * the planned files, the files it has an entry for, and its runtime if it
 * carries one.
 */
function strykerMutants(planned, report, rangesOf) {
  if (!report.files || typeof report.files !== 'object' || Array.isArray(report.files)) {
    throw new Error(`the ${planned.project} report has no "files": not a StrykerJS JSON report`);
  }
  const perf = report.performance;
  const runtimeMs =
    perf && [perf.setup, perf.initialRun, perf.mutation].every(Number.isFinite)
      ? perf.setup + perf.initialRun + perf.mutation
      : null;
  /** @type {Mutant[]} */
  const mutants = [];
  const reported = new Set();
  for (const [key, entry] of Object.entries(report.files)) {
    const file = repoPath(key, planned.root);
    if (!rangesOf.has(file)) continue;
    reported.add(file);
    for (const m of entry.mutants ?? []) {
      let kind = m.status === 'Ignored' ? ignoredKind(m.statusReason) : STATUS_KIND[m.status];
      if (
        kind === 'suppressed' &&
        !namesMutator(entry.source, m.location?.start?.line, m.mutatorName)
      ) {
        kind = 'unexplained';
      }
      mutants.push({
        file,
        line: m.location?.start?.line,
        column: m.location?.start?.column ?? 0,
        kind,
        status: m.status,
        mutator: m.mutatorName ?? '',
        original: sliceSource(entry.source, m.location),
        mutated: m.replacement ?? '',
        static: m.static === true,
        reason: typeof m.statusReason === 'string' ? m.statusReason.trim() : '',
      });
    }
  }
  return { mutants, reported, runtimeMs };
}

/**
 * A Gremlins 0.6 JSON report (`gremlins unleash -o FILE`, run from the module
 * root, so file names are relative to it) as mutants on the planned files.
 * Its findings take StrykerJS's status names (NoCoverage, Survived), so the
 * comment and the review agent read one vocabulary. `sources` (repo-relative
 * path -> text) gives the code each finding shows. A lived or uncovered
 * mutant that `equivalents` (parseGoEquivalents) lists by file, line and
 * mutator is `suppressed`, with the table's reason.
 */
function gremlinsMutants(planned, report, rangesOf, sources, equivalents) {
  if (!Array.isArray(report.files) || typeof report.go_module !== 'string') {
    throw new Error(
      `the ${planned.project} report has no "go_module" and "files" list: not a Gremlins JSON report`
    );
  }
  const FINDING_STATUS = { uncovered: 'NoCoverage', survived: 'Survived' };
  /** @type {Mutant[]} */
  const mutants = [];
  const reported = new Set();
  for (const entry of report.files) {
    const file = repoPath(String(entry.file_name ?? ''), planned.root);
    if (!rangesOf.has(file)) continue;
    reported.add(file);
    const lines = typeof sources[file] === 'string' ? sources[file].split('\n') : null;
    for (const m of entry.mutations ?? []) {
      const kind = GREMLINS_STATUS_KIND[m.status];
      const code = gremlinsCode(lines?.[m.line - 1], m.column, m.type);
      const equivalent =
        kind === 'survived' || kind === 'uncovered'
          ? equivalents.find(
              e => e.file === file && e.line === m.line && e.mutators.includes(m.type)
            )
          : undefined;
      mutants.push({
        file,
        line: m.line,
        column: m.column ?? 0,
        kind: equivalent ? 'suppressed' : kind,
        status: FINDING_STATUS[kind] ?? m.status,
        mutator: m.type ?? '',
        ...code,
        static: false,
        reason: equivalent?.reason ?? '',
      });
    }
  }
  const runtimeMs = Number.isFinite(report.elapsed_time)
    ? Math.round(report.elapsed_time * 1000)
    : null;
  return { mutants, reported, runtimeMs };
}

/**
 * Findings and counts for the mutants on planned (changed) lines, from each
 * planned project's report: a StrykerJS JSON report, or a Gremlins JSON
 * report for a `gremlins` project. A mutant is on a changed line when the
 * line it starts on is in a planned range of its file. Uncovered findings
 * come first, then suppressions with no reason, survivors and static
 * survivors; each group by file, line and column. Suppressed mutants are not
 * counted as mutants; they come back as `suppressions`, so the comment names
 * each reason.
 *
 * @param {Plan} plan
 * @param {Record<string, any>} reports project name -> parsed report
 * @param {{
 *   projects?: CoveredProject[], sources?: Record<string, string>,
 *   goEquivalents?: ReturnType<typeof parseGoEquivalents>
 * }} [options]
 *   `sources`: repo-relative path -> file text, for the code a Gremlins
 *   finding shows (a StrykerJS report carries its own). `goEquivalents`: the
 *   Go equivalent-mutant tables, Gremlins' suppressions.
 * @returns {{ findings: Finding[], suppressions: Suppression[], summary: Summary }}
 */
export function reportFindings(
  plan,
  reports,
  { projects = COVERED_PROJECTS, sources = {}, goEquivalents = [] } = {}
) {
  /** @type {(Finding & { column: number })[]} */
  const findings = [];
  /** @type {Suppression[]} */
  const suppressions = [];
  const counts = {
    mutants: 0,
    killed: 0,
    timeout: 0,
    survived: 0,
    uncovered: 0,
    invalid: 0,
    static: 0,
  };
  let runtimeMs = null;
  /**
   * Planned files the report has no entry for. StrykerJS omits a file it made
   * no mutants in, and a file its --mutate did not match; Gremlins omits a
   * file it made no mutants in. The comment names them, so neither reads as
   * a clean pass.
   */
  const missing = [];
  for (const planned of plan.projects) {
    const report = reports[planned.project];
    if (!report) throw new Error(`no report for planned project ${planned.project}`);
    const covered = projects.find(p => p.name === planned.project);
    const rangesOf = new Map(planned.files.map(f => [f.path, f.ranges]));
    const read =
      covered && toolOf(covered) === 'gremlins'
        ? gremlinsMutants(planned, report, rangesOf, sources, goEquivalents)
        : strykerMutants(planned, report, rangesOf);
    if (read.runtimeMs !== null) runtimeMs = (runtimeMs ?? 0) + read.runtimeMs;
    const skipped = [];
    for (const m of read.mutants) {
      if (!Number.isInteger(m.line) || !inRanges(m.line, rangesOf.get(m.file))) continue;
      if (m.kind === 'skipped') skipped.push(`${m.file}:${m.line}`);
      if (!m.kind || m.kind === 'skipped') continue;
      if (m.kind === 'suppressed') {
        const { file, line, mutator, reason } = m;
        suppressions.push({ project: planned.project, file, line, mutator, reason });
        continue;
      }
      // A static survivor counts as static, not survived (#965), and leaves
      // the score like an invalid mutant: it says nothing about the tests.
      const isStatic = m.kind === 'survived' && m.static;
      if (m.kind !== 'unexplained') {
        counts.mutants++;
        counts[isStatic ? 'static' : m.kind]++;
      }
      if (m.kind !== 'uncovered' && m.kind !== 'survived' && m.kind !== 'unexplained') continue;
      findings.push({
        project: planned.project,
        file: m.file,
        line: m.line,
        column: m.column,
        status: /** @type {Finding['status']} */ (m.status),
        mutator: m.mutator,
        original: m.original,
        mutated: m.mutated,
        ...(isStatic ? { static: /** @type {true} */ (true) } : {}),
      });
    }
    // Gremlins skips a mutant outside the lines its own `git diff` found. One
    // on a planned line means the two diffs disagree (another base, or paths
    // git printed repo-relative): its "no mutants" would be a false pass.
    if (skipped.length > 0) {
      throw new Error(
        `Gremlins skipped ${skipped.length} mutant(s) on changed lines of ${planned.project} ` +
          `(${skipped.slice(0, 3).join(', ')}): its --diff did not see the lines the plan did`
      );
    }
    for (const f of planned.files) if (!read.reported.has(f.path)) missing.push(f.path);
  }
  const RANK = { NoCoverage: 0, Ignored: 1, Survived: 2 };
  const rank = f => (f.static ? 3 : RANK[f.status]);
  const byPlace = (a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line;
  suppressions.sort((a, b) => byPlace(a, b) || (a.mutator < b.mutator ? -1 : 1));
  findings.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      a.line - b.line ||
      a.column - b.column
  );
  const detected = counts.killed + counts.timeout;
  const valid = detected + counts.survived + counts.uncovered;
  return {
    findings: findings.map(({ column, ...f }) => f),
    suppressions,
    summary: {
      ...counts,
      score: valid === 0 ? null : Math.round((detected / valid) * 1000) / 10,
      runtimeMs,
      missing,
      failing: findings.filter(failsCheck).length,
      suppressed: suppressions.length,
    },
  };
}

/** Escapes text for an HTML <code> inside a Markdown table cell. */
function cell(text, max = 80) {
  return oneLine(text, max)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '&#124;');
}

/** `1m 05s`, `42s`, or `unknown`. */
export function formatRuntime(ms) {
  if (!Number.isFinite(ms)) return 'unknown';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

const HOW_TO =
  'Each finding is a change no test noticed: add a test that fails on it, or, only for an equivalent ' +
  'mutant (one that behaves exactly like the original), suppress it with ' +
  '`// Stryker disable next-line <Mutator>: <why it is equivalent>`. A suppression with no reason, ' +
  'or whose comment names no mutator (`all`), fails the check too.';

/** Gremlins 0.6 has no suppression comment. */
const HOW_TO_GO =
  'Gremlins (Go) has no suppression comment: an equivalent Go mutant gets a row (file and line, ' +
  "mutator, reason) in its package's table in `docs/development/mutation-testing.md`, which this " +
  'check reads.';

const STATIC_NOTE =
  'A static survivor is a mutant StrykerJS ran only against the tests that load its module inside a ' +
  'test, not every test file, so it cannot credit a test that pins the value (#965). It is listed and ' +
  'does not fail the check. Its line runs when its module loads (a module-level constant): make the ' +
  'change by hand and run the spec: if a test fails, nothing to do; if none does, add one.';

const STATUS_LABEL = {
  NoCoverage: 'uncovered',
  Survived: 'survived',
  Ignored: 'suppressed, no reason or no mutator named',
};

/** The names of the tools the plan's projects run, in plan order: `StrykerJS and Gremlins`. */
function toolNames(plan, projects) {
  const NAMES = { stryker: 'StrykerJS', gremlins: 'Gremlins' };
  const names = [
    ...new Set(
      plan.projects.map(p => NAMES[toolOf(projects.find(c => c.name === p.project) ?? {})])
    ),
  ];
  return names.join(' and ');
}

/**
 * The pull-request comment body. Starts with COMMENT_MARKER, then whether the
 * check passes or fails (#975). Three shapes: nothing to mutate (an empty
 * plan), no findings, and findings (those that fail first, at most `cap`, the
 * rest counted), each marked **fails** or listed. Then the suppressions, each
 * with its reason.
 *
 * @param {Plan} plan
 * @param {{ findings: Finding[], suppressions?: Suppression[], summary: Summary } | null} result
 *   null when the plan is empty
 * @param {{ cap?: number, projects?: CoveredProject[] }} [options]
 */
export function renderComment(
  plan,
  result,
  { cap = DEFAULT_CAP, projects = COVERED_PROJECTS } = {}
) {
  const out = [COMMENT_MARKER, '## Mutation testing: changed lines', ''];
  if (plan.projects.length === 0 || !result) {
    out.push(
      `**This check passes.** Nothing to mutate: this pull request changes no non-test source in a ` +
        `covered project (${projects.map(p => `\`${p.root}\``).join(', ')}).`
    );
    return out.join('\n') + '\n';
  }
  const { findings, summary } = result;
  const suppressions = result.suppressions ?? [];
  const s = summary;
  const failing = findings.filter(failsCheck);
  const statics = findings.length - failing.length;
  if (failing.length > 0) {
    out.push(
      `**This check fails:** ${failing.length} mutant(s) on changed lines, marked **fails** below.`,
      ''
    );
  } else {
    out.push(
      '**This check passes.**' +
        (statics > 0 ? ` ${statics} static survivor(s) are listed and do not fail it.` : ''),
      ''
    );
  }
  const scope = plan.projects.map(p => `\`${p.project}\``).join(', ');
  const missing = s.missing ?? [];
  const tools = toolNames(plan, projects);
  if (missing.length > 0) {
    out.push(
      `**Not in the ${tools} report:** ${missing.map(f => `\`${f}\``).join(', ')}. ` +
        'Both tools leave out a file they made no mutants in; StrykerJS also leaves out a file ' +
        'the run did not match, and its run log\'s "Found N of M file(s) to be mutated" line ' +
        'tells which. The counts below leave these files out.',
      ''
    );
  }
  const detected = s.killed + s.timeout;
  const suppressedOnly = findings.length + suppressions.length > 0;
  if (s.mutants === 0 && suppressedOnly) {
    out.push(`No mutants ran on the changed lines in ${scope}: every one is suppressed.`);
  } else if (s.mutants === 0 && missing.length > 0) {
    out.push(`No mutants on the changed lines in ${scope} that the report has.`);
  } else if (s.mutants === 0) {
    out.push(`No mutants: the changed lines in ${scope} gave ${tools} nothing to mutate.`);
  } else if (findings.length === 0 && detected === 0) {
    out.push(
      `No valid mutants: every mutant on a changed line in ${scope} failed to compile or run, ` +
        'so they say nothing about the tests.'
    );
  } else if (findings.length === 0) {
    out.push(
      `No findings: every valid mutant on a changed line in ${scope} was killed or timed out.`
    );
  } else {
    const staticCount = s.static > 0 ? `, ${s.static} static` : '';
    out.push(
      `**${s.uncovered} uncovered, ${s.survived} survived${staticCount}** on changed lines in ${scope}. ` +
        'Uncovered: no test runs the line. Survived: tests run it, but none failed when it changed.' +
        (s.static > 0
          ? ' Static: it runs at module load; check it by hand (see the note below).'
          : '')
    );
  }
  out.push('');
  out.push(
    `Mutants: ${s.mutants} (killed ${s.killed}, timed out ${s.timeout}, survived ${s.survived}, ` +
      `uncovered ${s.uncovered}, invalid ${s.invalid}${s.static > 0 ? `, static ${s.static}` : ''}). ` +
      `Score: ${s.score === null ? 'n/a' : `${s.score}%`}. Runtime: ${formatRuntime(s.runtimeMs)}.`
  );
  if (findings.length > 0) {
    const shown = findings.slice(0, cap);
    out.push(
      '',
      '| Check | Status | File | Line | Mutator | Original | Mutated |',
      '|---|---|---|---|---|---|---|'
    );
    for (const f of shown) {
      const status = f.static ? 'static survivor' : STATUS_LABEL[f.status];
      out.push(
        `| ${failsCheck(f) ? '**fails**' : 'listed'} | ${status} | \`${f.file}\` | ${f.line} | ` +
          `${cell(f.mutator)} | <code>${cell(f.original)}</code> | <code>${cell(f.mutated)}</code> |`
      );
    }
    const rest = findings.length - shown.length;
    if (rest > 0)
      out.push('', `…and ${rest} more not shown. The full list is in the run's artifacts.`);
    // HOW_TO speaks of changes no test noticed: a static survivor is not one.
    if (failing.length > 0) out.push('', HOW_TO);
    const goFinding = findings.some(
      f => toolOf(projects.find(p => p.name === f.project) ?? {}) === 'gremlins'
    );
    if (goFinding) out.push('', HOW_TO_GO);
    if (statics > 0) out.push('', STATIC_NOTE);
  }
  if (suppressions.length > 0) {
    const shown = suppressions.slice(0, cap);
    out.push(
      '',
      `Suppressed: ${suppressions.length}, each an equivalent mutant with its reason; none fails the check.`,
      '',
      '| File | Line | Mutator | Reason |',
      '|---|---|---|---|'
    );
    for (const x of shown) {
      out.push(`| \`${x.file}\` | ${x.line} | ${cell(x.mutator)} | ${cell(x.reason, 200)} |`);
    }
    const rest = suppressions.length - shown.length;
    if (rest > 0) out.push('', `…and ${rest} more not shown.`);
  }
  return out.join('\n') + '\n';
}
