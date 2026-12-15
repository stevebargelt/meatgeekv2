#!/usr/bin/env bash
# review-start.sh — before the review: clears its labels, names the issue it reviews against,
# records where it starts, and decides whether a clean review may turn on auto-merge.
#
#   bash "$RUNNER_TEMP/review-start.sh"        as the step with id `hold`
#
# Outputs (GITHUB_OUTPUT): issue (or none), automerge (the auto-merge rule's hold, or allowed),
# start and since. Sets the same start and since as REVIEW_START and REVIEW_SINCE in GITHUB_ENV.
#
# agent-review.yml runs the base branch's copy, which review-rules.sh puts in RUNNER_TEMP, so a
# pull request cannot change the script that reviews it. Installed beside the other runner
# scripts by the Kit's runners/github-actions/bin/install-agent-action; change the template there.
# Tested by the Kit's runners/github-actions/bin/test-review.

set -euo pipefail
# The folder this copy was read into: its sibling scripts and holds.py are the ones read with it.
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
gh pr edit "$PR" --repo "$REPO" --remove-label agent-review --remove-label needs-owner >/dev/null 2>&1 || true
# An earlier run's merge step may have left auto-merge on: off until this run's holds are
# enforced, so green checks cannot merge the pull request mid-review.
gh pr merge "$PR" --repo "$REPO" --disable-auto >/dev/null 2>&1 || true
# Only the first review itself may say the pull request is clean (review-enforce.sh).
rm -f "$RUNNER_TEMP/first-review-clean"
body=$(gh pr view "$PR" --repo "$REPO" --json body --jq '.body // ""')
# "Part of #<n>" too, as owner-checks.py reads it: a pull request that finishes part of an
# issue still has that issue as its spec, and its verify evidence is named for it.
issue=$(grep -oiE '\b(close[sd]?|fix(e[sd])?|resolve[sd]?|part[[:space:]]+of)[[:space:]]+#[0-9]+' <<<"$body" | head -1 | grep -oE '[0-9]+' || true)
echo "issue=${issue:-none}" >> "$GITHUB_OUTPUT"
# Where the review starts: a second review runs when the review's own commits after it
# change too much.
hold=$(mktemp -d "$RUNNER_TEMP/hold.XXXXXX")
reason=$(HOLD_DIR=$hold bash "$here/review-hold.sh")
start=$(git rev-parse HEAD)
# The reviews this run posts are the ones submitted after now.
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
printf 'REVIEW_START=%s\nREVIEW_SINCE=%s\n' "$start" "$since" >> "$GITHUB_ENV"
printf 'start=%s\nsince=%s\n' "$start" "$since" >> "$GITHUB_OUTPUT"
echo "automerge=$(head -1 "$hold/rule-hold.txt" 2>/dev/null | grep . || echo allowed)" >> "$GITHUB_OUTPUT"
echo "Auto-merge before review: ${reason:-allowed} (decided by the $(cat "$hold/rule.txt" 2>/dev/null || echo 'unknown rule'))" | tee -a "$GITHUB_STEP_SUMMARY"
