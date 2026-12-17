# mutation

The diff planner and findings reporter for mutation testing on pull requests
(#411, part of #409). It decides **which lines to mutate** (the non-test source
lines a pull request changes, in covered projects) and turns a StrykerJS or
Gremlins report into **the pull-request comment** (each uncovered or surviving
mutant on a changed line) and **the check** (#975): `ci.mjs gate` fails the
pull request while one of them is neither killed nor suppressed with its
reason. `mutation.mjs` runs neither tool; `ci.mjs pr` does.

Node built-ins only. Nothing to install.

## Plan: which lines to mutate

```sh
git diff -U0 origin/main...HEAD > /tmp/pr.diff
node tools/mutation/mutation.mjs plan --diff /tmp/pr.diff              # the plan, as JSON
git diff -U0 origin/main...HEAD | node tools/mutation/mutation.mjs plan  # the same, from stdin
node tools/mutation/mutation.mjs plan --diff /tmp/pr.diff --project api
#   apps/api/src/lib/validation.ts:12-12,apps/api/src/lib/validation.ts:20-22
```

The plan lists, per covered project that has changed source, each file with
its changed line ranges and the same ranges in StrykerJS's
`--mutate path:start-end` form, relative to the repository root (each
project's `mutate` target runs StrykerJS from there):

```json
{
  "projects": [
    {
      "project": "api",
      "root": "apps/api",
      "files": [
        {
          "path": "apps/api/src/lib/validation.ts",
          "ranges": [
            [12, 12],
            [20, 22]
          ]
        }
      ],
      "mutate": ["apps/api/src/lib/validation.ts:12-12", "apps/api/src/lib/validation.ts:20-22"]
    }
  ]
}
```

`--project NAME` prints only that project's `mutate` list, comma-separated
(an empty line when the project has nothing to mutate): the value for
`npx nx run api:mutate --mutate <value>`. `--tools` prints instead
`stryker=true|false` and `gremlins=true|false`, whether the plan needs each
tool: the workflow appends them to `$GITHUB_OUTPUT` and installs only those.

What counts:

- **Covered projects:** `COVERED_PROJECTS` in `lib.mjs`, one list: the
  projects with a `stryker.config.json` and a `mutate` target (`apps/api`,
  `apps/web`), and the Go modules (`apps/data-pusher`,
  `apps/device-controller`, [below](#go-modules-gremlins)).
- **Source:** TypeScript under `<root>/src/`. Never `*.spec.ts` or `*.test.ts`
  (emulator and integration specs included), `*.testing.ts` helpers, `*.d.ts`,
  `generated/`, `__mocks__/`, `__fixtures__/`, `__tests__/` or `test/`.
- **Entry points:** never the files a project's Stryker config leaves out by
  name (`apps/api/src/main.ts`, `apps/web/src/main.tsx`,
  `apps/web/src/silent-renew/main.ts`). `--mutate` replaces the config's
  `mutate` list, so its exclusions stop applying; each project's `exclude` in
  `COVERED_PROJECTS` repeats them. Change both together.
- **Lines:** lines added or changed on the new side of the diff. A pure
  deletion, a deleted file and a rename with no content change add nothing; a
  renamed file with changes is planned under its new path.

## Report: the pull-request comment

```sh
node tools/mutation/mutation.mjs report --plan plan.json \
  --report api=reports/stryker/api/mutation.json \
  --summary summary.json --findings findings.json [--cap 20] [--runtime-ms MS] \
  [--go-equivalents docs/development/mutation-testing.md] > comment.md
```

`--report PROJECT=FILE` gives each planned project's StrykerJS JSON report
(mutation-testing-elements schema; file keys relative to the project root or
to the repository root), or for a Go module its Gremlins JSON report
([below](#go-modules-gremlins)). A planned project without a report, or with
the other tool's report, is an error. With
an empty plan, no report is needed. StrykerJS leaves a file out of its report
when it made no mutants in it, and when the run's `--mutate` did not match it.
A planned file the report has no entry for is named in the comment ("Not in
the StrykerJS report", or Gremlins') and in the summary's `missing`, so neither case reads as
a clean pass; the run log's `Found N of M file(s) to be mutated` line tells
the two apart.

Only mutants that start on a planned line count. Statuses:

| StrykerJS status               | Counted as  | A finding? |
| ------------------------------ | ----------- | ---------- |
| `NoCoverage`                   | uncovered   | yes, first |
| `Survived`                     | survived    | yes        |
| `Survived` with `static: true` | static      | yes, last  |
| `Killed`                       | killed      | no         |
| `Timeout`                      | timed out   | no         |
| `CompileError`, `RuntimeError` | invalid     | no         |
| `Ignored`, `Pending`           | not counted | see below  |

What fails the check (#975): every finding except a static survivor.

- **`Survived` with `static: true`:** a static survivor (#965), a finding
  that is listed and does not fail the check. StrykerJS ran it only against
  the tests that load its module inside a test, so it cannot credit the spec
  that pins the value.
- **`Ignored`, by its `statusReason`:** a `// Stryker disable` comment that
  gives a reason is a **suppression**, listed in the comment with that
  reason, never a finding. One that gives none (StrykerJS's
  `Ignored using a comment`, or no reason at all) is a finding with status
  `Ignored` that fails the check, and so is one whose comment does not
  name the mutator (`all`, another mutator, a range `disable` with no
  `restore` below it, or a report with no source to
  read it from: `namesMutator`). One `ignoreStatic` left out
  (`Static mutant ...`) is not counted, as before.
- **Go:** `--go-equivalents FILE` reads the equivalent-mutant tables of
  `docs/development/mutation-testing.md` (`parseGoEquivalents`); a `LIVED`
  or `NOT COVERED` mutant on a row's file, line and mutator is a suppression
  with the row's reason. `ci.mjs pr` passes the doc when it is there.

A **static** mutant (#965) changes code that runs when its module loads, such
as a module-level constant. With `ignoreStatic` on (both configs), StrykerJS
runs it against only the tests it saw load the module inside a test; a spec
that imports the module at file load is attributed to no test and never runs.
So a static survivor says nothing about whether a test pins the line: the
comment lists it as `static survivor` (a `Survived` finding with `static:
true`), after the survivors, with a note on checking it by hand; the counts
give it as `static`, not `survived`, and the score leaves it out.

The score is (killed + timed out) / (killed + timed out + survived +
uncovered), or none when that is zero. The runtime is `--runtime-ms`, the
time the caller measured around `stryker run`. StrykerJS 10's JSON report
carries no times. Without `--runtime-ms`, the runtime is the sum of the
report's `performance` times when the report has them, and otherwise
"unknown".

Outputs:

- **stdout, the comment:** Markdown that starts with
  `<!-- meatgeek-mutation-report -->`, so a workflow finds and updates its one
  comment. Its first line says whether the check passes or fails. Findings
  come in a table (check: **fails** or listed, status, file, line, mutator,
  original code, mutated code): uncovered first, then suppressions with no
  reason, survivors and static survivors, at most `--cap` (default 20) with
  the rest counted. Then the suppressions, each with its reason. A pull
  request with no findings, one whose mutants all failed to compile or run,
  one whose changed lines gave no mutants, and one with nothing to mutate
  each get their own sentence.
- **`--summary FILE`:** `{ nothingToMutate, mutants, killed, timeout,
survived, uncovered, invalid, score, runtimeMs, missing, findings, failing,
static, suppressed }` for the job summary (`missing`: planned files the
  report has no entry for; `failing`: findings that fail the check;
  `static`: static survivors, counted apart from `survived`).
- **`--findings FILE`:** every finding (uncapped) as JSON, each with `fails`
  (whether it fails the check), for `ci.mjs gate`.

Exit codes: 0 done (findings are not a failure here; `ci.mjs gate` fails the
check), 2 a usage or input error.

## Go modules: Gremlins

`apps/data-pusher` and `apps/device-controller` (#417) are mutated with
[Gremlins](https://gremlins.dev) 0.6.0, in its own diff mode:

```sh
go install github.com/go-gremlins/gremlins/cmd/gremlins@v0.6.0
git diff -U0 origin/main... > /tmp/pr.diff
node tools/mutation/ci.mjs pr --diff /tmp/pr.diff --base origin/main --out /tmp/mutation
```

For each Go module the plan has, `ci.mjs pr` runs, in the module root:

```sh
GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=diff.relative GIT_CONFIG_VALUE_0=true \
  GIT_CONFIG_KEY_1=diff.context GIT_CONFIG_VALUE_1=0 \
  gremlins unleash --diff <base> [--tags testserver] \
  --exclude-files '_test\.go$' --exclude-files '(^|/)[a-z0-9_]+test/' \
  --exclude-files '(^|/)(testdata|vendor)/' [--exclude-files '^test-main\.go$'] \
  --output <repo>/reports/gremlins/<module>/gremlins.json .
```

- **`--diff <base>`:** Gremlins runs `git diff --merge-base <base>` itself and
  marks every mutant outside those lines `SKIPPED`. It matches the diff's file
  names against module-relative ones, but git prints repo-relative names;
  `diff.relative=true` (for this command only) makes git print, and keep to,
  the module's own. Without it every mutant is skipped. Gremlins also reads
  each hunk as one range starting after its leading context and spanning its
  added lines (`internal/diff/diff.go`), which is right only for hunks with no
  context: `diff.context=0` makes git print those. Without it, two changed
  lines within 6 of each other share a hunk, and the second one's mutants are
  skipped. Both settings are appended to any `GIT_CONFIG_*` the caller has.
  A `SKIPPED` mutant on a planned line is therefore an error, never "no
  mutants": the two diffs disagree. Plan from committed changes only: Gremlins
  diffs the working tree, so an uncommitted edit makes them disagree too.
- **`--tags testserver`** for `device-controller`, whose tests need it (the
  same tag `make test` passes).
- **What is not mutated:** `_test.go`, test-helper packages (a directory
  named `*test`, Go's `httptest` convention: `clocktest`, `iothubtest`,
  `provisiontest`), `testdata/`, `vendor/`, and `device-controller`'s
  `test-main.go` (the mock API `make dev` serves). The plan skips the same
  files (`GO_NOT_SOURCE` and `exclude` in `lib.mjs`).
- **A full Go toolchain:** Gremlins first runs `go test -cover`, which needs
  the `covdata` tool. A toolchain Go auto-downloads for a newer `go.mod` line
  (`GOTOOLCHAIN=auto`) has none, and the run fails with `go: no such tool
"covdata"`. The workflow installs Go with setup-go and sets
  `GOTOOLCHAIN=local`; locally, use an installed Go at least as new as
  `device-controller`'s `go.mod` (1.25).
- **No diff, whole module:** Gremlins mutates the whole module when its diff
  is empty. `ci.mjs` runs it only for a module the plan has changed source in,
  so its diff is never empty.

Gremlins' report (`-o`) gives each mutant's file, line, column, type and
status; no code. The reporter reads the planned files from the working tree
and shows the source line as the original and the same line with the token
at that column swapped (Gremlins' own table, `internal/engine/mappings.go`) as
the mutant. Its statuses, under StrykerJS's names in findings:

| Gremlins status | Counted as                 | A finding?           |
| --------------- | -------------------------- | -------------------- |
| `NOT COVERED`   | uncovered                  | yes, as `NoCoverage` |
| `LIVED`         | survived                   | yes, as `Survived`   |
| `KILLED`        | killed                     | no                   |
| `TIMED OUT`     | timed out                  | no                   |
| `NOT VIABLE`    | invalid                    | no                   |
| `SKIPPED`       | an error on a planned line | no                   |

Gremlins has no suppression comment. An equivalent Go mutant gets a row in
its package's table in `docs/development/mutation-testing.md`, which the
report reads (`--go-equivalents`).

Baseline, whole module, on a 4-core Linux runner (#417); the counts leave out
the files excluded above. Efficacy is killed / (killed + lived); mutant coverage is (killed +
lived) / (killed + lived + not covered), both as Gremlins reports them.

| Module              | Mutants | Killed | Lived | Not covered | Efficacy | Mutant coverage | Runtime |
| ------------------- | ------- | ------ | ----- | ----------- | -------- | --------------- | ------- |
| `device-controller` | 151     | 79     | 8     | 64          | 90.80%   | 57.62%          | 56s     |
| `data-pusher`       | 690     | 428    | 94    | 161         | 81.99%   | 76.43%          | 41m 26s |

`data-pusher`'s counts leave out its `*test` helper packages, but that run
mutated them too, and its runtime includes them; 7 of its mutants timed out
(each waits out the test timeout). A whole-module run is the nightly kind;
pull requests mutate only their changed lines.

A diff run spends most of its time on the coverage step (`go test -cover` of
the whole module); one changed line of `data-pusher` took 17s.

## The workflow: `mutation.yml`

`.github/workflows/mutation.yml` runs the two commands above on pull requests
and nightly. #413 wrote the workflow; #417 added its Go steps. An agent's token
cannot push workflow files, so a change to the workflow is written at
`.github/staged-workflows/mutation.yml` first, and the pull request's merge
moves it over the installed one (`agent-install-workflows.yml`).
`libs/api-interfaces/src/lib/mutation-workflow.spec.ts` reads the staged copy
while it exists, and otherwise the installed one.

Not part of the CI/CD Pipeline. On a pull request it is a gate on the
changed lines (#975); the nightly run is a report. The repository variable
`MUTATION_TESTING_DISABLED=true` turns it off.

- **Every pull request** to `main`, with no path filter: job
  `mutation pull request` is meant as a required check, and one that never
  reports would block the pull request. It first plans the diff between the
  merge commit and the base branch (`git diff -U0 HEAD^1 HEAD`,
  `mutation.mjs plan --tools`) on the runner's own Node, then sets up only
  what the plan needs: `npm ci` and each project's incremental file from the
  Actions cache (the last nightly run's, so StrykerJS reuses results for
  mutants on unchanged code and tests) for a StrykerJS project; Go and
  Gremlins 0.6.0 for a Go module. It runs `ci.mjs pr --base HEAD^1` (with
  nothing to mutate, no tool), adds the comment to the job summary, uploads
  it (`mutation-comment`) and the StrykerJS HTML and JSON and Gremlins JSON
  reports (`mutation-reports`), and last runs `ci.mjs gate`, which fails the
  job on a finding that fails the check. Its token reads only. Job `mutation comment` then runs
  the base branch's `ci.mjs comment` with `pull-requests: write`, only for a
  pull request from this repository, never a fork's. So a change to
  `ci.mjs comment` takes effect on the pull requests after it merges. It also
  runs when the mutate job failed (not when it was cancelled by a newer push),
  so the failure replaces an earlier push's findings. If that job failed
  before `ci.mjs pr` wrote a comment (an `npm ci` failure, say), there is no
  `mutation-comment` artifact and the comment job fails too.
- **Nightly** (06:47 UTC) **and by hand:** job `mutation nightly <project>`
  runs `npx nx run <project>:mutate` on the whole of `api` and of `web`,
  incremental: the incremental file comes from the Actions cache and is saved
  back after the run. Artifact `mutation-nightly-<project>` holds the reports
  and the incremental file. The Go modules have no nightly run yet.

```sh
node tools/mutation/ci.mjs pr --diff /tmp/pr.diff [--base HEAD^1] --out /tmp/mutation
node tools/mutation/ci.mjs gate --out /tmp/mutation
node tools/mutation/ci.mjs comment --repo OWNER/NAME --pr 123 --out /tmp/mutation
```

`gate` (#975) reads `summary.json` and `findings.json` and exits 1 when a
finding fails the check (each one without `fails: false`), printing each as
`file:line mutator (status)`; also when the run failed or left no summary or
findings file, so it never passes because it found nothing to read. With
nothing to mutate it passes and says so. A static survivor is printed as
listed and passes.

`pr` plans the diff, deletes each planned project's old JSON report, runs
`npx nx run <project>:mutate --mutate <ranges>` for it (the report path is the
`jsonReporter.fileName` of its `stryker.config.json`), or for a Go module
Gremlins as above against `--base` (default `HEAD^1`), measures the time and
writes `plan.json`, `comment.md`, `summary.json` and `findings.json` to the
out directory. With nothing to mutate it runs no StrykerJS. A failed mutate
target, a missing report or a failed report writes a `comment.md` that says
the run failed (no findings), a `summary.json` with `failed: true` and the
reason, and exits 1.

`comment` finds the comment that `github-actions[bot]` wrote starting with the
marker (on any page) and updates it, or creates one. With nothing to mutate,
or after a failed run, it only updates: a pull request that changes only
tests gets no new comment, and a failure replaces earlier findings rather
than adding a comment to a run that is red already. A person's comment that
quotes the marker is left alone.

## Files

| File            | What it is                                                                |
| --------------- | ------------------------------------------------------------------------- |
| `mutation.mjs`  | The CLI.                                                                  |
| `lib.mjs`       | The covered projects, the diff parser and planner, the reporter.          |
| `ci.mjs`        | The workflow's pull-request steps: run, gate, then comment.               |
| `run-tests.mjs` | Runs `test/*.test.mjs` with file and test-count floors.                   |
| `test/`         | The tool's tests and their fixture diffs, StrykerJS and Gremlins reports. |

## Tests

```sh
node tools/mutation/run-tests.mjs
node tools/test-repeat/test-repeat.mjs run mutation-tool --runs 50
```

`test/plan.test.mjs` plans each diff under `test/fixtures/diffs/` (added,
changed and deleted lines, several hunks and files, a rename, uncovered
projects, test and generated files). `test/report.test.mjs` reports each
StrykerJS report under `test/fixtures/reports/` (mixed statuses, all killed, no
mutants, compile errors only, more findings than the cap) against
`changed.diff`'s plan. `test/gremlins.test.mjs` plans `go.diff` (Go source,
tests, helper packages, testdata, `test-main.go`) and reports each Gremlins
report under `test/fixtures/reports/gremlins-*.json` (mixed statuses, all
killed, not covered, no mutants on changed lines, skipped on changed lines).
`test/gate.test.mjs` (#975) runs the reporter and `ci.mjs gate` on each
recorded report under `test/fixtures/reports/gate-*.json`: a survivor and an
uncovered mutant fail, the same mutants suppressed with a reason pass, a
suppression with no reason fails, a static survivor passes and is listed,
nothing to mutate passes, and a planned project with no report fails; it also
parses `test/fixtures/go-equivalents.md` and the real doc's Go tables.
`test/cli.test.mjs` runs the CLI. `test/ci.test.mjs`
runs `ci.mjs` with fake `npx`, `gremlins` and `gh` on `PATH`: the mutate and
Gremlins commands it runs, a stale report, a failed target, and creating,
updating or skipping the comment. CI runs the suite as
`mutation-tool` in `test-repeat.yml`, the way it runs the no-real-time guard's
own tests: 50 times in the nightly run on `main` after a change to
`tools/mutation/**`, and in the Sunday run of every suite. No pull request
check runs it; run it yourself before you push a change here.
