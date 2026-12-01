<!-- Copied from the home repo's docs/coding-standards.md by install-agent-action. Change it there, not here. -->

# Coding standards

These apply in every one of the owner's app repositories, to the owner and to any coding agent working for them. Each rule was decided by the owner; this file states them once for all apps.

Where a repository's own docs are stricter or more specific, follow the repository.

## The repository comes first

- Read the repository's README and development docs before changing code you have not seen.
- Follow its conventions for commit style, tests, layout and naming. Do not import a pattern from another app because it is familiar.

## Tests

- Changed behaviour carries a test that would fail if the behaviour regressed.
- No test depends on real time: no fixed sleep, no short real timeout racing the code under test, no assertion on the wall clock. Wait on the event the test is about, or use a fake clock.
- A test that fails once in repeated runs is broken, not unlucky. Find the cause. Raising a timeout or adding a retry is not a fix.
- A skipped or unrun suite is not a pass. Say which suites were not run and why.
- A new project or check script gets a CI job that runs it in the same pull request. Green CI that never ran the new check proves nothing.
- Every language in a repository has a formatter or linter check in CI, not only its tests.
- Every CI job sets `timeout-minutes` near its usual length, so a hang fails in minutes, not after GitHub's 6 hours. An Nx repo sets `NX_DAEMON=false` in CI.

## Pull requests

- One pull request per issue, against `main`, small enough to review in one sitting. Split a bigger request before writing code.
- Only what the issue asked for. Work noticed on the way goes in a follow-up, not in the diff.
- Changes to CI workflows, infrastructure code, auth, secrets, migrations and dependencies stay out of a pull request that does not need them, and get their own issue where they can. A merge to `main` is applied by the pipeline with nobody reading it first.
- Stage files by name. Nothing that does not belong in the repository: tool caches, watcher or editor artifacts, build output.
- A pull request that finishes only part of an issue says `Part of #<n>`, and nowhere in its body or commits puts close, fix or resolve (any form) right before `#<n>`: GitHub closes the issue on merge even in "does not close #<n>".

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

## Attribution

Commits and pull requests may carry AI and tool attribution (for example `Co-Authored-By` Claude trailers). Do not strip it.
