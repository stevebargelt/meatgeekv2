#!/usr/bin/env bash
# update-find.sh — agent-update-branch.yml's find. Dispatched for one pull request (ONE), it hands
# that one on (prs=[ONE]) with the runner its agent run goes on (pick-runner.sh pr). On a push to the
# default branch, it finds the agent's open pull requests and dispatches one run for each: a
# CONFLICTING one to the agent, a BEHIND one (merges cleanly, but the branch rules want it up to
# date) to the plain update (update=true); a clean one, or a draft, is left alone. It then hands on
# prs=[], since claude-code-action refuses a push event.
#
#   .github/agent-runner/update-find.sh
#
# Environment: REPO, ONE (empty on a push), DEFAULT_BRANCH, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, and
# pick-runner.sh's. UPDATE_FIND_WAIT_SECONDS (default 15) is the wait between asks for the merge state.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change it there.

set -euo pipefail

if [[ -n "${ONE:-}" ]]; then
  [[ "$ONE" =~ ^[0-9]+$ ]] || { echo "::error::pr must be a number"; exit 1; }
  echo "prs=[$ONE]" >> "$GITHUB_OUTPUT"
  runner=$("$(dirname "$0")/pick-runner.sh" pr "$ONE")
  echo "runner=$runner" >> "$GITHUB_OUTPUT"
  echo "Runner for #$ONE: $runner" | tee -a "$GITHUB_STEP_SUMMARY"
  exit 0
fi
# GitHub computes mergeability lazily after a push; ask until it answers.
for _ in $(seq 1 12); do
  list=$(gh pr list --repo "$REPO" --state open --author "app/claude" --limit 100 --json number,mergeable,mergeStateStatus)
  jq -e 'all(.mergeable != "UNKNOWN" and .mergeStateStatus != "UNKNOWN")' <<<"$list" >/dev/null && break
  sleep "${UPDATE_FIND_WAIT_SECONDS:-15}"
done
# Still not computed after 3 minutes: say which, so a pull request left behind is not skipped
# silently. The next push to the default branch asks again.
unknown=$(jq -c '[.[] | select(.mergeable == "UNKNOWN" or .mergeStateStatus == "UNKNOWN") | .number]' <<<"$list")
[[ "$unknown" == "[]" ]] || echo "::warning::GitHub had not computed the merge state of $unknown after 3 minutes, so they are neither resolved nor updated this time" | tee -a "$GITHUB_STEP_SUMMARY"
# Conflicting: the agent resolves it. Behind: a plain update, no agent. A draft reads DRAFT, never
# BEHIND, so a pull request an agent is still working on is left alone.
prs=$(jq -c '[.[] | select(.mergeable == "CONFLICTING") | .number]' <<<"$list")
behind=$(jq -c '[.[] | select(.mergeable != "CONFLICTING" and .mergeStateStatus == "BEHIND") | .number]' <<<"$list")
echo "Conflicting agent pull requests: $prs" | tee -a "$GITHUB_STEP_SUMMARY"
echo "Behind agent pull requests: $behind" | tee -a "$GITHUB_STEP_SUMMARY"
# A behind one's run is dispatched too, so it waits its turn on the pull request's lock.
for n in $(jq -r '.[]' <<<"$prs"); do
  gh workflow run agent-update-branch.yml --repo "$REPO" --ref "$DEFAULT_BRANCH" -f pr="$n"
  echo "Dispatched a run for #$n" | tee -a "$GITHUB_STEP_SUMMARY"
done
for n in $(jq -r '.[]' <<<"$behind"); do
  gh workflow run agent-update-branch.yml --repo "$REPO" --ref "$DEFAULT_BRANCH" -f pr="$n" -f update=true
  echo "Dispatched an update for #$n" | tee -a "$GITHUB_STEP_SUMMARY"
done
echo "prs=[]" >> "$GITHUB_OUTPUT"
