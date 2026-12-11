#!/usr/bin/env bash
#
# ios-live-proof-dispatch.sh: run the iOS Live Proof on a pull request's branch
# and finish with its result (#907). ios.yml's `live-proof` job runs it.
#
#   REPO=owner/repo BRANCH=<head branch> REQUEST=<unique id> \
#     GH_TOKEN=<token with actions: write> .github/scripts/ios-live-proof-dispatch.sh
#
# 1. Dispatches ios-live-proof.yml from main with `ref` = BRANCH and
#    `request` = REQUEST. GitHub starts a workflow on a workflow_dispatch made
#    with GITHUB_TOKEN. That run queues behind any other iOS proof and Deploy
#    Dev App's web-acceptance through ios-live-proof.yml's own concurrency
#    groups; nothing here waits for them.
# 2. Finds that run by its title, which ends in `(REQUEST)` (ios-live-proof.yml's
#    run-name), and writes run_id and run_url to GITHUB_OUTPUT at once.
# 3. Waits for it to finish, links it in the step summary, and exits 0 only
#    when it succeeded.
#
# POLL_SECONDS (default 30) is the wait between reads; FIND_TRIES (default 20)
# and MAX_POLLS (default 400, over three hours at 30 s) bound the two loops.
# A read that fails is retried at the next poll: the job's timeout is the limit.
set -euo pipefail

: "${REPO:?REPO is required}" "${BRANCH:?BRANCH is required}" "${REQUEST:?REQUEST is required}"
poll="${POLL_SECONDS:-30}"
find_tries="${FIND_TRIES:-20}"
max_polls="${MAX_POLLS:-400}"
server="${GITHUB_SERVER_URL:-https://github.com}"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
output="${GITHUB_OUTPUT:-/dev/null}"

# REQUEST goes into a jq filter and a run title; BRANCH into a dispatch input,
# which ios-live-proof.yml checks again before it builds anything.
if ! printf '%s' "$REQUEST" | grep -Eq '^[a-z0-9-]+$'; then
  echo "Refusing: request id '$REQUEST' is not lower-case letters, digits and hyphens." >&2
  exit 2
fi

gh workflow run ios-live-proof.yml --repo "$REPO" --ref main -f ref="$BRANCH" -f request="$REQUEST"
echo "Dispatched the iOS Live Proof for branch $BRANCH (request $REQUEST)."

run_id=""
i=0
while [ "$i" -lt "$find_tries" ]; do
  i=$((i + 1))
  run_id="$(gh api "repos/$REPO/actions/workflows/ios-live-proof.yml/runs?event=workflow_dispatch&per_page=50" \
    --jq ".workflow_runs[] | select(.display_title | endswith(\"($REQUEST)\")) | .id" 2>/dev/null | head -n 1)" || run_id=""
  [ -n "$run_id" ] && break
  sleep "$poll"
done
if [ -z "$run_id" ]; then
  echo "::error::Dispatched the iOS Live Proof, but found no run titled '... ($REQUEST)' after $find_tries tries."
  {
    echo "## Live iOS proof of \`$BRANCH\`"
    echo
    echo "Dispatched, but no run with request \`$REQUEST\` appeared. Re-run this job."
  } >> "$summary"
  exit 1
fi
run_url="$server/$REPO/actions/runs/$run_id"
echo "run_id=$run_id" >> "$output"
echo "run_url=$run_url" >> "$output"
echo "The proof's run: $run_url"

status="" conclusion=""
i=0
while [ "$i" -lt "$max_polls" ]; do
  i=$((i + 1))
  line="$(gh api "repos/$REPO/actions/runs/$run_id" --jq '"\(.status) \(.conclusion // "")"' 2>/dev/null)" || line=""
  status="${line%% *}"
  conclusion="${line#* }"
  [ "$status" = completed ] && break
  sleep "$poll"
done

{
  echo "## Live iOS proof of \`$BRANCH\`"
  echo
  echo "Run: $run_url"
  echo
  if [ "$status" != completed ]; then
    echo "Still \`${status:-unknown}\` after $max_polls reads; this check gave up waiting."
  else
    echo "Conclusion: \`${conclusion:-none}\`"
    if [ "$conclusion" = cancelled ]; then
      echo
      echo "A cancelled run was most often replaced while it waited by a newer dispatch (ios-live-proof.yml admits one waiting run). Re-run this job."
    fi
  fi
} >> "$summary"

if [ "$status" = completed ] && [ "$conclusion" = success ]; then
  echo "The iOS Live Proof passed on $BRANCH: $run_url"
  exit 0
fi
echo "::error::The iOS Live Proof did not pass on $BRANCH (${status:-unknown} ${conclusion:-}): $run_url"
exit 1
