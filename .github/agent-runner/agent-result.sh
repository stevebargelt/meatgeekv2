#!/usr/bin/env bash
# agent-result.sh — agent.yml's result check. The prompt tells the agent to open a pull request or
# park the issue; this makes sure one of the two happened, so a run never ends silently. When the
# run ended with neither, it parks the issue itself (ready-for-human, and a comment with the agent's
# last message and the tool calls it was refused). A run in which Claude did not run or did not
# finish (CAUSE is not `ran`) fails, whatever it finds; one whose copy of the workflow was behind the
# default branch's is started again from the default branch's copy (Kit #103).
#
#   bash "$RUNNER_TEMP/agent-runner/agent-result.sh"     (from the default branch, not the checkout)
#
# Environment: REPO, ISSUE, RUN_URL, EXECUTION_FILE, CAUSE, WHY (from agent-ran.sh), DEFAULT_BRANCH,
# GITHUB_RUN_ID, RUNNER_TEMP, GITHUB_STEP_SUMMARY.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change it there.

set -euo pipefail

gh issue edit "$ISSUE" --repo "$REPO" --remove-label agent-working >/dev/null || true
status=0
if [[ "${CAUSE:-}" != ran ]]; then
  status=1; why=${WHY:-The check that Claude ran did not finish, so Claude may not have run.}
  echo "::error title=Claude did not run::$why"
  if [[ "${CAUSE:-}" == behind ]] && gh workflow run agent.yml --repo "$REPO" --ref "$DEFAULT_BRANCH" -f issue="$ISSUE"; then
    gh issue comment "$ISSUE" --repo "$REPO" --body "The agent did not run: $why ($RUN_URL) Started it again from \`$DEFAULT_BRANCH\`'s copy."
    exit 1
  fi
fi
# Closed already: its pull request merged during the run (auto-merge after a fast review).
state=$(gh api "repos/$REPO/issues/$ISSUE" --jq .state)
if [[ "$state" == closed ]]; then echo "#$ISSUE: closed during the run" | tee -a "$GITHUB_STEP_SUMMARY"; exit "$status"; fi
# Not --search: the search index lags the pull request the agent just opened.
pr=$(gh pr list --repo "$REPO" --state open --limit 200 --json url,body \
  --jq "[.[] | select(.body // \"\" | test(\"(?i)\\\\b(close[sd]?|fix(e[sd])?|resolve[sd]?) #$ISSUE\\\\b\"))][0].url // empty")
if [[ -n "$pr" ]]; then echo "#$ISSUE: $pr" | tee -a "$GITHUB_STEP_SUMMARY"; exit "$status"; fi
# A pull request that does only part of the issue says "Part of #N" (AGENTS.md), so it is
# a pull request too, not a run that ended without one. It counts open, or merged since this
# run started: a partial pull request can auto-merge before this step runs, leaving the
# issue open with no open pull request (meatgeekv2 #596 / #707).
started=$(gh api "repos/$REPO/actions/runs/$GITHUB_RUN_ID" --jq .run_started_at)
pr=$(gh pr list --repo "$REPO" --state all --limit 200 --json url,body,state,mergedAt \
  --jq "[.[] | select(.state == \"OPEN\" or (.state == \"MERGED\" and .mergedAt >= \"$started\"))
         | select(.body // \"\" | test(\"(?i)\\\\bpart of #$ISSUE\\\\b\"))][0].url // empty")
if [[ -n "$pr" ]]; then echo "#$ISSUE: part of it in $pr" | tee -a "$GITHUB_STEP_SUMMARY"; exit "$status"; fi
labels=$(gh api "repos/$REPO/issues/$ISSUE" --jq '[.labels[].name] | join(",")')
if [[ ",$labels," != *",ready-for-agent,"* ]]; then echo "#$ISSUE: parked by the agent" | tee -a "$GITHUB_STEP_SUMMARY"; exit "$status"; fi
# What the agent last said, and what it was stopped from running, from its transcript.
said="(no transcript)"; denied=""
if [[ -n "${EXECUTION_FILE:-}" && -f "$EXECUTION_FILE" ]]; then
  said=$(jq -r '[.[] | select(.type == "result")] | last | .result // "(no final message)"' "$EXECUTION_FILE" | head -c 3000)
  denied=$(jq -r '[.[] | select(.type == "result")] | last | .permission_denials // [] | .[] |
    "- `\(.tool_name)`: `\((.tool_input.command // .tool_input.file_path // "") | tostring | .[0:160])`"' "$EXECUTION_FILE" | sort -u | head -20)
fi
{
  echo "The agent run ended without a pull request: $RUN_URL. Moved to ready-for-human."
  if (( status )); then echo; echo "Claude did not run or did not finish: $why"; fi
  echo; echo "**Its last message:**"; echo; echo "$said" | sed 's/^/> /'
  if [[ -n "$denied" ]]; then echo; echo "**Tool calls it was not allowed to make:**"; echo "$denied"; fi
} > "$RUNNER_TEMP/parked.md"
gh issue comment "$ISSUE" --repo "$REPO" --body-file "$RUNNER_TEMP/parked.md"
gh issue edit "$ISSUE" --repo "$REPO" --remove-label ready-for-agent --add-label ready-for-human
echo "#$ISSUE: no pull request; moved to ready-for-human" | tee -a "$GITHUB_STEP_SUMMARY"
exit "$status"
