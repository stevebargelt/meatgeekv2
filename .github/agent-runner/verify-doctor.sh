#!/usr/bin/env bash
# verify-doctor.sh — the decisions of agent-verify-doctor.yml, run from a checkout of main.
#
#   verify-doctor.sh skills   writes path=<every verify skill, space-separated> to GITHUB_OUTPUT;
#                             fails, saying so in the run summary, when the app has none
#   verify-doctor.sh result   the job's conclusion: passes only when the agent's first line in
#                             $RUNNER_TEMP/doctor.txt is PASS. No file is a failure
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

result() {
  local result
  result=$(head -1 "$RUNNER_TEMP/doctor.txt" 2>/dev/null || echo "FAIL: the agent wrote no result")
  echo "Doctor: $result" | tee -a "$GITHUB_STEP_SUMMARY"
  [[ "$result" == PASS ]]
}

case "${1:-}" in
  skills|result) "$1" ;;
  *) echo "usage: verify-doctor.sh skills|result" >&2; exit 2 ;;
esac
