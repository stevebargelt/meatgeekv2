#!/usr/bin/env bash
# mention-not-run.sh — agent-mention.yml's failure when Claude did not answer an @claude (CAUSE from
# agent-ran.sh is not `ran`): it comments where it was asked, saying why and the way on, and fails.
# A review on a pull request whose branch predates a change to the workflow on the default branch
# runs the older copy, which the action refuses (Kit #103): it starts agent-update-branch for PR,
# and asking again once that merge is pushed works. A comment in a pull request's conversation is
# an issue_comment, which runs the default branch's copy, so no PR is named for it: merging its
# branch would not help, and asking again does.
#
#   bash "$RUNNER_TEMP/agent-runner/mention-not-run.sh"
#
# Environment: REPO, NUMBER (the issue or pull request asked on), PR (empty for an issue_comment), CAUSE, WHY,
# DEFAULT_BRANCH, RUN_URL, UPDATE_URL, RUNNER_TEMP, REQUEST_URL, TRIGGER_AT, STARTED_AT, REQUEST_API, ATTEMPT.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change it there.

set -euo pipefail

why=${WHY:-The check that Claude ran did not finish, so Claude may not have run.}
stamp='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'
cause=${CAUSE:-}
branch_pushes() {
  local head ref
  head=$(gh pr view "$NUMBER" --repo "$REPO" --json headRefName,isCrossRepository \
    --jq 'select(.isCrossRepository | not) | .headRefName' 2>/dev/null) && [[ -n "$head" ]] || return 1
  ref=$(jq -rn --arg r "refs/heads/$head" '$r | @uri')
  gh api "repos/$REPO/activity?ref=$ref&per_page=100" \
    --jq '.[] | select(.activity_type == "push" or .activity_type == "force_push") | .timestamp' 2>/dev/null
}
moved_at="" pushed_since=""
if [[ "$cause" == no-result && "${TRIGGER_AT:-}" =~ $stamp && "${STARTED_AT:-}" =~ $stamp ]] && pushes=$(branch_pushes); then
  while read -r t; do
    [[ "$t" =~ $stamp ]] || continue
    if [[ "$t" < "$STARTED_AT" ]]; then
      [[ -n "$moved_at" || "$t" < "$TRIGGER_AT" ]] || moved_at=$t
    elif [[ -z "$pushed_since" ]]; then
      pushed_since=$t
    fi
  done <<< "$pushes"
fi
if [[ -n "$moved_at" ]]; then
  cause=moved
  why="this pull request's branch was pushed to at $moved_at, after this request at $TRIGGER_AT and before this run started at $STARTED_AT, and claude-code-action runs only on the version a request saw."
elif [[ -n "$pushed_since" ]]; then
  cause=pushed-during-run
fi
attempt=${ATTEMPT:-1}
[[ "$attempt" =~ ^[1-9]$ ]] || attempt=3
if [[ "$cause" == moved && "$attempt" -lt 3 && -n "${REQUEST_API:-}" ]] &&
   gh workflow run agent-mention.yml --repo "$REPO" --ref "$DEFAULT_BRANCH" -f number="$NUMBER" \
     -f request="$REQUEST_API" -f attempt="$((attempt + 1))" -f since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"; then
  echo "Not run: $why Started again on the new head, attempt $((attempt + 1)) of 3." >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
  echo "::notice title=Claude runs this request again::$why"
  exit 0
fi
{
  echo "Claude did not answer this request (${REQUEST_URL:-not known}): $why ($RUN_URL)"; echo
  case "$cause" in
    moved)
      if [[ "$attempt" -ge 3 ]]; then
        echo "It was tried $attempt times, and each time the branch moved first, so it was not run. Ask again once the branch is quiet."
      else
        echo "Ask again: the next run sees the new head."
      fi ;;
    pushed-during-run)
      echo "This branch was pushed to at $pushed_since, after this run started, perhaps by Claude before it ended. Read what was pushed before asking again, so the work is not done twice." ;;
    behind)
      if [[ -z "${PR:-}" ]]; then
        echo "Ask again: the next run uses \`$DEFAULT_BRANCH\`'s copy."
      elif gh workflow run agent-update-branch.yml --repo "$REPO" --ref "$DEFAULT_BRANCH" -f pr="$PR"; then
        echo "An agent is merging \`$DEFAULT_BRANCH\` into this branch ($UPDATE_URL). Ask again once that merge is pushed. If the branch conflicts and the agent cannot resolve it, it says so here."
      else
        echo "Merge \`$DEFAULT_BRANCH\` into this branch (\`gh pr update-branch $PR\`, or resolve its conflicts), then ask again."
      fi ;;
    changes-workflow)
      echo "This pull request changes the workflow itself. Stage the change as the whole file under \`.github/staged-workflows/\` instead (the merge installs it), then ask again." ;;
    *)
      echo "Ask again. If it ends the same way, read the run's log." ;;
  esac
} > "$RUNNER_TEMP/not-run.md"
gh issue comment "$NUMBER" --repo "$REPO" --body-file "$RUNNER_TEMP/not-run.md"
echo "::error title=Claude did not run::$why"
exit 1
