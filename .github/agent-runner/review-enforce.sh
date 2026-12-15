#!/usr/bin/env bash
# review-enforce.sh — the same hold rules (review-hold.sh), on the body as the review left it.
# When one applies: turn auto-merge off if it is on, and hand a ready pull request to the owner
# with a comment that repeats the owner's steps, so the notification has them. When none applies
# to a ready pull request whose review counts, it hands its head to the merge step.
#
#   bash "$REVIEW_SCRIPTS/review-enforce.sh"   as the merge job's step "Enforce the holds" (id enforce)
#
# Reads CLAUDE_OUTCOME, SECOND_OUTCOME, FIRST_CLEAN, SECOND_CLEAN, REVIEW_START, REVIEW_SINCE, SECOND_START,
# SECOND_SINCE, FIRST_SKILL, SECOND_SKILL, REVIEW_RESULT, ENV_FIRST, ENV_SECOND, PR, REPO and what
# review-hold.sh reads. Outputs (GITHUB_OUTPUT): merge=true and head (the commit the holds were read
# on), only when nothing holds. Fails when the agent merged the pull request: only the workflow's merge step may.
#
# agent-review.yml runs the base branch's copy, which review-rules.sh reads from GitHub's API, so
# a pull request cannot change the script that reviews it.
# Installed beside the other runner scripts by the Kit's
# runners/github-actions/bin/install-agent-action; change the template there.
# Tested by the Kit's runners/github-actions/bin/test-install-workflows.

set -euo pipefail
# The folder this copy was read into: its sibling scripts and holds.py are the ones read with it.
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
state=$(gh pr view "$PR" --repo "$REPO" --json state,mergedBy --jq '.state + " " + (.mergedBy.login // "")')
by=${state#* }; state=${state%% *}
if [[ "$state" == MERGED && ( "$by" == claude || "$by" == 'claude[bot]' || "$by" == app/claude ) ]]; then
  # Only the merge step may merge: the agent got past the no-merge hook (the owner
  # merging it by hand during the run is theirs to do).
  echo "::error title=Merged by the agent::#$PR merged before the holds were enforced; only the workflow's merge step may merge"
  echo "#$PR merged before the holds were enforced: the agent merged it, which only the workflow may do" >> "$GITHUB_STEP_SUMMARY"
  exit 1
fi
[[ "$state" == OPEN ]] || exit 0
# The head the holds are read on: the merge step merges this commit or nothing.
head=$(gh pr view "$PR" --repo "$REPO" --json headRefOid --jq .headRefOid)
# A review that skipped the code-review skill holds it, and has its own comment already;
# the other holds still count, and still get theirs.
rm -f "$RUNNER_TEMP/skill-skipped" "$RUNNER_TEMP/skill-used"
skill_failed=""
bash "$here/review-skill.sh" quiet >/dev/null || skill_failed="the code-review skill check failed (exit $?)"
skipped=$(cat "$RUNNER_TEMP/skill-skipped" 2>/dev/null || true)
# review-hold.sh failing is no answer: it holds, and auto-merge goes off. (Before the review,
# its failure fails the job, so no review runs and nothing merges.)
hold=$(mktemp -d "$RUNNER_TEMP/hold.XXXXXX")
held=$(HOLD_DIR=$hold bash "$here/review-hold.sh") || held="its hold rules failed (exit $?), so nothing checked what it changes"
held="${skill_failed}${skill_failed:+${held:+; }}${held}"
# The first review's own word that it is clean: its "clean" file, from a review step that
# finished. Going from draft to ready is no such word, since a pull request can be ready
# before the review starts (a re-run by label, a branch update): findings left unfixed hold.
if [[ "${CLAUDE_OUTCOME:-}" != success ]]; then
  held="the review did not finish (${CLAUDE_OUTCOME:-not run})${held:+; $held}"
elif [[ "${FIRST_CLEAN:-}" != clean ]]; then
  held="the review did not find it clean (its review says what is left)${held:+; $held}"
fi
job=""
if [[ "${REVIEW_RESULT:-}" != success ]]; then
  job="the review job did not finish cleanly (it ended ${REVIEW_RESULT:-unknown}: failed, timed out or held), so its word cannot be trusted"
fi
if [[ "${ENV_FIRST:-}" != true ]]; then
  job+="${job:+; }the first reviewer's environment check did not pass (${ENV_FIRST:-not run})"
fi
if [[ "${SECOND_OUTCOME:-skipped}" != skipped && "${ENV_SECOND:-}" != true ]]; then
  job+="${job:+; }the second reviewer's environment check did not pass (${ENV_SECOND:-not run})"
fi
[[ -z "$job" ]] || held="$job${held:+; $held}"
reason=$held
if [[ -n "$skipped" ]]; then reason="the review skipped the code-review skill ($skipped)${held:+; $held}"; fi
view=$(gh pr view "$PR" --repo "$REPO" --json autoMergeRequest,isDraft)
auto=$(jq '.autoMergeRequest != null' <<<"$view"); draft=$(jq .isDraft <<<"$view")
echo "Auto-merge after review: ${reason:-allowed} (auto-merge on: $auto; decided by the $(cat "$hold/rule.txt" 2>/dev/null || echo 'unknown rule'))" | tee -a "$GITHUB_STEP_SUMMARY"
if [[ -z "$reason" ]]; then
  # Nothing holds. The merge needs a ready pull request and a review that counts.
  if [[ "$draft" == false && -e "$RUNNER_TEMP/skill-used" ]]; then
    echo "merge=true" >> "$GITHUB_OUTPUT"; echo "head=$head" >> "$GITHUB_OUTPUT"
  fi
  exit 0
fi
note=""
if [[ "$auto" == true ]]; then gh pr merge "$PR" --repo "$REPO" --disable-auto; note=" (Auto-merge turned back off.)"; fi
[[ "$draft" == false || -n "$job" ]] || exit 0
gh pr edit "$PR" --repo "$REPO" --add-label needs-owner
# The implementing agent wrote its Owner section before any hold, so a held pull
# request can still say it merges itself. Say what is true instead.
body=$(gh pr view "$PR" --repo "$REPO" --json body --jq '.body // ""')
fixed=$(REASON="$reason" perl -pe 's/^Nothing, merges itself when green\.?.*$/Held for a person, or a session agent with the owner\x27s say-so: $ENV{REASON}. Read it, then merge it./' <<<"$body")
if [[ "$fixed" != "$body" ]]; then
  printf '%s\n' "$fixed" > "$hold/body.md"
  gh pr edit "$PR" --repo "$REPO" --body-file "$hold/body.md"
fi
[[ -z "$skipped" || -n "$held" ]] || exit 0
{
  echo "## 🙋 Needs a person, or a session agent with the owner's say-so, before merging"; echo
  echo "Why: $reason.$note"
  if grep -qE '[[:alnum:]_]' "$hold/owner-steps.md"; then echo; cat "$hold/owner-steps.md"; fi
} > "$hold/hold.md"
gh pr comment "$PR" --repo "$REPO" --body-file "$hold/hold.md"
