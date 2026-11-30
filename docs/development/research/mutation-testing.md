# Mutation testing for the MeatGeek V2 monorepo

Research note, 2026-11-30. Tool versions and maintenance status were read from each tool's GitHub repository on that
date. Nothing here is installed or wired into CI yet.

## Short answer

Mutation testing can catch tests that run code without checking what it does, and agent-written tests often look
like that. Use it **on the lines a pull request changes, as a review signal first**, not as a whole-repo score gate.
That is how Google runs it at scale ([Petrović & Ivanković 2018][google-2018]; [Petrović et al. 2022][google-tse]).

Recommendation per stack, ranked by payoff over effort:

1. **TypeScript (api, web, libs): StrykerJS 10.x with `@stryker-mutator/jest-runner`.** Actively maintained
   (v10.1.1, 2026-10-23), supports Jest 29 with per-test coverage, and lets you mutate only line ranges
   (`--mutate file.ts:5-7`), which is what diff-only runs need. Start with `libs/data-models` and `libs/utils`, then
   `apps/api`.
2. **Go (data-pusher, device-controller): Gremlins v0.6.0.** It has a built-in `--diff origin/main` mode, exit-code
   thresholds and `--tags`. It is 0.x, so flags can change between minor releases ([README][gremlins-readme]).
3. **Python (apps/hat): Cosmic Ray** if you want it at all. It runs the existing `unittest` command and has a git-diff
   filter. mutmut is more popular but runs pytest. The hat code is small, so this is optional.
4. **Swift (apps/ios): Muter 17, local and opt-in only. Do not put it in CI yet.** Release 17 (2026-11-25) came out
   after a three-year gap and fixed scores that were wrong before ([release notes][muter-17]). MeatGeekKit is
   iOS-only, so Muter must use `xcodebuild`, and it tests one mutant at a time on that path ([README][muter-readme]).

The first step for this repo is at the end: Stryker on `libs/data-models` with a non-blocking PR job on changed lines.

## What mutation testing is

A mutation tool makes many small, deliberate faults in the production code (`<` becomes `<=`, `&&` becomes `||`, a
statement is deleted, a string is emptied). Each faulty copy is a *mutant*. It runs the tests against every mutant. If
a test fails, the mutant is *killed*. If every test still passes, it *survived*, which means no test checks that
behaviour. The idea goes back to DeMillo, Lipton and Sayward ([1978][demillo]).

The **mutation score** is detected ÷ valid. Stryker defines detected = killed + timeout and valid = detected +
survived + no-coverage. Compile errors and runtime errors are left out of the score
([mutant states and metrics][stryker-metrics]). Gremlins calls the matching number *test efficacy*,
`KILLED / (KILLED + LIVED)`, and reports *mutant coverage* separately ([unleash docs][gremlins-unleash]).

Why it beats line coverage for this purpose: coverage counts a line as tested if a test runs it, even when the test
makes no assertion. A mutant on that line survives, so the gap shows up. Gremlins' README says it directly: "It is too
easy to have tests that exercise a piece of code but don't test anything at all" ([README][gremlins-readme]).

Is a killed mutant a good stand-in for a real bug? Just et al. found that mutant detection correlates with real-fault
detection, separately from code coverage. They studied 357 real faults in 5 open-source projects
([FSE 2014][just-2014]). Google's follow-up found that developers who got mutants in review wrote more tests, and that
for past high-priority bugs, a surviving mutant would often have pointed at the fault
([Petrović et al., ICSE 2021][google-icse21]).

### Known limits

- **Equivalent mutants.** Some mutants behave exactly like the original code, so no test can kill them. Google calls
  them "a plague in mutation testing" that "cannot generally be detected automatically" ([2022, §3.2.2][google-tse-html]).
  Stryker says the same and suggests fixing them by hand or living with less than 100% ([equivalent mutants][stryker-equiv]).
  Compiler-based checks help but only partly: Trivial Compiler Equivalence found about 30% of equivalent mutants
  ([Papadakis et al., ICSE 2015][tce]). So **a 100% target is wrong**. Leave room, and suppress known ones in the code
  (`// Stryker disable next-line <Mutator>: reason`, [disable mutants][stryker-disable]; `muter:disable`,
  [Muter README][muter-readme]).
- **Unproductive mutants.** Many surviving mutants are real but not worth a test, such as mutants in logging,
  `reserve()` calls or deadline code. Google's "arid node" filter (more than 100 rules) removes them before the mutants
  are generated. With that filter plus one mutant per line, a median change list went from 820 mutants to 7, and
  developers rated 89% of the surfaced mutants useful, up from 15% ([2022, §1, §3, §5.2][google-tse-html]).
- **Cost.** Roughly (mutants) × (time of the tests that cover each mutant). Google: computing a whole-codebase score
  "remains infeasibly expensive" ([2022, §2][google-tse-html]). Gremlins says it suits *smallish* modules and that big
  ones "can take hours" ([README][gremlins-readme]). The usual levers:
  - per-test coverage, so each mutant runs only its covering tests ([Stryker `coverageAnalysis: perTest`][stryker-config]);
  - incremental reuse of earlier results ([Stryker incremental][stryker-incremental]);
  - mutating only the diff ([Gremlins `--diff`][gremlins-unleash]).
- **Determinism is a prerequisite.** A flaky test that fails by chance "kills" a mutant, and one that passes by chance
  lets a mutant survive. Stryker's `perTest` mode requires tests that can "run independently of each other and in
  random order" ([config][stryker-config]). Its parallel workers share one sandbox, so tests that write files or bind
  ports can collide ([parallel workers][stryker-parallel]). This repo's `no-real-time` guard and `test-repeat` evidence
  are a good fit for this.

## Per-stack comparison

### TypeScript / Jest / Nx: `api`, `web`, `libs/*`

How this repo runs Jest: each project has its own `jest.config.ts` on `ts-jest`, using `../../jest.preset.js` (Nx's
preset). `api`, `utils` and `data-models` use `testEnvironment: 'node'`. `web` uses a custom
`jest.environment.cjs` that extends `jest-environment-jsdom`. The root pins `jest ^29.4.1` and Node 24 in CI. Rough
sizes: about 65 spec files in `apps/api/src`, 19 in `apps/web/src`, 17 in `libs`. On the latest green `main` run, each
`lint-and-test` leg took 1–3 minutes, including install and lint.

| Tool | Maintained? | Fit here | Incremental / diff | CI cost levers |
|---|---|---|---|---|
| **StrykerJS** `@stryker-mutator/core` + `jest-runner` | Yes. v10.1.1 released 2026-10-23, pushes daily ([repo][stryker-repo]) | Jest ≥24 is needed for coverage analysis ([version guard][stryker-jest-guard]); Node ≥22 ([core package.json][stryker-core-pkg]). Has a TypeScript checker that marks type-invalid mutants `CompileError` ([typescript-checker][stryker-tschecker]). | `--incremental` reuses results from `reports/stryker-incremental.json`. Jest gets "Full" test-change detection. `--mutate file.ts:L1-L2` limits a run to line ranges ([incremental][stryker-incremental], [`mutate`][stryker-config]). **No built-in `--since <ref>`**: build the line ranges from `git diff` yourself. | `perTest` coverage (default), `--concurrency`, `ignoreStatic`, `thresholds.break` for an exit code ([config][stryker-config]) |

Things to know when you set it up:

- **There is no Nx executor and no Nx guidance.** Stryker's Nx-workspace issue closed as stale without a fix
  ([#3984][stryker-nx-issue]). Give each project its own `stryker.config.json` with
  `jest.configFile: "<project>/jest.config.ts"`, and add an Nx `run-commands` target (for example
  `nx run data-models:mutate`). Don't point Stryker at one root multi-project Jest config. Stryker lists multi-project
  Jest setups as a known crash ([troubleshooting, linked from #3984][stryker-nx-issue]).
- **`web`'s custom Jest environment needs a small change.** To report coverage, Stryker replaces the test environment.
  A custom environment has to be wrapped with `mixinJestEnvironment` from `@stryker-mutator/jest-runner`
  ([jest-runner: coverage reporting][stryker-jest-runner]). Do that in a Stryker-only Jest config so that normal
  `nx test web` stays as it is.
- **Type checks.** Stryker adds `// @ts-nocheck` to the files it mutates by default (`disableTypeChecks: true`). Add
  the `typescript` checker so type-invalid mutants are dropped instead of run ([config][stryker-config],
  [typescript-checker][stryker-tschecker]). `web`'s generated OpenAPI types must exist first
  (`npx nx generate-types api-specs`).
- **Leave out of scope:** `*.emulator.spec.ts` (needs Cosmos), acceptance tests, Playwright e2e, generated code, and
  `apps/api/src/main.ts` route wiring (most of it is static mutants). `ignoreStatic: true` drops mutants that only run
  when a module loads ([config][stryker-config]).
- **Report hosting.** The Stryker Dashboard is free for open-source repositories (this one is public). It stores
  reports per branch and per module, using `STRYKER_DASHBOARD_API_KEY` ([dashboard docs][stryker-dashboard]).

No other maintained Jest mutation tool was considered. Stryker is the reference implementation that the report schema
and the other tools build on.

### Go: `apps/data-pusher`, `apps/device-controller`

About 40 non-test Go files and 44 test files across both modules (Go 1.24 and 1.25). CI runs `make test`, which is
`go test -race`, and device-controller adds `-tags testserver`.

| Tool | Maintained? | Fit here | Incremental / diff | Notes |
|---|---|---|---|---|
| **Gremlins** ([go-gremlins/gremlins][gremlins-repo]) | Yes. v0.6.0 released 2025-12-06. Last commit 2026-11-30. 0.x: flags may change between minors, and only the current minor gets patches ([README][gremlins-readme]) | `--tags "testserver"` for device-controller. By default it runs only the mutated package's tests (`--integration` runs all). `--workers` / `--test-cpu` / timeout coefficient for CI tuning ([unleash][gremlins-unleash], [workers][gremlins-workers]) | **`--diff origin/$GITHUB_BASE_REF`** (needs `fetch-depth: 0`) is in v0.6.0. `--coverage-profile` (reuse CI's coverage run) is on `main` only, not yet released. | `--threshold-efficacy N` exits 10 and `--threshold-mcover N` exits 11. `-o out.json` for machine-readable output. It has no flag to pass `-race`, which a mutation run doesn't need anyway. |
| **ooze** ([gtramontina/ooze][ooze-repo]) | Active commits (2026-08). Tags only (v0.3.1), no GitHub releases | It runs as a Go test (`go test -tags=mutation`), and its default command is the whole suite, `go test -count=1 ./...` ([README][ooze-readme]) | **No diff mode** | `WithMinimumThreshold` defaults to 1.0 (100%), which is too strict for real code |
| **go-mutesting (avito-tech fork)** ([repo][avito-repo]) | Yes. v2.3.1 released 2025-12-26. Updated for Go 1.27 in 2026-10 | It runs each mutated package's tests; custom `--exec` scripts are supported ([README][avito-readme]) | **No diff mode** documented | Its false-positive blacklist is keyed by MD5 checksums that change on any source edit, and its own README calls this "badly implemented" ([README][avito-readme]) |
| zimmski/go-mutesting | **Unmaintained.** Last commit and release v1.2 on 2021-06-10 ([repo][zimmski-repo]) | — | — | Use the avito-tech fork or Gremlins instead |

**Pick Gremlins.** It is the only one of these with a diff mode, which is what makes a per-PR CI run cheap enough.

### Swift: `apps/ios`

The app logic lives in the `MeatGeekKit` Swift package, which declares `platforms: [.iOS(.v18)]`. Its manifest says
`swift build` on macOS "is not expected to work". Tests run through `xcodebuild` on an iPhone 17 simulator and mix
XCTest with Swift Testing.

| Tool | Maintained? | Fit here | Incremental / diff | Notes |
|---|---|---|---|---|
| **Muter** ([muter-mutation-testing/muter][muter-repo]) | Active again. **Release 17 on 2026-11-25** after release 16 (2023-09-16). Commits through 2026-11-30 | Release 17 adds: Swift Testing failures are detected, Xcode test plans, iOS-only Swift packages via `xcodebuild`, and correct mutant insertion in iOS Simulator test hosts. Earlier releases produced "0%, or false survivors" ([release 17][muter-17]) | `--files-to-mutate` accepts a list built from `git diff --name-only`. That limits by **file, not line** ([README][muter-readme]) | Parallel workers work **only when `executable` is `swift`**. `xcodebuild` runs one mutant at a time ([README][muter-readme]). Open issue: a `-derivedDataPath` test command makes the build step run the full suite first ([#378][muter-378]). It can write the Stryker report schema, so the Stryker dashboard and HTML report can show its results. |

No other maintained Swift mutation tool turned up. **Verdict:** try it by hand on one `MeatGeekKit` file. Keep it
out of CI until release 17 has a track record and the per-mutant simulator cost is measured. Each mutant is a
simulator test run, and macOS runners are the most expensive CI time this repo uses.

### Python: `apps/hat`

Three test modules (`test_board.py`, `test_cpl.py`, `test_netlist.py`) run with `python3 -m unittest`. Some of the
code needs KiCad's bundled Python ([apps/hat README](../../../apps/hat/README.md)).

| Tool | Maintained? | Fit here | Incremental / diff |
|---|---|---|---|
| **Cosmic Ray** ([sixty-north/cosmic-ray][cr-repo]) | Yes. v8.9.0 released 2026-11-10 | Any `test-command`, for example `python -m unittest ...` ([concepts][cr-concepts]) | `cr-filter-git` skips mutants outside lines edited relative to a branch ([filters][cr-filters]) |
| **mutmut** ([boxed/mutmut][mutmut-repo]) | Yes. 3.8.0 released 2026-09-12. Commits daily | Runs **pytest** (pytest can collect `unittest` tests). It forks per mutant, which can break with code that is not fork-safe ([README][mutmut-readme]) | It remembers finished work between runs; no diff option is documented ([README][mutmut-readme]) |

Low priority. The hat scripts are build tooling, not runtime code.

## Mutation testing on agent pull requests

### Can it catch weak tests written by agents?

Yes. It is the most direct tool there is for that. An assertion-light test, such as a snapshot of nothing, an
`expect(fn).not.toThrow()`, a test that checks a mock was called but not with what, or one that only checks a status
code, runs every line it touches and still lets most mutants on those lines survive. Line coverage reports those
lines as tested. Mutation testing reports them as untested. Research on LLM-generated tests reaches the same
conclusion:

- MuTAP fed surviving mutants back into the prompt. The resulting LLM tests found up to 28% more faulty code than the
  baselines. The paper also concludes that LLM-generated tests often miss corner cases and need post-processing
  ([Dakhel et al. 2023][mutap]).
- Meta's ACH system builds tests around targeted mutants. Engineers accepted 73% of the generated tests. An LLM judge
  of equivalent mutants reached 0.95 precision and 0.96 recall after simple pre-processing
  ([Foster et al., FSE 2025 industry track][meta-ach]).

Survivors make good agent input. A surviving mutant is a concrete, checkable request: "this `<=` can become `<` and no
test fails, so add a test that fails." That is a better instruction for an agent than "improve coverage".

### Diff-only, not whole-repo

Google mutates only the lines a change touches, at most one mutant per line, and reports at most
7 × (files in the change) ([2022, §2.1–2.3][google-tse-html]). The same shape here:

- **TypeScript:** take `git diff -U0 origin/main...HEAD` and turn each changed hunk in a non-spec `.ts`/`.tsx` file
  into a `--mutate path:start-end` entry. Run `stryker run` per affected project. That project's tests still run in
  full during the dry run, so the cost is (one test run) + (diff mutants × covering tests).
- **Go:** `gremlins unleash --diff origin/$GITHUB_BASE_REF` in each module.
- **Swift:** `muter --files-to-mutate <changed files>`, locally only for now.

Incremental mode works alongside this. A nightly `main` run on `--incremental`, with the incremental file kept as an
artifact or cache, keeps a full-project report current while PR runs stay on the diff ([incremental][stryker-incremental]).

### Score threshold or review signal?

**Start as a review signal. Add a gate later, and only on the diff, with a low bar.**

- A whole-project `break` threshold punishes old code and invites gaming. The cheapest way past it is to delete or
  exclude code from `mutate`.
- Equivalent and unproductive mutants make a 100% diff gate fail on correct code. Google got usefulness from 15% to
  89% mainly by filtering what it showed, not by enforcing a score ([2022][google-tse-html]).
- With few mutants per diff (often fewer than 10), one equivalent mutant moves the score by 10 points or more. A
  percentage gate on a small denominator is noisy.

What to do instead:

1. **Phase 1 (signal):** a non-required `mutation-diff` job. It posts the surviving mutants, each as file:line plus
   the mutated code, as one PR comment or as inline review comments. The existing `agent-review.yml` reviewer reads
   them as findings to fix before it marks the PR ready. Uncovered mutants (`NoCoverage`) on changed lines are the
   strongest finding: no test runs that code at all.
2. **Phase 2 (soft gate):** fail only when changed lines have **any `NoCoverage` mutant** or **more than N
   survivors**, and allow an in-code suppression with a stated reason (`// Stryker disable next-line X: reason`). Each
   suppression shows up in the diff for the owner to review.
3. **Phase 3 (score floor):** a per-project `thresholds.break` set a few points below the current nightly score, as a
   ratchet against regressions, never as a target.

Two things specific to agents:

- **Agents will game a gate.** An agent told to pass a mutation gate may add suppressions or narrow the `mutate` glob.
  Keep Stryker config files and suppression comments under the same owner-held review as workflows (`agent-review.yml`
  already holds workflow changes for the owner).
- **Feed survivors back as the brief.** For an agent fix loop, the JSON reporter (`--reporters json`) gives a
  structured list of survivors with locations ([config: reporters][stryker-config]). Gremlins does the same with
  `-o out.json` ([unleash][gremlins-unleash]).

## Proposed first step for this repo

Scope: one library, one config file, one Nx target, one non-required CI job. It can be done in a single PR.

1. `corepack npm install -D @stryker-mutator/core @stryker-mutator/jest-runner @stryker-mutator/typescript-checker`
   (pinned npm, so the lockfile stays valid).
2. `libs/data-models/stryker.config.json`:
   ```json
   {
     "testRunner": "jest",
     "jest": { "configFile": "libs/data-models/jest.config.ts" },
     "mutate": ["libs/data-models/src/**/*.ts", "!libs/data-models/src/**/*.spec.ts"],
     "checkers": ["typescript"],
     "tsconfigFile": "libs/data-models/tsconfig.lib.json",
     "coverageAnalysis": "perTest",
     "ignoreStatic": true,
     "incremental": true,
     "incrementalFile": "reports/stryker/data-models.incremental.json",
     "reporters": ["clear-text", "html", "json"],
     "thresholds": { "high": 80, "low": 60, "break": null }
   }
   ```
   Check the tsconfig file name against the project before committing this.
3. Add an Nx `mutate` target (`run-commands`: `npx stryker run libs/data-models/stryker.config.json`). Run it once
   locally to get a baseline score and runtime. `data-models` is about 1.7k lines together with `utils` and is pure
   domain logic, so it is the cheapest useful place to start.
4. Add a non-required `mutation-diff` job to `ci.yml`, limited to the changed lines (`--mutate path:start-end` from
   `git diff -U0`). It posts survivors as a PR comment. `break: null`, so it never fails.
5. Once that's working, repeat for `utils`, then `api`. After that add Gremlins `--diff` in the Go legs. Then
   consider `web`, which needs the `mixinJestEnvironment` wrapper.

Before step 4, run `node tools/test-repeat/test-repeat.mjs run data-models --runs 20` and confirm the suite is stable at Stryker's concurrency. A flaky suite gives a misleading mutation report.

## Sources

Tools (state read 2026-11-30):

- StrykerJS repository: <https://github.com/stryker-mutator/stryker-js> (latest release v10.1.1, 2026-10-23)
- StrykerJS docs (source of stryker-mutator.io/docs/stryker-js):
  [configuration][stryker-config], [incremental][stryker-incremental], [jest-runner][stryker-jest-runner],
  [typescript-checker][stryker-tschecker], [disable mutants][stryker-disable], [parallel workers][stryker-parallel]
- Jest version guard in the jest-runner: [jest-test-adapter-factory.ts][stryker-jest-guard]; Node engine:
  [core package.json][stryker-core-pkg]
- Stryker Nx-workspace issue: [#3984][stryker-nx-issue]
- mutation-testing-elements: [mutant states and metrics][stryker-metrics], [equivalent mutants][stryker-equiv]
- Stryker Dashboard: [dashboard docs][stryker-dashboard]
- Gremlins: [repo][gremlins-repo], [README][gremlins-readme], [unleash flags][gremlins-unleash], [workers][gremlins-workers]
- ooze: [repo][ooze-repo], [README][ooze-readme]
- go-mutesting (avito-tech): [repo][avito-repo], [README][avito-readme]; original: [zimmski/go-mutesting][zimmski-repo]
- Muter: [repo][muter-repo], [README][muter-readme], [release 17 notes][muter-17], [issue #378][muter-378]
- Cosmic Ray: [repo][cr-repo], [concepts][cr-concepts], [filters][cr-filters]
- mutmut: [repo][mutmut-repo], [README][mutmut-readme]

Literature:

- DeMillo, Lipton, Sayward. *Hints on Test Data Selection: Help for the Practicing Programmer.* IEEE Computer 11(4),
  1978. [doi:10.1109/C-M.1978.218136][demillo]
- Just, Jalali, Inozemtseva, Ernst, Holmes, Fraser. *Are mutants a valid substitute for real faults in software
  testing?* FSE 2014. [doi:10.1145/2635868.2635929][just-2014]
- Papadakis, Jia, Harman, Le Traon. *Trivial Compiler Equivalence.* ICSE 2015. [paper][tce]
- Petrović, Ivanković. *State of Mutation Testing at Google.* ICSE-SEIP 2018. [doi:10.1145/3183519.3183521][google-2018]
- Petrović, Ivanković, Fraser, Just. *Practical Mutation Testing at Scale: A view from Google.* IEEE TSE 48(10), 2022.
  [doi:10.1109/TSE.2021.3107634][google-tse]; preprint [arXiv:2102.11378][google-tse-html] (section numbers above
  refer to it)
- Petrović, Ivanković, Fraser, Just. *Does mutation testing improve testing practices?* ICSE 2021. [arXiv:2103.07189][google-icse21]
- Dakhel et al. *Effective Test Generation Using Pre-trained Large Language Models and Mutation Testing.* 2023.
  [arXiv:2308.16557][mutap]
- Foster et al. *Mutation-Guided LLM-based Test Generation at Meta.* 2025 (FSE 2025 industry track submission).
  [arXiv:2501.12862][meta-ach]

Could not verify: the full text of DeMillo et al. 1978 (the bibliographic record only). It is cited for the origin of
the idea, nothing more.

[stryker-repo]: https://github.com/stryker-mutator/stryker-js
[stryker-config]: https://github.com/stryker-mutator/stryker-js/blob/master/docs/configuration.md
[stryker-incremental]: https://github.com/stryker-mutator/stryker-js/blob/master/docs/incremental.md
[stryker-jest-runner]: https://github.com/stryker-mutator/stryker-js/blob/master/docs/jest-runner.md
[stryker-tschecker]: https://github.com/stryker-mutator/stryker-js/blob/master/docs/typescript-checker.md
[stryker-disable]: https://github.com/stryker-mutator/stryker-js/blob/master/docs/disable-mutants.md
[stryker-parallel]: https://github.com/stryker-mutator/stryker-js/blob/master/docs/parallel-workers.md
[stryker-jest-guard]: https://github.com/stryker-mutator/stryker-js/blob/master/packages/jest-runner/src/jest-test-adapters/jest-test-adapter-factory.ts
[stryker-core-pkg]: https://github.com/stryker-mutator/stryker-js/blob/master/packages/core/package.json
[stryker-nx-issue]: https://github.com/stryker-mutator/stryker-js/issues/3984
[stryker-metrics]: https://github.com/stryker-mutator/mutation-testing-elements/blob/master/docs/mutant-states-and-metrics.md
[stryker-equiv]: https://github.com/stryker-mutator/mutation-testing-elements/blob/master/docs/equivalent-mutants.md
[stryker-dashboard]: https://github.com/stryker-mutator/stryker-mutator.github.io/blob/develop/docs/General/dashboard.md
[gremlins-repo]: https://github.com/go-gremlins/gremlins
[gremlins-readme]: https://github.com/go-gremlins/gremlins/blob/main/README.md
[gremlins-unleash]: https://github.com/go-gremlins/gremlins/blob/main/docs/docs/usage/commands/unleash/index.md
[gremlins-workers]: https://github.com/go-gremlins/gremlins/blob/main/docs/docs/usage/commands/unleash/workers.md
[ooze-repo]: https://github.com/gtramontina/ooze
[ooze-readme]: https://github.com/gtramontina/ooze/blob/main/readme.md
[avito-repo]: https://github.com/avito-tech/go-mutesting
[avito-readme]: https://github.com/avito-tech/go-mutesting/blob/master/README.md
[zimmski-repo]: https://github.com/zimmski/go-mutesting
[muter-repo]: https://github.com/muter-mutation-testing/muter
[muter-readme]: https://github.com/muter-mutation-testing/muter/blob/master/README.md
[muter-17]: https://github.com/muter-mutation-testing/muter/releases/tag/17
[muter-378]: https://github.com/muter-mutation-testing/muter/issues/378
[cr-repo]: https://github.com/sixty-north/cosmic-ray
[cr-concepts]: https://github.com/sixty-north/cosmic-ray/blob/master/docs/source/concepts.rst
[cr-filters]: https://github.com/sixty-north/cosmic-ray/blob/master/docs/source/how-tos/filters.rst
[mutmut-repo]: https://github.com/boxed/mutmut
[mutmut-readme]: https://github.com/boxed/mutmut/blob/main/README.rst
[demillo]: https://doi.org/10.1109/C-M.1978.218136
[just-2014]: https://doi.org/10.1145/2635868.2635929
[tce]: https://orbilu.uni.lu/handle/10993/20289
[google-2018]: https://doi.org/10.1145/3183519.3183521
[google-tse]: https://doi.org/10.1109/TSE.2021.3107634
[google-tse-html]: https://arxiv.org/abs/2102.11378
[google-icse21]: https://arxiv.org/abs/2103.07189
[mutap]: https://arxiv.org/abs/2308.16557
[meta-ach]: https://arxiv.org/abs/2501.12862
