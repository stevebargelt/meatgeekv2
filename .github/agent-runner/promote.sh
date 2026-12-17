#!/usr/bin/env bash
# promote.sh — the steps of agent-promote.yml around promote.py. next and tell run from a checkout
# of main and call promote.py from this script's own folder; the prove, approve and promote jobs
# read this file from the default branch into $RUNNER_TEMP and run it from there.
#
#   promote.sh dev     the commit dev runs: the newest successful run of DEPLOY_WF on BRANCH whose
#                      acceptance (or verify, smoke, test) job ran, as a deploy also ends "success"
#                      when it skips (any job counts when none is named so). Writes sha= to
#                      GITHUB_OUTPUT, or nothing when no deploy deployed or that commit's dev-proven
#                      is already success or failure (proving it again would move its red_since)
#   promote.sh record  records dev-proven on SHA from SUITE, the standing suite's outcome, linking
#                      RUN_URL
#   promote.sh approve the owner's approve on issue ISSUE (body BODY): records promotion-approved
#                      on the commit its <!-- promotion-hold: <sha> --> names and closes the issue;
#                      fails when it names none
#   promote.sh prod    runs the prod environment's PROMOTE_COMMAND (SHA and PROMOTE_SECRET set);
#                      fails when there is none
#   promote.sh promoted records prod-promoted on SHA, linking RUN_URL
#   promote.sh suite   the standing suite against dev: runs DEV_PROOF_COMMAND (DEV_PROOF_SECRET is
#                      in its environment). With no command, warns that the deploy alone proves
#                      the commit, and passes
#   promote.sh next    writes promote.py state to $RUNNER_TEMP/state.json, decides from it, prints
#                      the decision and writes action=, sha= (the commit to promote, or the
#                      offending one) and decision= (the JSON) to GITHUB_OUTPUT
#   promote.sh tell    files the decision's issue or revert (promote.py tell DECISION) with
#                      GH_TOKEN, the owner's WORKFLOW_INSTALL_TOKEN; fails when it is not set
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change the template there.
set -euo pipefail

p="$(dirname "$0")/promote.py"

dev() {
  local sha="" run ran decided
  for run in $(gh run list -R "$GITHUB_REPOSITORY" --workflow "$DEPLOY_WF" --branch "$BRANCH" --status success \
                 --limit 10 --json databaseId,headSha -q '.[] | "\(.databaseId):\(.headSha)"'); do
    ran=$(gh run view "${run%%:*}" -R "$GITHUB_REPOSITORY" --json jobs --jq '
      [.jobs[] | select(.name | test("accept|verif|smoke|test"; "i"))] as $a
      | (if ($a | length) > 0 then $a else .jobs end)
      | map(select(.conclusion != "skipped")) | length')
    if (( ran > 0 )); then sha="${run#*:}"; break; fi
  done
  [[ -n "$sha" ]] || { echo "no deploy of $BRANCH that deployed: nothing to prove"; exit 0; }
  decided=$(gh api "repos/$GITHUB_REPOSITORY/commits/$sha/statuses?per_page=100" \
    -q '[.[] | select(.context == "dev-proven")][0].state // ""')
  if [[ "$decided" == success || "$decided" == failure ]]; then echo "$sha is already dev-proven $decided"; exit 0; fi
  echo "dev runs $sha"
  echo "sha=$sha" >> "$GITHUB_OUTPUT"
}

record() {
  local state=failure desc="The standing suite failed against dev"
  if [[ "$SUITE" == success ]]; then state=success; desc="The standing suite passed on dev"; fi
  gh api "repos/$GITHUB_REPOSITORY/statuses/$SHA" -f state="$state" -f context=dev-proven \
    -f description="$desc" -f target_url="$RUN_URL" >/dev/null
  echo "dev-proven $state: $desc"
}

approve() {
  local sha
  sha="$(sed -nE 's/.*<!-- promotion-hold: ([0-9a-f]{40}) -->.*/\1/p' <<<"$BODY" | head -1)"
  [[ -n "$sha" ]] || { echo "::error::issue #$ISSUE names no commit"; exit 1; }
  gh api "repos/$GITHUB_REPOSITORY/statuses/$sha" -f state=success -f context=promotion-approved \
    -f description="The owner approved promoting this one-way door (#$ISSUE)" >/dev/null
  gh issue close "$ISSUE" -R "$GITHUB_REPOSITORY" --reason completed --comment "Approved: promotion goes on."
}

prod() {
  [[ -n "$PROMOTE_COMMAND" ]] || { echo "::error::the prod environment has no PROMOTE_COMMAND variable"; exit 1; }
  bash -c "$PROMOTE_COMMAND"
}

promoted() {
  gh api "repos/$GITHUB_REPOSITORY/statuses/$SHA" -f state=success -f context=prod-promoted \
    -f target_url="$RUN_URL" -f description="Promoted to prod" >/dev/null
}

suite() {
  if [[ -z "$DEV_PROOF_COMMAND" ]]; then echo "::warning::no DEV_PROOF_COMMAND variable: the deploy alone proves this commit"; exit 0; fi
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
  dev|record|approve|prod|promoted|suite|next|tell) "$1" ;;
  *) echo "usage: promote.sh dev|record|approve|prod|promoted|suite|next|tell" >&2; exit 2 ;;
esac
