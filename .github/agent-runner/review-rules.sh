#!/usr/bin/env bash
# review-rules.sh — puts the review's rules in a folder, each from the base branch, never from
# the pull request's branch: the hold rules (holds.py), the coding standards the reviewer applies
# (rules/) and the review's own scripts (review-*.sh). Each script runs its siblings, and
# holds.py, from the folder it is in.
#
#   bash review-rules.sh [folder]        in the pull request's checkout, with BASE set; the
#                                        folder is RUNNER_TEMP when none is given
#
# Before the reviewer starts, agent-review.yml reads them into RUNNER_TEMP. The reviewer can
# write there, so after each reviewer stops the workflow reads them again into a new folder
# (mktemp) and runs the scripts that judge the review from that one.
#
# Where the base has no holds.py, the branch's copy is never used in its place: the hold rules
# cannot run, and that holds (review-hold.sh). A review script the base lacks fails this step, so
# Claude never runs and the run says the pull request was not reviewed.
#
# agent-review.yml runs the base branch's copy of this script too (refs/remotes/origin/$BASE), so
# a pull request cannot change the script that reviews it. Installed beside the other runner
# scripts by the Kit's runners/github-actions/bin/install-agent-action; change the template there.
# Tested by the Kit's runners/github-actions/bin/test-holds.

set -euo pipefail
here=${1:-$RUNNER_TEMP}
git fetch -q origin "+refs/heads/$BASE:refs/remotes/origin/$BASE"
mkdir -p "$here/rules"
git show "refs/remotes/origin/$BASE:.github/agent-runner/holds.py" > "$here/holds.py" 2>/dev/null \
  || rm -f "$here/holds.py"
for f in docs/agents/coding-standards.md CODING_STANDARDS.md; do
  git show "refs/remotes/origin/$BASE:$f" > "$here/rules/${f##*/}" 2>/dev/null || rm -f "$here/rules/${f##*/}"
done
# The review's own scripts. Every one must come from the base branch: one it lacks fails here.
for s in review-base-docs.sh review-hold.sh review-no-merge.sh review-start.sh review-fixes.sh review-skill.sh review-result.sh review-enforce.sh; do
  git show "refs/remotes/origin/$BASE:.github/agent-runner/$s" > "$here/$s"
done
