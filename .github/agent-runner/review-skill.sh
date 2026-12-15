#!/usr/bin/env bash
# review-skill.sh — whether the review used the code-review skill. Prints the reason, or
# nothing when the skill was used or nothing is left to hold.
#
#   bash "$REVIEW_SCRIPTS/review-skill.sh"     (review-result.sh runs it, from its own folder)
#
# FIRST_SKILL, and SECOND_SKILL when a second review ran (SECOND_SINCE), are what
# review-skill-call.sh printed for that reviewer's transcript: "used", or what it found instead.
# Half the reviews skipped the skill, every one that missed something among them (retro R16). A
# run without it is not a review: auto-merge off, needs-owner, a comment (and
# RUNNER_TEMP/skill-skipped, which review-enforce.sh reads). The job summary says which, for
# bin/agent-logs and retros, even when the pull request is no longer open: then nothing is held.
# Only a review that used the skill writes RUNNER_TEMP/skill-used, which the workflow's merge
# needs: a run where this check failed or never ran cannot merge.
#
# agent-review.yml runs the base branch's copy, which review-rules.sh puts in RUNNER_TEMP, so a
# pull request cannot change the script that reviews it. After a reviewer stops, it runs a copy
# read again from GitHub's API into a new folder, so the reviewer cannot change it either.
# Installed beside the other runner scripts by the Kit's
# runners/github-actions/bin/install-agent-action; change the template there.
# Tested by the Kit's runners/github-actions/bin/test-install-workflows.

set -euo pipefail
rm -f "$RUNNER_TEMP/skill-used"
first=${FIRST_SKILL:-no transcript read}
second=${SECOND_SKILL:-no transcript read}
reason=""
if [[ -z "${REVIEW_SINCE:-}" ]]; then
  reason="the review never started"
elif [[ "$first" != used ]]; then
  reason="the review had $first"
elif [[ -n "${SECOND_SINCE:-}" && "$second" != used ]]; then
  reason="the second review had $second"
fi
if [[ -z "$reason" ]]; then
  also=""
  [[ -z "${SECOND_SINCE:-}" ]] || also=", and so does the second review's"
  echo "Code-review skill: used (the review's transcript calls it$also)" >> "$GITHUB_STEP_SUMMARY"
  : > "$RUNNER_TEMP/skill-used"
  exit 0
fi
state=$(gh pr view "$PR" --repo "$REPO" --json state --jq .state)
if [[ "$state" != OPEN ]]; then
  echo "Code-review skill: skipped ($reason; the pull request is $state, so nothing held)" >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi
echo "Code-review skill: skipped ($reason)" >> "$GITHUB_STEP_SUMMARY"
echo "$reason" > "$RUNNER_TEMP/skill-skipped"
[[ "${1:-}" != quiet ]] || exit 0
gh pr merge "$PR" --repo "$REPO" --disable-auto >/dev/null 2>&1 || true
gh pr edit "$PR" --repo "$REPO" --add-label needs-owner >/dev/null
gh pr comment "$PR" --repo "$REPO" --body "The review skipped the code-review skill ($reason). Add \`agent-review\` to run it again." >/dev/null
echo "the review skipped the code-review skill ($reason)"
