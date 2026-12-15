#!/usr/bin/env bash
# review-rules.sh — puts the review's rules in a folder, each from the base branch, never from
# the pull request's branch: the hold rules (holds.py), the coding standards the reviewer applies
# (rules/) and the review's own scripts (review-*.sh). Each script runs its siblings, and
# holds.py, from the folder it is in.
#
#   bash review-rules.sh [folder]        with REPO and BASE set; the folder is RUNNER_TEMP
#                                        when none is given
#
# Every file comes from GitHub's API (the contents of refs/heads/$BASE), never from the
# checkout's git. The reviewer runs Bash in the checkout, so it can change .git (the remote's
# URL, a url.*.insteadOf, a refs/replace object) and make a git read hand back its own copies;
# it cannot change what GitHub serves.
#
# Before the reviewer starts, agent-review.yml reads them into RUNNER_TEMP. The reviewer can
# write there, so after each reviewer stops the workflow reads them again into a new folder
# (mktemp) and runs the scripts that judge the review from that one.
#
# Where the base has no holds.py, the branch's copy is never used in its place: the hold rules
# cannot run, and that holds (review-hold.sh). A review script the base lacks fails this step, so
# Claude never runs and the run says the pull request was not reviewed.
#
# agent-review.yml reads this script from the base branch through the same API, so a pull
# request cannot change the script that reviews it. Installed beside the other runner
# scripts by the Kit's runners/github-actions/bin/install-agent-action; change the template there.
# Tested by the Kit's runners/github-actions/bin/test-holds and bin/test-review.

set -euo pipefail
here=${1:-$RUNNER_TEMP}
# base_file <path>: the base branch's copy, from GitHub. A file the base lacks fails.
base_file() {
  gh api -H "Accept: application/vnd.github.raw" \
    "repos/$REPO/contents/$(jq -rn --arg p "$1" '$p | split("/") | map(@uri) | join("/")')?ref=$(jq -rn --arg r "refs/heads/$BASE" '$r | @uri')"
}
# optional <path> <file>: a file the base may lack. A 404 (the base has none) leaves no file;
# any other failure (a 500, a rate limit) fails this step, so nothing is reviewed without it.
optional() {
  local err
  err=$(base_file "$1" 2>&1 >"$2") && return 0
  rm -f "$2"
  [[ "$err" == *"HTTP 404"* ]] || { echo "could not read $1 from $BASE: $err" >&2; exit 1; }
}
mkdir -p "$here/rules"
optional .github/agent-runner/holds.py "$here/holds.py"
for f in docs/agents/coding-standards.md CODING_STANDARDS.md; do
  optional "$f" "$here/rules/${f##*/}"
done
# The review's own scripts. Every one must come from the base branch: one it lacks fails here.
for s in review-base-docs.sh review-hold.sh review-start.sh review-fixes.sh review-skill.sh review-skill-call.sh review-result.sh review-enforce.sh review-no-merge.sh review-merge.sh; do
  base_file ".github/agent-runner/$s" > "$here/$s"
done
