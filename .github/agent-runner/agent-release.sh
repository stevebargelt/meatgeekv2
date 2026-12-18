#!/usr/bin/env bash
# agent-release.sh — agent.yml's release: issue CLOSED was closed as completed, so start the agent
# on each open ready-for-agent issue it was blocking (dependencies.sh blocking). Each started run
# re-checks its other blockers in the gate.
#
#   .github/agent-runner/agent-release.sh
#
# Environment: REPO, CLOSED, DEFAULT_BRANCH, RUN_URL.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change it there.

set -euo pipefail

now=$(date -u '+%Y-%m-%d %H:%M UTC')

fail() {
  gh issue comment "$CLOSED" --repo "$REPO" --body "Closing this should have started the agent on the issues it blocks, but $1 at $now (its log, $RUN_URL, says why). When GitHub answers again, run \`gh workflow run agent.yml -f release=$CLOSED\` to start them." >/dev/null
  echo "::error::#$CLOSED closed, but $1"
  exit 1
}

comma_list() { sed 's/^ //; s/ /, /g' <<<"$1"; }
deps() { "$(dirname "$0")/dependencies.sh" "$@"; }
blocked=$(deps blocking "$CLOSED") || fail "the issues it blocks could not be read: none were started"
closed_at=$(deps read "#$CLOSED" api "repos/$REPO/issues/$CLOSED" --jq '.closed_at // ""') \
  || fail "it could not be read: none were started"
said=$(deps read "#$CLOSED's comments" api "repos/$REPO/issues/$CLOSED/comments" --paginate --jq '.[].body') \
  || fail "its comments (which say which issues were already started) could not be read: none were started"

started="" failed=""
for n in $blocked; do
  if [[ "$said" == *"<!-- agent-release: started #$n, closed at $closed_at -->"* ]]; then
    echo "#$CLOSED closed: #$n was already started"
    continue
  fi
  echo "#$CLOSED closed: starting the agent on #$n (it re-checks its other blockers)"
  if gh workflow run agent.yml --repo "$REPO" --ref "$DEFAULT_BRANCH" -f issue="$n"; then
    started+=" #$n"
  else
    failed+=" #$n"
  fi
done

if [[ -n "$started" ]]; then
  markers=""
  for n in $started; do markers+=$'\n'"<!-- agent-release: started $n, closed at $closed_at -->"; done
  gh issue comment "$CLOSED" --repo "$REPO" --body "Closing this started the agent on $(comma_list "$started")."$'\n'"$markers" >/dev/null \
    || echo "::warning::could not comment on #$CLOSED which issues were started:$started"
fi
[[ -z "$failed" ]] || fail "the agent could not be started on $(comma_list "$failed")"
