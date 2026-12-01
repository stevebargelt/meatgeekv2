# Mutation testing: run it, read a finding, handle it

Part of #409. StrykerJS changes one small piece of the source at a time (a `<` to `<=`, a condition to `true`, a
string to `""`) and runs the tests. Each change is a **mutant**. A mutant the tests fail on is **killed**. One they
pass on is a change no test notices, and on a line the pull request changed it is a **finding**:

- **uncovered** (`NoCoverage`): no test runs the line at all;
- **survived** (`Survived`): tests run the line, but none fails when it changes.

It covers `api` and `web` (`COVERED_PROJECTS` in [`tools/mutation/lib.mjs`](../../tools/mutation/lib.mjs)). It is a
review signal, never a merge gate: the review agent acts on each finding (see
[Changed lines kill their mutants](../../CODING_STANDARDS.md#changed-lines-kill-their-mutants)). How the workflow runs
is in [CI/CD](ci-cd.md#mutation-testing-413) and [tools/mutation](../../tools/mutation/README.md).

## Run it locally

From the repository root, after `corepack npm ci`.

The changed lines of your branch, as the pull request workflow runs them (writes `comment.md`, the same comment the
pull request gets, and `findings.json`, every finding, to the out directory):

```sh
git fetch origin main
git diff -U0 origin/main...HEAD > /tmp/pr.diff
node tools/mutation/ci.mjs pr --diff /tmp/pr.diff --out /tmp/mutation
cat /tmp/mutation/comment.md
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
and is titled "Mutation testing: changed lines". Each push rewrites it; a run that failed says so instead of
showing findings. Each row is one finding (this one is made up):

| Status | File | Line | Original | Mutated |
|---|---|---|---|---|
| survived | `apps/api/src/functions/cooks/range.ts` | 42 | <code>t &lt; low</code> | <code>t &lt;= low</code> |

Read it as: "if line 42 said `t <= low`, every test would still pass." Here no test puts a temperature exactly on
`low`, so nothing pins whether the boundary is in range.

The comment shows at most 20 findings. All of them, with each mutator's name, are in `findings.json` in the run's
`mutation-comment` artifact:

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
3. **Equivalent mutant**, one that behaves exactly like the original for every input: no test can kill it. Here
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
   not counted. "Hard to test" is not equivalent: write the test.

The review agent treats each finding the same way and lists every suppression it added or found in its review, so the
owner reads each reason.

## What is held for the owner

The StrykerJS configs (`apps/*/stryker.config.json`, `apps/web/stryker.jest.*`) and `tools/mutation/` decide which
lines are mutated and what the comment reports. A pull request that changes them waits for the owner, as a workflow
change does: they are in `HOLD_PATHS` of `.github/workflows/agent-review.yml`.
