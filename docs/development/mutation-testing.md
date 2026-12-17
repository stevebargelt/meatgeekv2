# Mutation testing: run it, read a finding, handle it

Part of #409. StrykerJS changes one small piece of the source at a time (a `<` to `<=`, a condition to `true`, a
string to `""`) and runs the tests. Each change is a **mutant**. A mutant the tests fail on is **killed**. One they
pass on is a change no test notices, and on a line the pull request changed it is a **finding**:

- **uncovered** (`NoCoverage`): no test runs the line at all;
- **survived** (`Survived`): tests run the line, but none fails when it changes;
- **static survivor** (`Survived` with `static: true`, #965): a survivor on code that runs when its module loads, such as a module-level constant.
  StrykerJS ran it only against tests that load the module inside a test, not the spec that imports it at file load,
  so it cannot tell whether a test pins the line.

It covers `api`, `web` and the Go modules `data-pusher` and `device-controller` (`COVERED_PROJECTS` in
[`tools/mutation/lib.mjs`](../../tools/mutation/lib.mjs)). On a pull request it is a gate on the changed lines (#975):
the check `mutation pull request` fails while a changed line has a finding that is not suppressed with its reason, and
the builder fixes each before the review starts (see
[Changed lines kill their mutants](../../CODING_STANDARDS.md#changed-lines-kill-their-mutants)). It runs on every pull
request; one with nothing to mutate passes. The nightly whole-project run is a report and fails nothing. How the
workflow runs is in [CI/CD](ci-cd.md#mutation-testing-413-417-975) and [tools/mutation](../../tools/mutation/README.md).

What fails the check, on a changed line:

| Mutant                                                                         | Fails the check?                     |
| ------------------------------------------------------------------------------ | ------------------------------------ |
| uncovered or survived                                                          | yes                                  |
| suppressed by a `// Stryker disable` comment that gives no reason              | yes                                  |
| suppressed by a comment that does not name the mutator (`all`) or is file-wide | yes                                  |
| suppressed with its reason (StrykerJS comment, or a row in a Go table below)   | no; the comment lists it with reason |
| a static survivor (#965)                                                       | no; the comment lists it             |
| killed, timed out, invalid (did not compile or run)                            | no                                   |

The check also fails when the run cannot finish (a tool crashes, a planned project has no report): it never passes
because it found nothing to read.

## Run it locally

From the repository root, after `corepack npm ci`.

The changed lines of your branch, as the pull request workflow runs them (writes `comment.md`, the same comment the
pull request gets, and `findings.json`, every finding, to the out directory), then the check itself:

```sh
git fetch origin main
git diff -U0 origin/main...HEAD > /tmp/pr.diff
node tools/mutation/ci.mjs pr --diff /tmp/pr.diff --out /tmp/mutation
cat /tmp/mutation/comment.md
node tools/mutation/ci.mjs gate --out /tmp/mutation   # exits 1, naming each mutant, when the check would fail
```

Some lines of one file, after you add a test, to see the mutant killed (60 lines: about a minute):

```sh
npx nx run api:mutate --mutate apps/api/src/functions/cooks/<file>.ts:40-60
npx nx run web:mutate --mutate apps/web/src/<file>.tsx:10-30
```

`--mutate` replaces the config's `mutate` list, so pass only source files: no spec files, no `*.testing.ts`, no
entry points. To get the ranges your branch changed in one project:
`node tools/mutation/mutation.mjs plan --diff /tmp/pr.diff --project api`.

The whole project (slow; what the nightly run does): `npx nx run api:mutate` or `npx nx run web:mutate`. It is
incremental: the second run reuses results for code and tests that did not change.

Reports go to the untracked `reports/stryker/<project>/`: `mutation.html` (open it in a browser: each mutant, the
tests that covered it, and the mutator's name) and `mutation.json`.

## Read a finding

The pull request gets one comment from `github-actions[bot]` that starts with `<!-- meatgeek-mutation-report -->`
and is titled "Mutation testing: changed lines". Its first line says whether the check passes or fails. Each push
rewrites it; a run that failed says so instead of showing findings. Each row is one finding (this one is made up):

| Check     | Status   | File                                    | Line | Mutator          | Original                | Mutated                  |
| --------- | -------- | --------------------------------------- | ---- | ---------------- | ----------------------- | ------------------------ |
| **fails** | survived | `apps/api/src/functions/cooks/range.ts` | 42   | EqualityOperator | <code>t &lt; low</code> | <code>t &lt;= low</code> |

Read it as: "if line 42 said `t <= low`, every test would still pass." Here no test puts a temperature exactly on
`low`, so nothing pins whether the boundary is in range. The `mutation pull request` job's log names the same mutant
(`fails the check: apps/api/src/functions/cooks/range.ts:42 EqualityOperator (Survived)`).

A row marked `listed` is a **static survivor**: a mutant in code that runs when its module loads (a module-level
constant), which StrykerJS ran only against the tests that load the module inside a test, not every test file, so it
cannot credit the spec that pins the value (#965). It does not fail the check, the counts give it as `static`, not
`survived`, and the score leaves it out; check it by hand (step 3 below). Below the findings, the comment lists every
suppression with its reason.

The comment shows at most 20 findings, those that fail first. All of them, with `fails` on each, are in
`findings.json` in the run's `mutation-comment` artifact:

```sh
run=$(gh run list --workflow mutation.yml --branch <branch> --limit 1 --json databaseId --jq '.[0].databaseId')
gh run download "$run" -n mutation-comment -D /tmp/mutation
```

The comment's counts also name **invalid** mutants (did not compile or run) and **timed out** ones; neither is a
finding. "Not in the StrykerJS report" lists a changed file StrykerJS made no mutants in, or did not match; it is
not a pass for that file.

## Handle a finding

1. **Add a test that fails on the mutant.** Make the mutated change by hand, write the test, watch it fail, undo the
   change, watch it pass. For the row above: a reading exactly on `low` is in range. Then run `nx run
<project>:mutate --mutate <file>:<line>-<line>` to see it killed.
2. **Uncovered**: the same as step 1. A test that only runs the line turns `uncovered` into `survived`; it must also
   fail on the mutant. A line no test can reach is often dead code; delete it instead.
3. **Static**: make the change by hand and run the file's spec. If a test fails, the spec pins the line and nothing
   is needed (say so in the review, with the command you ran and the test that failed); if none fails, add a test as
   in step 1.
4. **Equivalent mutant**, one that behaves exactly like the original for every input: no test can kill it. Here
   `BlockStatement` empties the early return's block, and the `map` below returns `[]` for an empty list too.
   Suppress it on the line above, with the mutator's name (from `findings.json` or the HTML report) and the reason:

   ```ts
   // Stryker disable next-line BlockStatement: with the block empty, the map below returns [] for an empty list too
   if (readings.length === 0) {
     return [];
   }
   return readings.map(toPoint);
   ```

   The comment ignores every mutant the named mutator makes on that line, so each of them must be equivalent. The
   same line's `ConditionalExpression` mutants show why: `if (false)` is equivalent, but `if (true)` returns `[]` for
   every list, and a test with one reading kills it. Naming `ConditionalExpression` would hide that one too.

   `next-line` and one named mutator, never `all` or a file-wide `// Stryker disable` without a
   `// Stryker restore`: those hide the next real finding too. A suppressed mutant is reported as `Ignored` and
   not counted. A comment with no reason after the colon, or one that does not name the mutator (`all`) or has no `// Stryker restore` below it, still fails the check. "Hard to test" is not equivalent:
   write the test.

The comment lists every suppression on a changed line with its reason, so the owner reads each one.

## Go modules: record an equivalent mutant

Gremlins (the Go modules' tool; see [tools/mutation](../../tools/mutation/README.md#go-modules-gremlins)) has no
comment that suppresses one line's mutant. An equivalent Go mutant is recorded here instead, in the table for its
package: file and line, the mutator (as `gremlins unleash` prints it), and a one-line reason. The check reads these
tables (`parseGoEquivalents` in `tools/mutation/lib.mjs`): a lived or not-covered mutant on a row's file, line and
mutator is suppressed, listed with the row's reason, and does not fail it. A row is read only under a
`` ### `apps/<module>/<package>` `` heading, with the file and line in backticks in the first cell, each mutator in
backticks in the second and the reason in the third. When the line moves, update its number in the same pull
request; a stale number suppresses nothing, and the mutant fails the check again. Steps 1 and 2 above still come first:
a mutant goes in a table only when no input can tell it apart, or when it is marked _not observable_ (below).

To see one package's mutants, from the module root (`GOTOOLCHAIN=local`, an installed Go at least as new as `go.mod`):

```sh
gremlins unleash --exclude-files '_test\.go$' ./internal/queue
```

Some survivors below are not equivalent but cannot be seen by a test that keeps off real time and the real disk's
durability (the background flush's ticker), or need a failure a test cannot cause. They are marked
_not observable_, with what would observe them. "Hard to test" is not _not observable_: a test in the package can
reach the queue's own fields, so it can close the segment file under the queue to fail a flush or an `fsync`.

### `apps/data-pusher/internal/queue` (#515)

| File:line        | Mutator                                          | Why it survives                                                                                                    |
| ---------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `queue.go:62`    | `CONDITIONALS_BOUNDARY`, `CONDITIONALS_NEGATION` | _Not observable_: the interval only changes when the background flush ticks, which needs real time.                |
| `queue.go:171`   | `CONDITIONALS_BOUNDARY`                          | Truncating a segment to the size it already has changes nothing.                                                   |
| `queue.go:184`   | `CONDITIONALS_BOUNDARY`                          | At equality the head is set to the value it already has.                                                           |
| `queue.go:188`   | `CONDITIONALS_BOUNDARY`                          | At equality the head is set to the value it already has.                                                           |
| `queue.go:199`   | `CONDITIONALS_BOUNDARY`                          | Reopening appends to an exactly full segment, but `Enqueue` (L249) rotates before it writes to a full segment.     |
| `queue.go:284`   | `CONDITIONALS_BOUNDARY`                          | With head equal to next id no record has that id, so the scan below finds none and returns not ok too.             |
| `queue.go:295`   | `INVERT_NEGATIVES`, `ARITHMETIC_BASE`            | The loop always overwrites `segIdx`: the head is never below the first segment's first id (L184).                  |
| `queue.go:315`   | `CONDITIONALS_BOUNDARY`                          | Reading at the segment's end returns end of file, which returns not ok as leaving the loop does.                   |
| `queue.go:371`   | `CONDITIONALS_BOUNDARY`                          | At equality the eviction loop below does not run and nothing is logged.                                            |
| `queue.go:380`   | `CONDITIONALS_BOUNDARY`                          | At equality `firstUnacked` is set to the value it already has.                                                     |
| `queue.go:383`   | `CONDITIONALS_BOUNDARY`                          | At equality the difference added to `dropped` is 0.                                                                |
| `queue.go:391`   | `CONDITIONALS_BOUNDARY`                          | At equality the head is set to the value it already has.                                                           |
| `queue.go:438`   | `CONDITIONALS_NEGATION` (`cerr != nil`)          | _Not observable_: differs only when the file's close fails after its `fsync` succeeded, which a test cannot cause. |
| `queue.go:499`   | `CONDITIONALS_BOUNDARY`                          | The interval is never 0 or less after the defaults, so neither comparison is true.                                 |
| `queue.go:499`   | `CONDITIONALS_NEGATION`                          | _Not observable_: the background flush stops at once, which only a ticking clock shows.                            |
| `queue.go:510`   | `CONDITIONALS_BOUNDARY`, `CONDITIONALS_NEGATION` | _Not observable_: runs only when the background flush ticks.                                                       |
| `segment.go:74`  | `CONDITIONALS_BOUNDARY`                          | No two segments share a first id, so the sort order is the same.                                                   |
| `segment.go:87`  | `CONDITIONALS_BOUNDARY`                          | Writing an empty payload writes nothing.                                                                           |
| `segment.go:101` | `CONDITIONALS_NEGATION` (both)                   | Both branches return `io.EOF`.                                                                                     |
| `segment.go:110` | `CONDITIONALS_BOUNDARY`                          | Reading 0 bytes succeeds and leaves the empty payload as it is.                                                    |
| `segment.go:135` | `CONDITIONALS_BOUNDARY`                          | Reading at the file's end returns end of file, which returns the same values as leaving the loop.                  |

Gremlins also reports `queue.go:26`, `27` and `29` (the default sizes, constant expressions) and the background
flush's `queue.go:511` and `513` as not covered: no test reaches them without real time or 4 MB of writes per default.

### `apps/data-pusher/cmd` (#590)

| File:line     | Mutator                 | Why it survives                                                                                                                                                                                            |
| ------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main.go:118` | `CONDITIONALS_NEGATION` | _Not observable_: `SetupMetrics` fails only when the OTLP exporter cannot be built, and `otlpmetrichttp` drops an endpoint it cannot parse instead of failing, so no input the binary reads makes it fail. |
| `main.go:125` | `CONDITIONALS_NEGATION` | Killed by `TestPusherBinary_ExitsWhenRunFails`, which runs `main` in a child process; Gremlins reads coverage only from the test process, so it reports the line as not covered.                           |

### `apps/data-pusher/internal/iothub` (#590)

| File:line       | Mutator               | Why it survives                                                                                                                                |
| --------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `client.go:458` | `ARITHMETIC_BASE`     | `gen` is only compared for equality, and counting down from 0 gives each connection a distinct gen just as counting up does.                   |
| `client.go:462` | `INCREMENT_DECREMENT` | `liveGen` is only compared for equality and with 0, and counting down from 0 gives each dial a distinct, non-zero id just as counting up does. |

### `apps/data-pusher/internal/telemetry` (#590)

| File:line       | Mutator           | Why it survives                                                                                                                 |
| --------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `metrics.go:70` | `ARITHMETIC_BASE` | `60 / time.Second` is 0, and `sdkmetric.WithInterval` uses its default of 60 s for an interval of 0 or less: the same interval. |

### `apps/device-controller/internal/rtd`

None. The boundary mutants on `divider.go:67`, `divider.go:85`, `rtd.go:67` and `rtd.go:73` looked equivalent
because no 10-bit count reaches them, but each changes what the function returns for an input it accepts (a rail
count, port 5, a sample or temperature exactly on a limit). `limits_test.go` kills them.

## What is held for the owner

The StrykerJS configs (`apps/*/stryker.config.json`, `apps/web/stryker.jest.*`) and `tools/mutation/` decide which
lines are mutated and what the comment reports. A pull request that changes them waits for the owner, as a workflow
change does: they are in `HOLD_PATHS` of `.github/workflows/agent-review.yml`.
