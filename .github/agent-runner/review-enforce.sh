#!/usr/bin/env bash
# review-enforce.sh — the same hold rules (review-hold.sh), on the pull request as the review left it.
# When one applies: turn auto-merge off if it is on, and hand a ready pull request to the owner
# with needs-owner and a one-line comment saying why. When none applies to a ready pull request
# whose review counts, it hands its head to the merge step.
#
#   bash "$REVIEW_SCRIPTS/review-enforce.sh"   as the merge job's step "Enforce the holds" (id enforce)
#
# Reads REVIEWER_OUTCOME, FIRST_CLEAN, REVIEW_RESULT, PR, REPO and what review-hold.sh reads.
# Outputs (GITHUB_OUTPUT): merge=true and head (the commit the holds were read on), only when
# nothing holds.
#
# agent-review.yml runs the base branch's copy, which review-rules.sh reads from GitHub's API, so
# a pull request cannot change the script that reviews it.
# Installed beside the other runner scripts by the Kit's
# runners/github-actions/bin/install-agent-action; change the template there.
# Tested by the Kit's runners/github-actions/bin/test-install-workflows.

set -euo pipefail
# The folder this copy was read into: its sibling scripts and holds.py are the ones read with it.
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
state=$(gh pr view "$PR" --repo "$REPO" --json state --jq .state)
[[ "$state" == OPEN ]] || exit 0
# The head the holds are read on: the merge step merges this commit or nothing.
head=$(gh pr view "$PR" --repo "$REPO" --json headRefOid --jq .headRefOid)
# review-hold.sh failing is no answer: it holds, and auto-merge goes off. (Before the review,
# its failure fails the job, so no review runs and nothing merges.)
hold=$(mktemp -d "$RUNNER_TEMP/hold.XXXXXX")
held=$(HOLD_DIR=$hold bash "$here/review-hold.sh") || held="its hold rules failed (exit $?), so nothing checked what it changes"
# The first review's own word that it is clean: its "clean" file, from a review step that
# finished. Going from draft to ready is no such word, since a pull request can be ready
# before the review starts (a re-run by label, a branch update): findings left unfixed hold.
if [[ "${REVIEWER_OUTCOME:-}" != success ]]; then
  held="the review did not finish (${REVIEWER_OUTCOME:-not run})${held:+; $held}"
elif [[ "${FIRST_CLEAN:-}" != clean ]]; then
  held="the review did not find it clean (its review says what is left)${held:+; $held}"
fi
job=""
if [[ "${REVIEW_RESULT:-}" != success ]]; then
  job="the review job did not finish cleanly (it ended ${REVIEW_RESULT:-unknown}: failed, timed out or held), so its word cannot be trusted"
fi
[[ -z "$job" ]] || held="$job${held:+; $held}"
reason=$held
view=$(gh pr view "$PR" --repo "$REPO" --json autoMergeRequest,isDraft)
auto=$(jq '.autoMergeRequest != null' <<<"$view"); draft=$(jq .isDraft <<<"$view")
echo "Auto-merge after review: ${reason:-allowed} (auto-merge on: $auto; decided by the $(cat "$hold/rule.txt" 2>/dev/null || echo 'unknown rule'))" | tee -a "$GITHUB_STEP_SUMMARY"
if [[ -z "$reason" ]]; then
  # Nothing holds. The merge needs a ready pull request and a review that counts.
  if [[ "$draft" == false ]]; then
    echo "merge=true" >> "$GITHUB_OUTPUT"; echo "head=$head" >> "$GITHUB_OUTPUT"
  fi
  exit 0
fi
note=""
if [[ "$auto" == true ]]; then gh pr merge "$PR" --repo "$REPO" --disable-auto; note=" (Auto-merge turned back off.)"; fi
[[ "$draft" == false || -n "$job" ]] || exit 0
gh pr edit "$PR" --repo "$REPO" --add-label needs-owner
gh pr comment "$PR" --repo "$REPO" --body "## 🙋 Needs a person, or a session agent with the owner's say-so, before merging"$'\n\n'"Why: $reason.$note"
