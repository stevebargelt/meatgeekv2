#!/usr/bin/env bash
# agent-gate.sh — agent.yml's gate: is this issue ready for the agent? Open, labelled
# ready-for-agent, not ready-for-human, no open blocker (GitHub's blocked-by links and any
# "Blocked by: #n" line in its body), and no open pull request already closing it. When it is,
# picks the runner (pick-runner.sh), labels the issue agent-working and comments the run's link.
#
#   .github/agent-runner/agent-gate.sh
#
# Environment: REPO, ISSUE, RUN_URL, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, and pick-runner.sh's.
# Writes issue=, ready=true|false and, when ready, runner= to $GITHUB_OUTPUT. Exits 0 whether or
# not the issue is ready; 1 when ISSUE is not a number or its blockers could not be read.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change it there.

set -euo pipefail

[[ "${ISSUE:-}" =~ ^[0-9]+$ ]] || { echo "::error::issue must be a number"; exit 1; }
echo "issue=$ISSUE" >> "$GITHUB_OUTPUT"
skip() { echo "Not starting #$ISSUE: $1" | tee -a "$GITHUB_STEP_SUMMARY"; echo "ready=false" >> "$GITHUB_OUTPUT"; exit 0; }

read -r state labels < <(gh api "repos/$REPO/issues/$ISSUE" --jq '"\(.state) ,\([.labels[].name]|join(",")),"')
# Runs for one issue never overlap (concurrency group), so an agent-working label
# seen here was left by a run that died before its result step.
if [[ "$labels" == *",agent-working,"* ]]; then
  gh issue edit "$ISSUE" --repo "$REPO" --remove-label agent-working >/dev/null
fi
[[ "$state" == open ]] || skip "it is $state"
[[ "$labels" == *",ready-for-agent,"* ]] || skip "it is not labelled ready-for-agent"
[[ "$labels" != *",ready-for-human,"* ]] || skip "it is labelled ready-for-human"

blockers=$("$(dirname "$0")/dependencies.sh" blocked-by "$ISSUE") || {
  echo "Not starting #$ISSUE: its blockers could not be read (the log says which read failed). Re-run this job, or take ready-for-agent off and add it again, to retry." | tee -a "$GITHUB_STEP_SUMMARY"
  echo "::error::could not read #$ISSUE's blockers"
  exit 1
}
open=""
for b in $blockers; do
  blocker=$(gh api "repos/$REPO/issues/$b" --jq '"\(.state) \(.state_reason // "none")"') || {
    echo "Not starting #$ISSUE: the state of its blocker #$b could not be read. Re-run this job, or take ready-for-agent off and add it again, to retry." | tee -a "$GITHUB_STEP_SUMMARY"
    echo "::error::could not read the state of #$ISSUE's blocker #$b"
    exit 1
  }
  read -r bs reason <<<"$blocker"
  [[ "$bs" == closed && "$reason" == completed ]] || open+=" #$b($bs${reason:+, $reason})"
done
[[ -z "$open" ]] || skip "blocked by$open"

# Not --search: the search index lags new pull requests by seconds to minutes.
pr=$(gh pr list --repo "$REPO" --state open --limit 200 --json number,body \
  --jq "[.[] | select(.body // \"\" | test(\"(?i)\\\\b(close[sd]?|fix(e[sd])?|resolve[sd]?) #$ISSUE\\\\b\"))][0].number // empty")
[[ -z "$pr" ]] || skip "pull request #$pr already closes it"
echo "#$ISSUE is ready" | tee -a "$GITHUB_STEP_SUMMARY"
echo "ready=true" >> "$GITHUB_OUTPUT"
runner=$("$(dirname "$0")/pick-runner.sh" issue "$ISSUE")
echo "runner=$runner" >> "$GITHUB_OUTPUT"
echo "Runner: $runner" | tee -a "$GITHUB_STEP_SUMMARY"
# Visible while the agent works: the label (in lists, searches, and on hover in a
# parent's sub-issue list) and a comment linking the live run.
gh issue edit "$ISSUE" --repo "$REPO" --add-label agent-working >/dev/null
# The owner answered an issue the restart job left at the partial-PR cap by adding
# ready-for-agent again: it no longer waits on them.
if [[ "$labels" == *",needs-owner,"* ]]; then
  gh issue edit "$ISSUE" --repo "$REPO" --remove-label needs-owner >/dev/null
fi
gh issue comment "$ISSUE" --repo "$REPO" --body "Agent started: $RUN_URL" >/dev/null
