#!/usr/bin/env bash
# review-skill.sh — whether the review used the code-review skill. Prints the reason, or
# nothing when the skill was used or nothing is left to hold.
#
#   bash "$REVIEW_SCRIPTS/review-skill.sh"     (review-result.sh runs it, from its own folder)
#
# A review this run posted (claude[bot]'s, since REVIEW_SINCE) has both of the skill's sections,
# a "Standards" heading and a "Spec" heading. Half the reviews skipped the skill, every one that
# missed something among them (retro R16). When a second review ran (SECOND_SINCE), it must post
# one of its own too: the first review's sections do not cover it. A run without one is not a
# review: auto-merge off, needs-owner, a comment (and RUNNER_TEMP/skill-skipped, which
# review-enforce.sh reads). The job summary says which, for bin/agent-logs and retros, even when
# the pull request is no longer open: then nothing is held. Only a review that used the skill
# writes RUNNER_TEMP/skill-used, which the workflow's merge needs: a run where this check failed
# or never ran cannot merge.
#
# agent-review.yml runs the base branch's copy, which review-rules.sh puts in RUNNER_TEMP, so a
# pull request cannot change the script that reviews it. After a reviewer stops, it runs a copy
# read again into a new folder, so the reviewer cannot rewrite it in RUNNER_TEMP. (The read uses
# the checkout's git, which the reviewer could also change: issue #203.)
# Installed beside the other runner scripts by the Kit's
# runners/github-actions/bin/install-agent-action; change the template there.
# Tested by the Kit's runners/github-actions/bin/test-install-workflows.

set -euo pipefail
rm -f "$RUNNER_TEMP/skill-used"
if [[ -z "${REVIEW_SINCE:-}" ]]; then
  posted=0 sections=0 reason="the review never started"
elif reviews=$(gh api "repos/$REPO/pulls/$PR/reviews" --paginate) && counts=$(jq -rs --arg since "$REVIEW_SINCE" --arg second "${SECOND_SINCE:-}" '
    [.[][] | select(.submitted_at >= $since and .user.login == "claude[bot]")
      | {at: .submitted_at, lines: (.body // "" | split("\n"))}]
    | (map(select(any(.lines[]; test("^#+ *Standards\\b")) and any(.lines[]; test("^#+ *Spec\\b"))))) as $with
    | "\(length) \($with | length) \($with | map(select(.at >= $second)) | length)"' <<<"$reviews"); then
  read -r posted sections second <<<"$counts"
  reason="no Standards/Spec sections"
  if (( sections > 0 && second == 0 )); then sections=0 reason="the second review posted no Standards/Spec sections"; fi
else
  posted=0 sections=0 reason="its reviews could not be read"
fi
if (( sections > 0 )); then
  echo "Code-review skill: used ($sections of $posted reviews this run posted have Standards and Spec)" >> "$GITHUB_STEP_SUMMARY"
  : > "$RUNNER_TEMP/skill-used"
  exit 0
fi
state=$(gh pr view "$PR" --repo "$REPO" --json state --jq .state)
if [[ "$state" != OPEN ]]; then
  echo "Code-review skill: skipped ($posted reviews this run posted, $reason; the pull request is $state, so nothing held)" >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi
echo "Code-review skill: skipped ($posted reviews this run posted, $reason)" >> "$GITHUB_STEP_SUMMARY"
echo "$reason" > "$RUNNER_TEMP/skill-skipped"
gh pr merge "$PR" --repo "$REPO" --disable-auto >/dev/null 2>&1 || true
gh pr edit "$PR" --repo "$REPO" --add-label needs-owner >/dev/null
gh pr comment "$PR" --repo "$REPO" --body "The review skipped the code-review skill ($reason). Add \`agent-review\` to run it again." >/dev/null
echo "the review skipped the code-review skill ($reason)"
