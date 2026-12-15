#!/usr/bin/env bash
# agent-checks.sh — the decisions of agent-checks.yml around the Owner checks issue, run from a
# checkout of main. Each one calls owner-checks.py from this script's own folder.
#
#   agent-checks.sh list    the list job: a merged pull request's items join the issue
#                           (pull_request, PR), the owner's comment is applied (issue_comment,
#                           COMMENT), else the order is rebuilt. Reads GITHUB_EVENT_NAME
#   agent-checks.sh todo    the prove job's plan: repairs and ranks the issue, writes issue=, and
#                           run=true when there is work, to GITHUB_OUTPUT; VARS, the repository's
#                           variables, less any TOKEN, SECRET or KEY, to $RUNNER_TEMP/repo-vars.json.
#                           After a deploy (workflow_run) it runs only for open [dev] items, only
#                           when the deploy really deployed (WR_ID's acceptance job ran), and
#                           writes fp=, the fingerprint of the deploy (WR_SHA) and the items
#   agent-checks.sh go      run=true when todo said so and SEEN (the fingerprint's cache hit) is
#                           not true: the same items after the same deploy were already tried
#   agent-checks.sh after   unchanged=true, and the fingerprint under
#                           $RUNNER_TEMP/owner-checks-seen, when the agent settled nothing
#                           (the fingerprint still equals BEFORE)
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change the template there.
set -euo pipefail

t="$(dirname "$0")/owner-checks.py"

# The deploy and every open and waiting item: equal when nothing was settled.
fingerprint() {
  { echo "$WR_SHA"; python3 "$t" list --state open; python3 "$t" list --state waiting; } | sha256sum | cut -c1-16
}

list() {
  case "$GITHUB_EVENT_NAME" in
    pull_request) python3 "$t" add-pr "$PR" ;;
    issue_comment) python3 "$t" comment "$COMMENT" ;;
    *) python3 "$t" rank ;;
  esac
}

todo() {
  local dev live waiting ran fp
  python3 "$t" sync --days 7
  python3 "$t" rank
  echo "issue=$(python3 "$t" issue)" >> "$GITHUB_OUTPUT"
  jq 'with_entries(select(.key | test("TOKEN|SECRET|KEY$") | not))' <<<"$VARS" > "$RUNNER_TEMP/repo-vars.json"
  dev=$(python3 "$t" list --kind dev --state open | wc -l)
  live=$(python3 "$t" list --state open | wc -l)
  waiting=$(python3 "$t" list --state waiting | wc -l)
  echo "dev checks: $dev, open items: $live, waiting: $waiting"
  if [[ "$GITHUB_EVENT_NAME" != workflow_run ]]; then
    if (( dev > 0 || live > 1 || waiting > 0 )); then echo "run=true" >> "$GITHUB_OUTPUT"; fi
    exit 0
  fi
  (( dev > 0 )) || { echo "no dev checks: nothing for a deploy to prove"; exit 0; }
  # Did the deploy deploy? Its acceptance (or verify, smoke, test) job ran; a deploy with
  # none of those counts when any job ran. A failed acceptance still runs the agent.
  ran=$(gh run view "$WR_ID" --json jobs --jq '
    [.jobs[] | select(.name | test("accept|verif|smoke|test"; "i"))] as $a
    | (if ($a | length) > 0 then $a else .jobs end)
    | map(select(.conclusion != "skipped")) | length')
  (( ran > 0 )) || { echo "the deploy skipped its acceptance: nothing new on dev"; exit 0; }
  # The same items after the same deploy were already tried and nothing changed.
  fp=$(fingerprint)
  echo "fp=$fp" >> "$GITHUB_OUTPUT"
  echo "run=true" >> "$GITHUB_OUTPUT"
}

go() {
  if [[ "$RUN" == true && "$SEEN" != true ]]; then
    echo "run=true" >> "$GITHUB_OUTPUT"
  elif [[ "$SEEN" == true ]]; then
    echo "Same items after the same deploy already tried with nothing settled: skipping" | tee -a "$GITHUB_STEP_SUMMARY"
  fi
}

after() {
  local fp
  fp=$(fingerprint)
  if [[ "$fp" == "$BEFORE" ]]; then mkdir -p "$RUNNER_TEMP/owner-checks-seen"; echo "$fp" > "$RUNNER_TEMP/owner-checks-seen/fp"; echo "unchanged=true" >> "$GITHUB_OUTPUT"; fi
}

case "${1:-}" in
  list|todo|go|after) "$1" ;;
  *) echo "usage: agent-checks.sh list|todo|go|after" >&2; exit 2 ;;
esac
