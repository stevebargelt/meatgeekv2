#!/usr/bin/env bash
# automerge-rule.sh — which rule decides whether a clean review may turn on auto-merge, and
# whether it holds (the Kit's issue #107: auto-merge follows the app's Verification setup).
#
#   automerge-rule.sh
#
# agent-review.yml runs the base branch's copy of this file, so a pull request cannot rewrite the
# rule that decides its own merge. It runs in the pull request's checkout, with REPO (owner/name), BASE (the base branch) and
# AUTOMERGE (the repository variable AGENT_AUTOMERGE) in the environment. Prints two lines:
#   1. the rule that decided, for the review's summary: "old rule: ..." or "Verification setup: ..."
#   2. why auto-merge must wait, or an empty line when it may go ahead.
#
# The Verification setup is the app's verify skill (.claude/skills/verify-*/) and its Doctor,
# run in the runner by the agent-verify-doctor.yml workflow on BASE. The rule:
#   - Until that Doctor has passed once, the old rule decides: AGENT_AUTOMERGE=true merges.
#   - When the Doctor's runs cannot be read, it holds.
#   - From its first pass on, AGENT_AUTOMERGE is ignored. A pull request merges only when a
#     verify skill exists, the pull request does not change it, and the latest finished Doctor run
#     passed and started no earlier than the last commit that changed the skill on BASE.
#     The Doctor runs only on BASE, so a pull request that changes the skill always holds for the
#     owner: no run has tested its change, and its commit dates are whatever its author set.
#     Otherwise it holds, naming the missing setup.
# Times come as epoch seconds from git and jq, which behave the same on Linux and macOS.

set -euo pipefail

doctor_wf=agent-verify-doctor.yml
# Runs that cannot be read hold: an error must never hand an app that switched over back to
# AGENT_AUTOMERGE. "Ever passed" asks for successes alone, so no number of later runs hides one.
read_runs() {
  local out
  out=$(gh run list --repo "$REPO" --workflow "$doctor_wf" --branch "$BASE" --event workflow_dispatch "$@" \
    --json status,conclusion,createdAt 2>/dev/null) && jq -e 'type == "array"' >/dev/null 2>&1 <<<"$out" && printf '%s' "$out"
}
if ! passed=$(read_runs --status success --limit 1) || ! runs=$(read_runs --limit 50); then
  echo "unknown: the runs of the Verification setup's Doctor ($doctor_wf) could not be read"
  echo "the runs of $doctor_wf could not be read, so it is not known which auto-merge rule applies"
  exit 0
fi
ever=$(jq 'length > 0' <<<"$passed")

if [[ "$ever" != true ]]; then
  echo "old rule: the Verification setup's Doctor ($doctor_wf) has never passed here, so AGENT_AUTOMERGE decides"
  if [[ "${AUTOMERGE:-}" == true ]]; then echo ""; else echo "this repository has not opted in to auto-merge"; fi
  exit 0
fi

echo "Verification setup: its Doctor has passed here before, so AGENT_AUTOMERGE is ignored"
skills=$(find .claude/skills -mindepth 1 -maxdepth 1 -type d -name 'verify-*' 2>/dev/null | sort || true)
if [[ -z "$skills" ]]; then
  echo "the repository has no verify skill (.claude/skills/verify-*/), so its Verification setup is missing"
  exit 0
fi
latest=$(jq -c '[.[] | select(.status == "completed")] | sort_by(.createdAt) | last // empty' <<<"$runs")
result=none; [[ -z "$latest" ]] || result=$(jq -r '.conclusion // "none"' <<<"$latest")
if [[ "$result" != success ]]; then
  echo "the latest Doctor run of the verify skill ($doctor_wf) did not pass ($result), so its Verification setup is broken"
  exit 0
fi
skill_paths=':(glob).claude/skills/verify-*/**'
if ! git diff --quiet "origin/$BASE...HEAD" -- "$skill_paths" 2>/dev/null; then
  echo "the pull request changes the verify skill, and its Doctor ($doctor_wf) runs only on $BASE, so no run has tested the change"
  exit 0
fi
# The skill's last change on BASE: what is on the branch and not on BASE was ruled out above, so
# a change that reached BASE after the branch was cut still waits for its own Doctor run.
# A git log that fails is no answer: read as "never changed", it would let a stale pass count.
if ! changed=$(git log -1 --format=%ct "origin/$BASE" -- "$skill_paths" 2>/dev/null); then
  echo "the verify skill's last change on $BASE could not be read, so its last passing Doctor run may be stale"
  exit 0
fi
ran=$(jq -r '.createdAt | fromdateiso8601' <<<"$latest")
if [[ -n "$changed" ]] && (( ran < changed )); then
  echo "the verify skill changed after its last passing Doctor run ($doctor_wf), so that pass is stale"
  exit 0
fi
echo ""
