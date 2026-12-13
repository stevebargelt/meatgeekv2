#!/usr/bin/env bash
#
# ios-live-proof-dispatch.sh: run the iOS Live Proof on a pull request's branch
# and finish with its result (#907). ios.yml's `live-proof` job runs it.
#
#   REPO=owner/repo BRANCH=<head branch> REQUEST=<unique id> \
#     GH_TOKEN=<token with actions: write> .github/scripts/ios-live-proof-dispatch.sh
#
# 1. Waits while another ios-live-proof.yml run is pending (#934). The
#    workflow's concurrency group admits one running and one pending run; a
#    newer run cancels the pending one, even with cancel-in-progress: false.
#    Dispatching only into a free pending slot keeps this pull request from
#    cancelling another's queued proof. After SLOT_POLLS reads it dispatches
#    anyway.
# 2. Dispatches ios-live-proof.yml from main with `ref` = BRANCH and
#    `request` = REQUEST (REQUEST-<n> for the n-th dispatch). GitHub starts a
#    workflow on a workflow_dispatch made with GITHUB_TOKEN. That run queues
#    behind any other iOS proof and Deploy Dev App's web-acceptance through
#    ios-live-proof.yml's own concurrency groups.
# 3. Finds that run by its title, which ends in `(<request>)` (ios-live-proof.yml's
#    run-name), and writes run_id and run_url to GITHUB_OUTPUT at once.
# 4. Waits for it to finish. A run that ended `cancelled` before its
#    ios-acceptance job started a step (no jobs at all: replaced while pending;
#    or that job replaced while it waited for acceptance-user-totp) proved
#    nothing, so it goes back to 1, up to MAX_DISPATCHES dispatches in all
#    (#934). A cancel after ios-acceptance started is a real result.
# 5. Links every run in the step summary, and exits 0 only when the last one
#    succeeded.
#
# POLL_SECONDS (default 30) is the wait between reads; SLOT_POLLS (default 120,
# an hour at 30 s), FIND_TRIES (default 20), MAX_POLLS (default 400, over three
# hours at 30 s) and MAX_DISPATCHES (default 4) bound the loops. A read that
# fails is retried at the next poll: the job's timeout is the limit. A jobs read
# that fails counts as the proof started, so it never dispatches twice on a guess.
set -euo pipefail

: "${REPO:?REPO is required}" "${BRANCH:?BRANCH is required}" "${REQUEST:?REQUEST is required}"
poll="${POLL_SECONDS:-30}"
slot_polls="${SLOT_POLLS:-120}"
find_tries="${FIND_TRIES:-20}"
max_polls="${MAX_POLLS:-400}"
max_dispatches="${MAX_DISPATCHES:-4}"
server="${GITHUB_SERVER_URL:-https://github.com}"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
output="${GITHUB_OUTPUT:-/dev/null}"
runs="repos/$REPO/actions/workflows/ios-live-proof.yml/runs"

# REQUEST goes into a jq filter and a run title; BRANCH into a dispatch input,
# which ios-live-proof.yml checks again before it builds anything.
if ! printf '%s' "$REQUEST" | grep -Eq '^[a-z0-9-]+$'; then
  echo "Refusing: request id '$REQUEST' is not lower-case letters, digits and hyphens." >&2
  exit 2
fi

echo "## Live iOS proof of \`$BRANCH\`" >> "$summary"

# Prints how many ios-live-proof.yml runs wait in its concurrency group, or
# nothing when the read fails.
pending_runs() {
  gh api "$runs?per_page=50" \
    --jq '[.workflow_runs[] | select(.status == "pending" or .status == "requested")] | length' 2>/dev/null || true
}

# Prints how many of the run's ios-acceptance jobs started a step, or nothing
# when the read fails. Only that job proves anything: it is also replaced while
# it waits in the job-level group acceptance-user-totp, after resolve ran, when
# a newer Deploy Dev App web-acceptance queues behind the one running.
started_jobs() {
  gh api "repos/$REPO/actions/runs/$1/jobs" \
    --jq '[.jobs[] | select(.name == "ios-acceptance" and ((.steps // []) | length > 0))] | length' 2>/dev/null || true
}

status="" conclusion="" run_url=""
attempt=0
while :; do
  attempt=$((attempt + 1))
  request="$REQUEST"
  [ "$attempt" -eq 1 ] || request="$REQUEST-$attempt"

  i=0
  while [ "$i" -lt "$slot_polls" ]; do
    i=$((i + 1))
    [ "$(pending_runs)" = 0 ] && break
    if [ "$i" -eq "$slot_polls" ]; then
      echo "Another iOS Live Proof still waits after $slot_polls reads; dispatching anyway."
      break
    fi
    [ "$i" -gt 1 ] || echo "Another iOS Live Proof waits in the queue; dispatching once it starts, so as not to replace it."
    sleep "$poll"
  done

  gh workflow run ios-live-proof.yml --repo "$REPO" --ref main -f ref="$BRANCH" -f request="$request"
  echo "Dispatched the iOS Live Proof for branch $BRANCH (request $request)."

  run_id=""
  i=0
  while [ "$i" -lt "$find_tries" ]; do
    i=$((i + 1))
    run_id="$(gh api "$runs?event=workflow_dispatch&per_page=50" \
      --jq ".workflow_runs[] | select(.display_title | endswith(\"($request)\")) | .id" 2>/dev/null | head -n 1)" || run_id=""
    [ -n "$run_id" ] && break
    sleep "$poll"
  done
  if [ -z "$run_id" ]; then
    echo "::error::Dispatched the iOS Live Proof, but found no run titled '... ($request)' after $find_tries tries."
    {
      echo
      echo "Dispatched, but no run with request \`$request\` appeared. Re-run this job."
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
    echo
    echo "Run: $run_url"
    echo
    if [ "$status" != completed ]; then
      echo "Still \`${status:-unknown}\` after $max_polls reads; this check gave up waiting."
    else
      echo "Conclusion: \`${conclusion:-none}\`"
    fi
  } >> "$summary"

  [ "$status" = completed ] && [ "$conclusion" = cancelled ] || break
  [ "$(started_jobs "$run_id")" = 0 ] || break
  if [ "$attempt" -ge "$max_dispatches" ]; then
    {
      echo
      echo "Cancelled before the proof started, $attempt times: each time a newer run replaced it while it waited. Re-run this job."
    } >> "$summary"
    break
  fi
  echo "The run was cancelled before ios-acceptance started (a newer run replaced it while it waited); dispatching again."
  {
    echo
    echo "Cancelled before ios-acceptance started (a newer run replaced it while it waited); dispatched again."
  } >> "$summary"
done

if [ "$status" = completed ] && [ "$conclusion" = success ]; then
  echo "The iOS Live Proof passed on $BRANCH: $run_url"
  exit 0
fi
echo "::error::The iOS Live Proof did not pass on $BRANCH (${status:-unknown} ${conclusion:-}): $run_url"
exit 1
