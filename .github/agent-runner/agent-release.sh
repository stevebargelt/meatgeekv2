#!/usr/bin/env bash
# agent-release.sh — agent.yml's release: issue CLOSED was closed as completed, so start the agent
# on each open ready-for-agent issue it was blocking (dependencies.sh blocking). Each started run
# re-checks its other blockers in the gate; one whose start fails is started by the next try.
#
#   .github/agent-runner/agent-release.sh
#
# Environment: REPO, CLOSED, DEFAULT_BRANCH, RUN_URL, ATTEMPT.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change it there.

set -euo pipefail

attempt="${ATTEMPT:-1}" max="${MAX_ATTEMPTS:-3}"
[[ "$attempt" =~ ^[0-9]+$ ]] || attempt=1
(( attempt > 1 )) && sleep "${RETRY_DELAY:-120}"
now=$(date -u '+%Y-%m-%d %H:%M UTC')

try_again_or_fail() {
  local what="$1" last="on the last of $max tries"
  if (( attempt < max )); then
    if gh workflow run agent.yml --repo "$REPO" --ref "$DEFAULT_BRANCH" -f release="$CLOSED" -f attempt="$((attempt + 1))"; then
      echo "#$CLOSED closed, but $what. Try $((attempt + 1)) of $max started."
      exit 0
    fi
    last="on try $attempt of $max, and try $((attempt + 1)) could not be started"
  fi
  gh issue comment "$CLOSED" --repo "$REPO" --body "Closing this should have started the agent on the issues it blocks, but $what at $now, $last (its log, $RUN_URL, says why). When GitHub answers again, run \`gh workflow run agent.yml -f release=$CLOSED\` to start them." >/dev/null
  echo "::error::#$CLOSED closed, but $what $last"
  exit 1
}

comma_list() { sed 's/^ //; s/ /, /g' <<<"$1"; }
deps() { "$(dirname "$0")/dependencies.sh" "$@"; }
blocked=$(deps blocking "$CLOSED") || try_again_or_fail "the issues it blocks could not be read: none were started"
closed_at=$(deps read "#$CLOSED" api "repos/$REPO/issues/$CLOSED" --jq '.closed_at // ""') \
  || try_again_or_fail "it could not be read: none were started"
said=$(deps read "#$CLOSED's comments" api "repos/$REPO/issues/$CLOSED/comments" --paginate --jq '.[].body') \
  || try_again_or_fail "its comments (which say which issues were already started) could not be read: none were started"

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
[[ -z "$failed" ]] || try_again_or_fail "the agent could not be started on $(comma_list "$failed")"
