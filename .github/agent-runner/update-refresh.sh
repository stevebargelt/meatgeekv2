#!/usr/bin/env bash
# update-refresh.sh — agent-update-branch.yml's refresh, in a checkout of a behind pull request's
# branch with no secret and no write token: merge the default branch in and run the repository's
# HOOK (.github/agent-runner/refresh-generated, the pull request's code), and write what it changed
# to $RUNNER_TEMP/refresh.patch, with the commit of the default branch it merged in refresh.main.
# Without the hook on the default branch, or when the merge fails, the patch is empty; when the
# hook fails, also refresh.failed (only a flag: the update writes the comment, so the pull
# request's code cannot choose its words).
#
#   bash "$RUNNER_TEMP/agent-runner/update-refresh.sh"     (from the default branch, not the checkout)
#
# Environment: PR, DEFAULT_BRANCH, HOOK, RUNNER_TEMP, GITHUB_STEP_SUMMARY. Exits 0 in every case above.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change it there.

set -euo pipefail

: > "$RUNNER_TEMP/refresh.patch"
if ! git cat-file -e "origin/$DEFAULT_BRANCH:$HOOK" 2>/dev/null; then
  echo "No $HOOK on $DEFAULT_BRANCH: nothing to refresh"; exit 0
fi
# The commit the refresh is made against: the update merges this one, not a newer one,
# so a default branch that moved in between cannot leave the refresh stale.
git rev-parse "origin/$DEFAULT_BRANCH" > "$RUNNER_TEMP/refresh.main"
if ! git -c user.name=agent-update-branch -c user.email=agent-update-branch@users.noreply.github.com \
     merge -q --no-edit "origin/$DEFAULT_BRANCH"; then
  echo "::warning::#$PR does not merge cleanly with $DEFAULT_BRANCH, so nothing is refreshed"; exit 0
fi
if ! "./$HOOK"; then
  : > "$RUNNER_TEMP/refresh.failed"
  echo "::warning::$HOOK failed after the merge, so nothing is refreshed and the update is plain"; exit 0
fi
git add -A
git diff --cached --no-color --no-ext-diff --binary > "$RUNNER_TEMP/refresh.patch"
echo "The refresh changed: $(git diff --cached --name-only | tr '\n' ' ')" | tee -a "$GITHUB_STEP_SUMMARY"
