#!/usr/bin/env bash
# review-fixes.sh — whether the review's own fixes need a second review: more than
# REVIEW_FIX_LINES lines of code outside tests and docs. Then auto-merge goes off (if an earlier
# run left it on; the workflow's merge step turns it on only when the second review writes its
# "clean" file and nothing holds), the checkout
# moves to the new head with the base branch's instruction files, and the outputs start it.
#
#   bash "$REVIEW_SCRIPTS/review-fixes.sh"     as the step with id `fixes` (REVIEW_SCRIPTS: the
#                                              folder read again after the reviewer)
#
# Outputs (GITHUB_OUTPUT): fixed, second=true, start and since, only when a second review is due.
# Sets SECOND_START and SECOND_SINCE in GITHUB_ENV to the same start and since: the environment
# check after the second reviewer passes them only when they still match these outputs.
#
# agent-review.yml runs the base branch's copy, which review-rules.sh puts in RUNNER_TEMP, so a
# pull request cannot change the script that reviews it. After a reviewer stops, it runs a copy
# read again from GitHub's API into a new folder, so the reviewer cannot change it either.
# The new head and the fixes it counts come from GitHub's API; the tree the second reviewer
# works in is still reset through the checkout's git, which the first reviewer could change.
# Installed beside the other runner scripts by the Kit's
# runners/github-actions/bin/install-agent-action; change the template there.
# Tested by the Kit's runners/github-actions/bin/test-review.

set -euo pipefail
# The folder this copy was read into: its sibling scripts and holds.py are the ones read with it.
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
head=$(gh api "repos/$REPO/git/ref/heads/$(jq -rn --arg b "$HEAD_REF" '$b | split("/") | map(@uri) | join("/")')" --jq .object.sha)
fixed=$(python3 "$here/holds.py" fix-lines --repo "$REPO" "$REVIEW_START" "$head")
echo "The review's own fixes: $fixed lines of code (a second review over $REVIEW_FIX_LINES)" | tee -a "$GITHUB_STEP_SUMMARY"
(( fixed > REVIEW_FIX_LINES )) || exit 0
[[ "$(gh pr view "$PR" --repo "$REPO" --json state --jq .state)" == OPEN ]] || exit 0
if [[ "$(gh pr view "$PR" --repo "$REPO" --json autoMergeRequest --jq '.autoMergeRequest != null')" == true ]]; then
  gh pr merge "$PR" --repo "$REPO" --disable-auto
fi
git fetch -q origin "$HEAD_REF"
bash "$here/review-base-docs.sh" restore
git reset -q --hard "$head"
bash "$here/review-base-docs.sh" use
# Only the second review itself may say its fixes are clean.
rm -f "$RUNNER_TEMP/second-review-clean"
start=$head
# The second review's own review is the one submitted after now.
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
printf 'SECOND_START=%s\nSECOND_SINCE=%s\n' "$start" "$since" >> "$GITHUB_ENV"
printf 'fixed=%s\nsecond=true\nstart=%s\nsince=%s\n' "$fixed" "$start" "$since" >> "$GITHUB_OUTPUT"
