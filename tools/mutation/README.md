# mutation

The diff planner and findings reporter for mutation testing on pull requests
(#411, part of #409). It decides **which lines to mutate** (the non-test source
lines a pull request changes, in covered projects) and turns a StrykerJS
report into **the pull-request comment** (each uncovered or surviving mutant on
a changed line). It does not run StrykerJS itself.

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
`npx nx run api:mutate --mutate <value>`.

What counts:

- **Covered projects:** `COVERED_PROJECTS` in `lib.mjs`, one list: the
  projects with a `stryker.config.json` and a `mutate` target, `apps/api` and
  `apps/web` today.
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
  --summary summary.json --findings findings.json [--cap 20] [--runtime-ms MS] > comment.md
```

`--report PROJECT=FILE` gives each planned project's StrykerJS JSON report
(mutation-testing-elements schema; file keys relative to the project root or
to the repository root). A planned project without a report is an error. With
an empty plan, no report is needed. StrykerJS leaves a file out of its report
when it made no mutants in it, and when the run's `--mutate` did not match it.
A planned file the report has no entry for is named in the comment ("Not in
the StrykerJS report") and in the summary's `missing`, so neither case reads as
a clean pass; the run log's `Found N of M file(s) to be mutated` line tells
the two apart.

Only mutants that start on a planned line count. Statuses:

| StrykerJS status               | Counted as  | A finding? |
| ------------------------------ | ----------- | ---------- |
| `NoCoverage`                   | uncovered   | yes, first |
| `Survived`                     | survived    | yes        |
| `Killed`                       | killed      | no         |
| `Timeout`                      | timed out   | no         |
| `CompileError`, `RuntimeError` | invalid     | no         |
| `Ignored`, `Pending`           | not counted | no         |

The score is (killed + timed out) / (killed + timed out + survived +
uncovered), or none when that is zero. The runtime is `--runtime-ms`, the
time the caller measured around `stryker run`. StrykerJS 10's JSON report
carries no times. Without `--runtime-ms`, the runtime is the sum of the
report's `performance` times when the report has them, and otherwise
"unknown".

Outputs:

- **stdout, the comment:** Markdown that starts with
  `<!-- meatgeek-mutation-report -->`, so a workflow finds and updates its one
  comment. Findings come in a table (status, file, line, original code,
  mutated code), uncovered first, at most `--cap` (default 20) with the rest
  counted. A pull request with no findings, one whose mutants all failed to
  compile or run, one whose changed lines gave no mutants, and one with
  nothing to mutate each get their own sentence.
- **`--summary FILE`:** `{ nothingToMutate, mutants, killed, timeout,
survived, uncovered, invalid, score, runtimeMs, missing, findings }` for the
  job summary (`missing`: planned files the report has no entry for).
- **`--findings FILE`:** every finding (uncapped) as JSON, for the review agent.

Exit codes: 0 done (findings are not a failure), 2 a usage or input error.

## The workflow: `mutation.yml`

`workflow/mutation.yml` (#413) runs the two commands above on pull requests
and nightly. Until the owner moves it to `.github/workflows/mutation.yml`
(`git mv`), it is written here: an agent's token cannot push workflow files.
`libs/api-interfaces/src/lib/mutation-workflow.spec.ts` reads it from
whichever of the two places it is in.

It is a review signal, never a gate: not part of the CI/CD Pipeline, and no
branch-protection check. The repository variable
`MUTATION_TESTING_DISABLED=true` turns it off.

- **Pull request** that changes `apps/api/src/**/*.ts` or
  `apps/web/src/**/*.{ts,tsx}`: job `mutation pull request` runs
  `ci.mjs pr` on the diff between the merge commit and the base branch
  (`git diff -U0 HEAD^1 HEAD`), adds the comment to the job summary, and
  uploads it (`mutation-comment`) and the HTML and JSON reports
  (`mutation-reports`). It first restores each project's incremental file
  from the Actions cache (the last nightly run's), so StrykerJS reuses
  results for mutants on unchanged code and tests. Its token reads only. Job `mutation comment` then runs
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
  and the incremental file.

```sh
node tools/mutation/ci.mjs pr --diff /tmp/pr.diff --out /tmp/mutation
node tools/mutation/ci.mjs comment --repo OWNER/NAME --pr 123 --out /tmp/mutation
```

`pr` plans the diff, deletes each planned project's old JSON report, runs
`npx nx run <project>:mutate --mutate <ranges>` for it (the report path is the
`jsonReporter.fileName` of its `stryker.config.json`), measures the time and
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

| File                    | What it is                                                       |
| ----------------------- | ---------------------------------------------------------------- |
| `mutation.mjs`          | The CLI.                                                         |
| `lib.mjs`               | The covered projects, the diff parser and planner, the reporter. |
| `ci.mjs`                | The workflow's pull-request steps: run, then comment.            |
| `workflow/mutation.yml` | The workflow, until it moves to `.github/workflows/`.            |
| `run-tests.mjs`         | Runs `test/*.test.mjs` with file and test-count floors.          |
| `test/`                 | The tool's tests and their fixture diffs and StrykerJS reports.  |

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
`changed.diff`'s plan. `test/cli.test.mjs` runs the CLI. `test/ci.test.mjs`
runs `ci.mjs` with fake `npx` and `gh` on `PATH`: the mutate command it runs,
a stale report, a failed target, and creating, updating or skipping the
comment. CI runs the suite as
`mutation-tool` in `test-repeat.yml`, the way it runs the no-real-time guard's
own tests: 50 times in the nightly run on `main` after a change to
`tools/mutation/**`, and in the Sunday run of every suite. No pull request
check runs it; run it yourself before you push a change here.
