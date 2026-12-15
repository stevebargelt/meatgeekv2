<!-- Copied from the Kit's runners/github-actions/coding-standards.md by install-agent-action. Change it there, not here. -->

# Coding standards

These apply in every one of the owner's app repositories, to the owner and to any coding agent working for them. Each rule was decided by the owner; this file states them once for all apps.

Where a repository's own docs are stricter or more specific, follow the repository.

A rule that a tool can check is enforced by that tool (a lint rule, a CI job), and says so: "Enforced by …". The rest are judgement calls the reviewer holds. A new lint rule on old code starts with a baseline of today's violations that only shrinks: new code meets it at once, and old code is fixed as it is touched.

## The repository comes first

- Read the repository's README and development docs before changing code you have not seen.
- Follow its conventions for commit style, tests, layout and naming. Do not import a pattern from another app because it is familiar.

## Tests

- Changed behaviour carries a test that would fail if the behaviour regressed.
- Test through the module's interface, not its implementation: a test should only break when behaviour changes. Mock only at system boundaries (external services, time, randomness, a file system or database with no practical local stand-in); never mock your own modules. A module that is hard to test without mocking its internals has the wrong interface.
- Every test can fail for a real bug a caller would see. If you cannot name that bug, do not write the test.
- No test depends on real time: no fixed sleep, no short real timeout racing the code under test, no assertion on the wall clock. Wait on the event the test is about, or use a fake clock.
- A test that fails once in repeated runs is broken, not unlucky. Find the cause. Raising a timeout or adding a retry is not a fix.
- A skipped or unrun suite is not a pass. Say which suites were not run and why.
- A new project or check script gets a CI job that runs it in the same pull request. Green CI that never ran the new check proves nothing.
- Every language in a repository has a formatter or linter check in CI, not only its tests.
- Every CI job sets `timeout-minutes` near its usual length, so a hang fails in minutes, not after GitHub's 6 hours. An Nx repo sets `NX_DAEMON=false` in CI.

## Design

- **Prefer deep modules**: a lot of behaviour behind a small interface. A module's interface is everything a caller must know to use it, not just its types. Before adding a module, apply the deletion test: if deleting it would make its complexity vanish, it is a pass-through and should not exist. Vocabulary: the `codebase-design` skill.
- **An optional parameter is a bug waiting for an omission.** Leaving it out must never silently change behaviour that matters (no logging, no validation, no retry). Make it required, or make its default the safe one, and test the default.
- **Accept dependencies, don't create them; return results, don't cause side effects.** Both make a module testable through its interface.
- **Global APIs have one owner.** `process.env`, `fetch`, the clock (`Date`, timers), randomness and the console are read in one module per app, and everything else takes what it needs from there. This is what makes the no-real-time rule possible.

## Pull requests

- One pull request per issue, against `main`, small enough to review in one sitting. Split a bigger request before writing code.
- Only what the issue asked for. Work noticed on the way goes in a follow-up, not in the diff.
- Changes to CI workflows, infrastructure code, auth, secrets, migrations and dependencies stay out of a pull request that does not need them, and get their own issue where they can. A merge to `main` is applied by the pipeline with nobody reading it first.
- Stage files by name. Nothing that does not belong in the repository: tool caches, watcher or editor artifacts, build output.
- A pull request that finishes only part of an issue says `Part of #<n>`, and nowhere in its body or commits puts close, fix or resolve (any form) right before `#<n>`: GitHub closes the issue on merge even in "does not close #<n>".

## One-way doors

A one-way door is a change a revert does not undo: a migration, deleted or rewritten data, or a destructive infrastructure change (a removed or replaced resource, a dropped database, shortened retention).

- A one-way door is a blocking review finding, whatever else the review says. A review (`/code-review` in a session, the reviewer on a pull request) reports it as a hard violation of this rule, naming the file and what it destroys.
- In a session, nothing is committed while a one-way-door finding stands. The agent stops before the commit, says which change is the one-way door and why, and leaves the work uncommitted. Only the owner, in that session, says go ahead.
- From an agent runner, the pull request says `**Door:** one-way` in its Merge Danger, which holds its merge for a person, or a session agent with the owner's say-so.

## Review

What a reviewer checks beyond the tests. Each was found again and again after CI was green (MeatGeek retro, 2026-11-30). An app's `CODING_STANDARDS.md` adds its own.

- A change to a stored shape says what happens to records written before it and to work in flight when it deploys, and a test pins that path.
- A value that can be cleared and set again keeps its state across the round trip (reached flags, watermarks, what was already sent), with a test.
- Every claim in a spec, a doc or the pull request body is true of the code in the diff: limits match the validator, a documented step exists.
- A test fake or stub applies the same normalisation and validation as the real interface it stands in for, and names it.

## Docs

- A change that makes a doc wrong updates that doc in the same pull request: anything under `docs/`, a README, an architecture diagram.
- Architecture diagrams show what is on `main`, not what is planned.

## Evidence

- A claim comes with the command that produced it and its result. "Tests pass" without the command and the count is unverified.
- A number read from a live environment is quoted with the command that read it.
- Say plainly what was not done.
- A check after merge tests our code and config, never a vendor's platform. That an Azure alert fires, an APNs push arrives or Azure refuses a removed role is Microsoft's or Apple's to prove: a failure would not be ours to fix. Check that the alert rule, the push payload or the role assignment is what we wrote.
- A check that needs a signed-in user's or a device's traffic on dev runs in the app's post-deploy acceptance suite, not as a script someone approves. No check breaks dev on purpose.

## Attribution

Commits and pull requests may carry AI and tool attribution (for example `Co-Authored-By` Claude trailers). Do not strip it.
