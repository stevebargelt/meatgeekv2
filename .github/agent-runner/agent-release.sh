#!/usr/bin/env bash
# agent-release.sh — agent.yml's release: issue CLOSED was closed as completed, so start the agent
# on each open ready-for-agent issue it was blocking (GitHub's blocking links, or a "Blocked by:
# #CLOSED" line in the issue's body). Each started run re-checks its other blockers in the gate.
#
#   .github/agent-runner/agent-release.sh
#
# Environment: REPO, CLOSED, DEFAULT_BRANCH.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change it there.

set -euo pipefail

blocked=$("$(dirname "$0")/dependencies.sh" blocking "$CLOSED") || {
  echo "::error::#$CLOSED closed, but the issues it blocks could not be read (above): none were started. Re-run this job."
  exit 1
}
for n in $blocked; do
  labels=$(gh api "repos/$REPO/issues/$n" --jq 'select(.state=="open") | [.labels[].name] | join(",")')
  if [[ ",$labels," == *",ready-for-agent,"* ]]; then
    echo "#$CLOSED closed: starting the agent on #$n (it re-checks its other blockers)"
    gh workflow run agent.yml --repo "$REPO" --ref "$DEFAULT_BRANCH" -f issue="$n"
  fi
done
