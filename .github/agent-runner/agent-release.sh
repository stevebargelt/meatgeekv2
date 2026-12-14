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

native=$(gh api "repos/$REPO/issues/$CLOSED/dependencies/blocking" --paginate --jq '.[].number' || true)
text=$(gh issue list --repo "$REPO" --state open --label ready-for-agent --limit 200 --json number,body \
    --jq '.[] | "\(.number) \(.body // "" | @base64)"' |
  while read -r n b; do
    base64 -d <<<"$b" | grep -iE '^\W*blocked by\W*:' | grep -qE "#$CLOSED([^0-9]|$)" && echo "$n" || true
  done)
# shellcheck disable=SC2086 # word splitting is the point: one number per word
for n in $(printf '%s\n' $native $text | sort -un); do
  labels=$(gh api "repos/$REPO/issues/$n" --jq 'select(.state=="open") | [.labels[].name] | join(",")')
  if [[ ",$labels," == *",ready-for-agent,"* ]]; then
    echo "#$CLOSED closed: starting the agent on #$n (it re-checks its other blockers)"
    gh workflow run agent.yml --repo "$REPO" --ref "$DEFAULT_BRANCH" -f issue="$n"
  fi
done
