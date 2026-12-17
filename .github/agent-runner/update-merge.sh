#!/usr/bin/env bash
# update-merge.sh — agent-update-branch.yml's plain update of a behind pull request, with no agent,
# as the owner (GH_TOKEN is WORKFLOW_INSTALL_TOKEN: a push made with the built-in token starts no
# checks). Without a refresh patch ($RUNNER_TEMP/refresh/refresh.patch, from update-refresh.sh) it
# is `gh pr update-branch`. With one, it merges in a fresh clone the commit the refresh ran
# against, takes the patch only when it is exactly the merge of both sides (generated-merge.py,
# from the default branch, or the Kit's with GENERATED_MERGE_FROM=kit), and pushes both at once; else it pushes the merge plain, so
# the pull request goes red, and comments why. Comments go out with COMMENT_TOKEN (the built-in
# token, whose comments start no workflow), in its own words.
#
#   .github/agent-runner/update-merge.sh
#
# Environment: GH_TOKEN, COMMENT_TOKEN, REPO, PR, DEFAULT_BRANCH, RUN_URL, RUNNER_TEMP, GENERATED_MERGE_FROM,
# GITHUB_SERVER_URL, GITHUB_STEP_SUMMARY. Exits 0 when updated, left alone (no token, not open) or
# merged without the refresh; 1 when GitHub refuses the update or the merge conflicts.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change it there.

set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
if [[ -z "${GH_TOKEN:-}" ]]; then
  echo "::warning::the WORKFLOW_INSTALL_TOKEN secret is not set, so #$PR is left behind: an update made with the built-in token would start none of its checks"
  exit 0
fi
state=$(gh pr view "$PR" --repo "$REPO" --json state --jq .state)
[[ "$state" == OPEN ]] || { echo "#$PR is $state: nothing to update"; exit 0; }
patch="$RUNNER_TEMP/refresh/refresh.patch"
if [[ ! -s "$patch" ]]; then
  if ! gh pr update-branch "$PR" --repo "$REPO"; then
    echo "::error::GitHub refused to update #$PR's branch; the next push to the default branch finds it again (conflicting, it goes to the agent)"
    exit 1
  fi
  echo "Merged the default branch into #$PR; its checks run on the new head" | tee -a "$GITHUB_STEP_SUMMARY"
  if [[ -e "$RUNNER_TEMP/refresh/refresh.failed" ]]; then
    echo ".github/agent-runner/refresh-generated failed after merging $DEFAULT_BRANCH in, so nothing was refreshed. Its output is in the refresh job of $RUN_URL" > "$RUNNER_TEMP/comment.md"
    GH_TOKEN="$COMMENT_TOKEN" gh pr comment "$PR" --repo "$REPO" --body-file "$RUNNER_TEMP/comment.md"
  fi
  exit 0
fi
# The refresh changed generated files: merge here, so the merge and the refresh go up together.
branch=$(gh pr view "$PR" --repo "$REPO" --json headRefName --jq .headRefName)
gh auth setup-git
git clone -q --no-tags "$GITHUB_SERVER_URL/$REPO.git" "$RUNNER_TEMP/pr"
cd "$RUNNER_TEMP/pr"
git checkout -q "$branch"
export GIT_AUTHOR_NAME="github-actions[bot]" GIT_AUTHOR_EMAIL="41898282+github-actions[bot]@users.noreply.github.com"
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
# Merge the commit the refresh merged. When the default branch has moved on since, the pull
# request is still behind afterwards, and the run that move dispatched updates it again.
# refresh.main comes from the pull request's runner too, so it must be on the default branch.
why="The refresh no longer applies to the branch, which moved after it ran."
onto=$(cat "$RUNNER_TEMP/refresh/refresh.main" 2>/dev/null || true)
if [[ "$onto" =~ ^[0-9a-f]{40}$ ]] && git merge-base --is-ancestor "$onto" "origin/$DEFAULT_BRANCH" 2>/dev/null; then
  take=yes
else
  onto="origin/$DEFAULT_BRANCH" take=no why="The refresh did not name a commit of $DEFAULT_BRANCH that it merged."
fi
head=$(git rev-parse HEAD)
base=$(git merge-base HEAD "$onto")
if ! git merge -q --no-edit "$onto"; then
  echo "::error::#$PR no longer merges cleanly with $DEFAULT_BRANCH; the next push to the default branch sends it to the agent"
  exit 1
fi
if [[ "${GENERATED_MERGE_FROM:-}" == kit ]]; then cp "$here/generated-merge.py" "$RUNNER_TEMP/generated-merge.py"
else git show "origin/$DEFAULT_BRANCH:.github/agent-runner/generated-merge.py" > "$RUNNER_TEMP/generated-merge.py"; fi
# Apply first, then judge what git staged, never the patch's text: the patch comes from a
# runner that ran the pull request's code (generated-merge.py --help).
if [[ "$take" == yes ]] && git apply --index "$patch" && why=$(python3 "$RUNNER_TEMP/generated-merge.py" "$base" "$head" 2>&1); then
  git commit -q -m "chore: refresh the generated files after merging $DEFAULT_BRANCH"
  git push -q origin "HEAD:$branch"
  echo "Merged the default branch into #$PR and refreshed its generated files; its checks run on the new head" | tee -a "$GITHUB_STEP_SUMMARY"
  exit 0
fi
git reset -q --hard HEAD
git push -q origin "HEAD:$branch"
# The lines come from the pull request's runner: no backtick may close the fence.
printf 'Merged %s in, but left its generated files as the merge made them, so the checks may fail. The refresh (%s) was not taken:\n\n```\n%s\n```\n\nRun the refresh here, read what it changes, and commit it if it is meant. %s\n' \
  "$DEFAULT_BRANCH" '.github/agent-runner/refresh-generated' "${why//\`/\'}" "$RUN_URL" > "$RUNNER_TEMP/comment.md"
GH_TOKEN="$COMMENT_TOKEN" gh pr comment "$PR" --repo "$REPO" --body-file "$RUNNER_TEMP/comment.md"
echo "::warning::Merged the default branch into #$PR without the refresh: ${why%%$'\n'*}" | tee -a "$GITHUB_STEP_SUMMARY"
