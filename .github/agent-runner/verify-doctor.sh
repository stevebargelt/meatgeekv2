#!/usr/bin/env bash
# verify-doctor.sh — the decisions of agent-verify-doctor.yml, run from a checkout of main.
#
#   verify-doctor.sh skills   writes path=<every verify skill, space-separated> to GITHUB_OUTPUT;
#                             fails, saying so in the run summary, when the app has none
#   verify-doctor.sh result   the job's conclusion: passes only when the agent's first line in
#                             $RUNNER_TEMP/doctor.txt is PASS. No file is a failure, naming the
#                             action's error when the agent step failed before Claude started
#   verify-doctor.sh dispatch on a push, starts one run of agent-verify-doctor.yml on DEFAULT_BRANCH;
#                             fails when the dispatch is refused
#
# agent-review reads the job's conclusion (automerge-rule.sh).
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change the template there.
set -euo pipefail

skills() {
  # Every verify skill: agent-review's rule judges a change to any of them.
  local skills
  # No .claude/skills folder at all fails find: that is no skill too, said below.
  skills=$(find .claude/skills -mindepth 2 -maxdepth 2 -path '*/verify-*/SKILL.md' 2>/dev/null | sort | tr '\n' ' ') || true
  [[ -n "$skills" ]] || { echo "Doctor: FAIL: no verify skill (.claude/skills/verify-*/SKILL.md)" | tee -a "$GITHUB_STEP_SUMMARY"; exit 1; }
  echo "path=${skills% }" >> "$GITHUB_OUTPUT"
}

action_error() {
  local job
  job=$(gh api "repos/$REPO/actions/runs/$RUN_ID/attempts/$RUN_ATTEMPT/jobs" \
    --jq '.jobs[] | select(.name == "doctor" or (.name | endswith(" / doctor"))) | .id' 2>/dev/null | head -1) || return 0
  [[ -n "$job" ]] || return 0
  gh api "repos/$REPO/check-runs/$job/annotations" \
    --jq '.[] | select(.annotation_level == "failure") | .message | select(startswith("Action failed with error: ")) | ltrimstr("Action failed with error: ")' \
    2>/dev/null | head -1 || true
}

no_result() {
  local error
  if [[ "${AGENT_OUTCOME:-}" == failure && -z "${EXECUTION_FILE:-}" ]]; then
    error=$(action_error)
    echo "FAIL: the agent step failed before Claude started: ${error:-its error could not be read, see the log of the agent step}"
  else
    echo "FAIL: the agent wrote no result"
  fi
}

result() {
  local result
  result=$(head -1 "$RUNNER_TEMP/doctor.txt" 2>/dev/null || no_result)
  echo "Doctor: $result" | tee -a "$GITHUB_STEP_SUMMARY"
  [[ "$result" == PASS ]]
}

dispatch() {
  if gh workflow run agent-verify-doctor.yml --repo "$REPO" --ref "$DEFAULT_BRANCH"; then
    echo "Doctor: started on $DEFAULT_BRANCH; that run gives the result" | tee -a "$GITHUB_STEP_SUMMARY"
  else
    echo "Doctor: FAIL: the run on $DEFAULT_BRANCH could not be started" | tee -a "$GITHUB_STEP_SUMMARY"
    exit 1
  fi
}

case "${1:-}" in
  skills|result|dispatch) "$1" ;;
  *) echo "usage: verify-doctor.sh skills|result|dispatch" >&2; exit 2 ;;
esac
