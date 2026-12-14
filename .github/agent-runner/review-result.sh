#!/usr/bin/env bash
# review-result.sh — a run must leave the pull request ready for review, or a comment saying
# why not.
#
#   bash "$REVIEW_SCRIPTS/review-result.sh"    as the step "Check the result" (REVIEW_SCRIPTS: the
#                                              folder read again after the reviews)
#
# Reads PR, REPO, BASE, RUN_URL, EXECUTION_FILE (the reviewer's transcript) and DEFAULT_BRANCH.
#
# agent-review.yml runs the base branch's copy, which review-rules.sh puts in RUNNER_TEMP, so a
# pull request cannot change the script that reviews it. After a reviewer stops, it runs a copy
# read again into a new folder, so the reviewer cannot rewrite it in RUNNER_TEMP. (The read uses
# the checkout's git, which the reviewer could also change: issue #203.)
# Installed beside the other runner scripts by the Kit's
# runners/github-actions/bin/install-agent-action; change the template there.
# Tested by the Kit's runners/github-actions/bin/test-review.

set -euo pipefail
# The folder this copy was read into: its sibling scripts and holds.py are the ones read with it.
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# A run whose reviews lack the code-review skill's sections is held for the owner, while the
# pull request is open; the job summary records it either way.
bash "$here/review-skill.sh"
draft=$(gh pr view "$PR" --repo "$REPO" --json isDraft --jq .isDraft)
if [[ "$draft" == false ]]; then echo "#$PR is ready for review" | tee -a "$GITHUB_STEP_SUMMARY"; exit 0; fi
said="(no transcript)"
if [[ -n "${EXECUTION_FILE:-}" && -f "$EXECUTION_FILE" ]]; then
  said=$(jq -r '[.[] | select(.type == "result")] | last | .result // "(no final message)"' "$EXECUTION_FILE" | head -c 3000)
fi
# GitHub computes mergeability lazily after a push; ask until it answers.
for _ in $(seq 1 12); do
  m=$(gh pr view "$PR" --repo "$REPO" --json mergeable --jq .mergeable) || m=UNKNOWN
  [[ "$m" != UNKNOWN ]] && break; sleep 10
done
next="Add the \`agent-review\` label to run it again."
# The base branch moved under the review: agent-update-branch (dispatched with this run's
# token, which may start workflow_dispatch) resolves it and asks for the review again.
# It waits for this run's lock on the pull request. A failed dispatch still leaves the comment.
if [[ "$m" == CONFLICTING ]]; then
  if gh workflow run agent-update-branch.yml --repo "$REPO" --ref "$DEFAULT_BRANCH" -f pr="$PR"; then
    next="It conflicts with \`$BASE\`, so agent-update-branch is resolving that and will ask for the review again."
    echo "#$PR conflicts: dispatched agent-update-branch" | tee -a "$GITHUB_STEP_SUMMARY"
  else
    echo "::warning title=No update dispatched::#$PR conflicts, but starting agent-update-branch failed"
    next="It conflicts with \`$BASE\` and starting agent-update-branch failed: run it (Actions → Agent update branch → **Run workflow**, pr $PR), then add the \`agent-review\` label."
  fi
fi
{
  echo "The review run ended with this pull request still a draft: $RUN_URL. $next"
  echo; echo "**The reviewer's last message:**"; echo
  while IFS= read -r line; do echo "> $line"; done <<<"$said"
} > "$RUNNER_TEMP/review.md"
gh pr comment "$PR" --repo "$REPO" --body-file "$RUNNER_TEMP/review.md"
