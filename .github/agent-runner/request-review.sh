#!/usr/bin/env bash
# request-review.sh — starts agent-review on an open pull request, unless a review of it is
# already due: an agent-review run for its branch that is queued, waiting on the pull request's
# lock, or in progress.
#
#   .github/agent-runner/request-review.sh <pr>
#
# Run it with the Claude GitHub App's token (inside an agent run): a label added with the
# workflow's own token starts no workflow. An agent run calls it after it merges the default
# branch into a pull request, because GitHub runs no pull_request workflow while a pull request
# conflicts: a draft opened then never got its review, and a review that gave up on a conflict
# is not run again by anything else.
#
# Exits 0 when the review is requested or already due, or the pull request is closed;
# 1 when it still conflicts after 2 minutes (no label added); 2 on a usage error. Installed by the Kit's runners/github-actions/bin/install-agent-action.

set -euo pipefail

pr="${1:-}"
[[ "$pr" =~ ^[0-9]+$ ]] || { echo "usage: request-review.sh <pull request number>" >&2; exit 2; }
repo="${GITHUB_REPOSITORY:-$(gh repo view --json nameWithOwner --jq .nameWithOwner)}"
# How long to wait for a just-queued run to list its jobs.
poll="${REQUEST_REVIEW_POLL_SECONDS:-5}"
# How long to wait between asks whether the pull request merges cleanly (12 asks).
merge_wait="${REQUEST_REVIEW_MERGE_WAIT_SECONDS:-10}"

view=$(gh pr view "$pr" --repo "$repo" --json state,headRefName,labels)
state=$(jq -r .state <<<"$view")
branch=$(jq -r .headRefName <<<"$view")
if [[ "$state" != OPEN ]]; then echo "#$pr is $state: no review requested"; exit 0; fi

# A run whose pick job was skipped was started by some other label and reviews nothing, and
# one whose pick failed or was cancelled never reaches its review. A run whose pick passed or is
# still running is due, whether its review job runs or waits on the pull request's
# lock (agent-pr-N, held at job level). A run that lists no jobs yet (just queued) counts as
# due once it still lists none after a short wait.
runs=$(gh api "repos/$repo/actions/workflows/agent-review.yml/runs?branch=$branch&per_page=30" \
  | jq -r --arg b "$branch" '.workflow_runs[] | select(.head_branch == $b and .status != "completed") | .id')
for id in $runs; do
  pick=""
  for _ in 1 2 3; do
    pick=$(gh api "repos/$repo/actions/runs/$id/jobs" | jq -r '[.jobs[] | select(.name | split(" / ") | last == "pick")][0] | if . == null then "none" else .conclusion // "running" end')
    [[ "$pick" == none ]] || break
    sleep "$poll"
  done
  if [[ "$pick" == success || "$pick" == running || "$pick" == none ]]; then
    echo "#$pr: an agent-review run is already due (https://github.com/$repo/actions/runs/$id); no label added"
    exit 0
  fi
done

# A label added while GitHub still counts the pull request as conflicting starts no run, and
# the label then sits there with nothing behind it (riffbook #47). GitHub works mergeability out
# lazily after a push, and may still give the old answer for a moment: ask until it merges.
mergeable=UNKNOWN
for _ in $(seq 1 12); do
  mergeable=$(gh pr view "$pr" --repo "$repo" --json mergeable --jq .mergeable) || mergeable=UNKNOWN
  [[ "$mergeable" == MERGEABLE ]] && break
  sleep "$merge_wait"
done
if [[ "$mergeable" == CONFLICTING ]]; then
  echo "#$pr still conflicts with its base branch: no label added, since GitHub would start no review for it" >&2
  exit 1
fi
[[ "$mergeable" == MERGEABLE ]] || echo "#$pr: GitHub had not worked out whether it merges after 2 minutes; adding the label anyway" >&2

# Adding a label the pull request already has fires no event, so a stale one comes off first.
if jq -e '[.labels[].name] | index("agent-review")' <<<"$view" >/dev/null; then
  gh pr edit "$pr" --repo "$repo" --remove-label agent-review >/dev/null
fi
gh pr edit "$pr" --repo "$repo" --add-label agent-review >/dev/null
echo "#$pr: no agent-review run was due; added agent-review to start one"
