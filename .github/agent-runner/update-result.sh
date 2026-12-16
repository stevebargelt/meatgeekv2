#!/usr/bin/env bash
# update-result.sh — agent-update-branch.yml's result check, after the agent tried to resolve a
# conflicting pull request: waits for GitHub to compute whether it merges, and when it still
# conflicts, comments so on it (resolve it by hand, or run the update again).
#
#   bash "$RUNNER_TEMP/agent-runner/update-result.sh"
#
# Environment: REPO, PR, RUN_URL, GITHUB_STEP_SUMMARY. UPDATE_RESULT_WAIT_SECONDS (default 10) is
# the wait between asks. Exits 0.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change it there.

set -euo pipefail

for _ in $(seq 1 12); do
  m=$(gh pr view "$PR" --repo "$REPO" --json mergeable --jq .mergeable)
  [[ "$m" != UNKNOWN ]] && break; sleep "${UPDATE_RESULT_WAIT_SECONDS:-10}"
done
echo "#$PR mergeable: $m" | tee -a "$GITHUB_STEP_SUMMARY"
if [[ "$m" == CONFLICTING ]]; then
  gh pr comment "$PR" --repo "$REPO" --body "This pull request still conflicts with the default branch after the agent's attempt: $RUN_URL. Resolve it by hand, or run \"Agent update branch\" with this number again."
fi
