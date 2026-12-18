# Coding standards

The judgement calls a reviewer checks on every pull request. Each comes from a bug class the review agent kept
finding after CI was green. Mechanical rules live in lint, tests and CI, not here.

A rule earns a place with at least two review findings or one incident that shipped. The file holds about ten; adding
one means merging or retiring another. Code comments cite a rule by its heading, so a renamed heading means fixing
its citations (`git grep`).

## Enforced by lint

These are errors in every TypeScript project (`api`, `web`, `web-e2e`, `api-interfaces`, `api-specs`, `live-proofs`), from
`.eslintrc.type-aware.json`. A reviewer does not check them by hand; `nx lint` does.

- A `switch` over a union names every member; a `default` does not stand in for one, so a new member fails lint
  until each switch decides. Enforced by `@typescript-eslint/switch-exhaustiveness-check`.
- Every promise is awaited, `.catch`ed where it is made, or marked `void`, and no async function goes where a `void`
  callback is expected. Enforced by `@typescript-eslint/no-floating-promises` and `@typescript-eslint/no-misused-promises`.
- Only an `Error` (or a subclass) is thrown, never a string or plain object. Enforced by
  `@typescript-eslint/only-throw-error`.
- No `any`, no `!`, and no `as` except `as const`: each switches the type checker off. Enforced by
  `@typescript-eslint/no-explicit-any`, `@typescript-eslint/no-non-null-assertion` and
  `@typescript-eslint/consistent-type-assertions`.
- Global APIs have one owner: `process.env`, `fetch`, the clock (`Date`, timers), randomness and the console are read
  in one module per app, and everything else takes what it needs from there. So `crypto` and `node:crypto` are
  imported only by the modules that own hashes and random ids. Enforced by
  `@typescript-eslint/no-restricted-imports`, and `require()` or `import()` of them by `no-restricted-syntax`; the owners are listed, file by file, in an override at the end of
  `apps/api/.eslintrc.json` and `apps/web-e2e/.eslintrc.json`. A new owner is added there, in the same pull request.

Also enforced by `nx lint` in `api`, `web`, `api-interfaces`, `api-specs` and `live-proofs`: nothing is exported
that no other file imports. [knip](https://knip.dev) (`knip.json`) reports each such export, and the fix is to drop
`export` or the code. In `api-interfaces`, `api-specs` and `live-proofs` that includes what `src/index.ts` exports: a library type no app imports
is reported too. An export that only a spec reads through `require()` (jest module isolation), which knip does not follow, keeps
`export` and says so with a `@public` tag in its doc comment. Run it alone with `npx knip`.

The violations that existed when these were turned on are recorded per file and rule in
`tools/lint-baseline/baseline.json`, and the baseline only shrinks. Enforced by `tools/lint-baseline/check.mjs`, which
each project's `nx lint` runs: a file that holds more of a rule than recorded fails (an `eslint-disable` comment
does not hide one), and so does a record above
today's count until `node tools/lint-baseline/check.mjs --prune` lowers it. A file a change touches leaves with fewer
violations than it came with, and the baseline is never raised by hand. See
[tools/lint-baseline](tools/lint-baseline/README.md).

## Stored shapes and cooks in flight

A change to what a stored document holds (a cook, a device, a user) says what happens to documents written before
it and to cooks running when it deploys, and a test pins that path. Dev data is disposable, so "old documents are
ignored" is a fine answer; an unstated one is the bug.

## Clear, then set again

Every value a user can clear and set again (a target, a range, a Milestone) keeps its state across that round trip:
reached flags, watermarks, what has already been notified. A test clears it, sets it again, and checks a second
reach behaves as the domain says.

## Claims match the code

Every claim in the OpenAPI spec, the docs and the pull request body is true of the code in the diff: limits match
the validator, "trimmed" means the code trims, a documented job or step exists. Read each claim against the code,
not against the issue.

## Fakes mirror the API

A test fake or stub (the acceptance runner's fake server, web-e2e fakes, iOS `StubCooks`) applies the same
normalisation and validation as the API route it stands in for, and says which route in a comment, so a client test
cannot pass against behaviour the API does not have.

## Temperatures carry their unit

A temperature shown to a person uses the Device's unit; a stored or wire temperature is the unit its schema names.
No code assumes °F.

## Partial failure, order and retry

A change with more than one side effect (a write and a push, a delete and a create, a cook and its channel) says what
state is left when it fails after any step, in what order the steps run, and what a retry does. A throw is not proof
that nothing happened. A test fails it after each step and retries.

## Every check can fail

A test, gate, alert or health check is shown failing at least once: break the thing it guards and watch it go red.
"Could not look", "skipped" and "found nothing" are failures, never a pass. An exit code means one thing.

A changed live proof is shown running, not just compiling. A pull request that changes
`apps/ios/MeatGeekLiveUITests/`, `apps/ios/scripts/run-live-proof.sh`, a helper it runs (`apps/ios/scripts/api-warm.mjs`, `apps/ios/scripts/sign-in-metrics.mjs`;
#936) or `libs/live-proofs/` needs a passing iOS Live Proof run on its
branch's head. `ios.yml`'s `live-proof` job starts it on every push to such a pull request from a branch of this
repository (#907), waits for it and links it in its summary; the required `ios` check fails until it passes, so
review reads that check rather than a link. A fork's pull request fails `ios`: the owner pushes its branch here, or runs
`gh workflow run ios-live-proof.yml --ref main -f ref=<branch>`. A run on an older commit than the last that changed
those paths does not count. A change to `.github/staged-workflows/ios-live-proof.yml` is not proven by
a branch run, which runs main's copy. Its proof is the run that the install's push starts, under Checks after merge.
Pull request CI only builds that proof, so #889's change first ran, and failed (#899), at the next day's scheduled run.

## Changed lines kill their mutants

A surviving or uncovered mutant on a changed line fails the pull request's `mutation pull request` check (#975), which
names each by file, line and mutator; the builder fixes it before the review starts. Fix it with a test that fails on
that mutant, or, only for an equivalent mutant (one that behaves exactly like the original for every input), with
`// Stryker disable next-line <Mutator>: <why it is equivalent>`, which ignores every mutant that mutator makes on the
line, so each must be equivalent; never `all`, never file-wide. A suppression with no reason, or naming no mutator, or file-wide (no `Stryker restore` below it), fails the check too. A Go
mutant is suppressed by a row in its package's table in the mutation testing doc. A static survivor (#965) is listed
and does not fail it; it is checked by hand: make the change, run the spec; a test that fails settles it, otherwise
add one. The comment lists every suppression with its reason. See
[mutation testing](docs/development/mutation-testing.md).

## State survives the app's lifecycle

State that must outlive a relaunch, a sign-out or the app going to the background (a push token, a registered channel,
a running activity) is stored, not held in memory. Sign-out ends everything the session started, and a stopped
component stays stopped. A test relaunches, signs out and backgrounds.

## Shared data: concurrent writes, every page

A read-modify-write assumes another writer: it writes against what it read (ETag, If-Match) or merges, never replaces
the whole document blind. A value that must be unique is enforced where it is stored, not assumed. A security-bearing
write is read back and compared. Anything that lists (Cosmos queries, GitHub API, Graph, `az` lists) follows the
continuation until it ends, or says why the first page is enough; an empty page is not the end while more is reported.

## A Terraform change names what it replaces

Every changed argument the provider documents as "Changing this forces a new resource" (an alert's `scopes`, a
resource's `name` or `location`) is a delete and a create: the Merge Danger lists each such resource and calls the
door one-way, and so does any removed resource. No pull request sees a plan against dev state (ADR 0015), so the
provider docs for each changed argument are the evidence. The pull request also writes each change's token
(`delete:<address>`, `forget:<address>`) in `apps/infrastructure/destroy-authorization.txt`, replacing the tokens there,
so the apply of its merge, and only that one, carries it out (ADR 0018, #226). Missed, the post-merge destroy guard
blocks every dev apply until the owner authorizes the change by hand (#720).
