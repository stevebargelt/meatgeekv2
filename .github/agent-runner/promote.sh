#!/usr/bin/env bash
# promote.sh — the steps of agent-promote.yml around promote.py, run from a checkout of the app.
# Each one calls promote.py from this script's own folder.
#
#   promote.sh suite   the standing suite against dev: runs DEV_PROOF_COMMAND (DEV_PROOF_SECRET is
#                      in its environment). With no command, warns that only the [dev] items prove
#                      the commit, and passes
#   promote.sh next    writes promote.py state to $RUNNER_TEMP/state.json, decides from it, prints
#                      the decision and writes action=, sha= (the commit to promote, or the
#                      offending one) and decision= (the JSON) to GITHUB_OUTPUT
#   promote.sh tell    files the decision's issue or revert (promote.py tell DECISION) with
#                      GH_TOKEN, the owner's WORKFLOW_INSTALL_TOKEN; fails when it is not set
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change the template there.
set -euo pipefail

p="$(dirname "$0")/promote.py"

suite() {
  if [[ -z "$DEV_PROOF_COMMAND" ]]; then echo "::warning::no DEV_PROOF_COMMAND variable: only the [dev] items prove this commit"; exit 0; fi
  bash -c "$DEV_PROOF_COMMAND"
}

next() {
  local d
  python3 "$p" state > "$RUNNER_TEMP/state.json"
  d="$(python3 "$p" decide < "$RUNNER_TEMP/state.json")"
  echo "$d"
  echo "action=$(jq -r .action <<<"$d")" >> "$GITHUB_OUTPUT"
  echo "sha=$(jq -r '.sha // .offending // ""' <<<"$d")" >> "$GITHUB_OUTPUT"
  echo "decision=$(jq -c . <<<"$d")" >> "$GITHUB_OUTPUT"
}

tell() {
  [[ -n "${GH_TOKEN:-}" ]] || { echo "::error::the WORKFLOW_INSTALL_TOKEN secret is not set"; exit 1; }
  python3 "$p" tell "$DECISION"
}

case "${1:-}" in
  suite|next|tell) "$1" ;;
  *) echo "usage: promote.sh suite|next|tell" >&2; exit 2 ;;
esac
