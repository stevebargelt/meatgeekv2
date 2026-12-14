#!/usr/bin/env bash
# #914: reports a live iOS proof run that needed the sign-in retry.
#
# apps/ios/scripts/run-live-proof.sh runs the proof once more when step 1
# failed on Microsoft's side, and prints `METRIC ios-sign-in-retries 1`.
# ios-live-proof.yml's `retry-report` job runs this script for every such run,
# whatever started it and whether the retry passed. It comments on the one open
# issue titled $TITLE (opening it when none is open), so a pass on the retry
# stays seen. Each comment counts the runs that needed the retry in the 7 days
# up to now, this one included, from the earlier comments it left there (each
# starts with $MARKER). More than one in 7 days: the comment says so and the
# issue gets the needs-triage label.
#
# Inputs, from the environment:
#   REPO      owner/repo
#   RUN_URL   the run's URL
#   SHA       the commit the run built
#   BRANCH    the branch it built (main, or the dispatched branch)
#   EVENT     what started it (schedule, push, workflow_dispatch)
#   OUTCOME   the ios-acceptance job's result (success, failure, cancelled)
#   GH_TOKEN  for gh: issues write
#   NOW       optional: the time, in Unix seconds (default: the clock)
#
# Exits 0 once it has commented, else gh's status.
set -euo pipefail

: "${REPO:?}" "${RUN_URL:?}" "${SHA:?}" "${BRANCH:?}" "${EVENT:?}" "${OUTCOME:?}"
NOW="${NOW:-$(date -u +%s)}"
WEEK_S=604800
TITLE="ios-live-proof: runs that needed the sign-in retry (Microsoft's side)"
MARKER='<!-- ios-sign-in-retry -->'

now_iso="$(jq -nr --argjson t "$NOW" '$t | todate')"
since_iso="$(jq -nr --argjson t "$((NOW - WEEK_S))" '$t | todate')"

number="$(gh issue list --repo "$REPO" --state open --search "\"$TITLE\" in:title" --json number,title \
  | jq -r --arg t "$TITLE" 'map(select(.title == $t)) | .[0].number // empty')"
if [ -n "$number" ]; then
  # The comments API's `since` is by update time; created_at decides.
  earlier="$(gh api --paginate "repos/$REPO/issues/$number/comments?since=$since_iso&per_page=100" \
    --jq "[.[] | select(.created_at >= \"$since_iso\" and (.body | startswith(\"$MARKER\")))] | length" \
    | awk '{ s += $1 } END { print s + 0 }')"
else
  url="$(gh issue create --repo "$REPO" --title "$TITLE" --body "The live iOS proof (\`ios-live-proof.yml\`) runs its test plan once more when step 1, the sign-in, fails on Microsoft's side (#914; \`microsoft_side\` in \`apps/ios/scripts/run-live-proof.sh\`). Each run that needed that retry comments here, a pass on the retry included, with how many runs needed it in the last 7 days. When more than one did, the comment says so and this issue gets \`needs-triage\`: Microsoft's sign-in, or the proof's way through it, is failing often enough to look at.")"
  number="${url##*/}"
  earlier=0
fi
count=$((earlier + 1))

case "$OUTCOME" in
  success) result="passed on the retry" ;;
  failure) result="failed (the retry did not pass, or a later check failed)" ;;
  *) result="ended \`$OUTCOME\`" ;;
esac
body="$MARKER
Run $RUN_URL (\`$EVENT\`, branch \`$BRANCH\`, commit \`${SHA:0:7}\`) needed the sign-in retry: attempt 1 failed at step 1 on Microsoft's side, and the run $result. Its summary has both attempts' \`PASS\`/\`FAIL\` lines.

Runs that needed the retry in the 7 days to $now_iso: **$count**."
if [ "$count" -gt 1 ]; then
  body="$body

More than one run in 7 days needed the retry (#914), so this issue is labelled \`needs-triage\`. The FAIL 1. lines of attempt 1 in those runs' summaries say whether Microsoft refused the UPN or its page never came."
fi

gh issue comment "$number" --repo "$REPO" --body "$body" >/dev/null
if [ "$count" -gt 1 ]; then
  gh issue edit "$number" --repo "$REPO" --add-label needs-triage >/dev/null
fi
echo "retry-report: commented on #$number; $count run(s) needed the sign-in retry in the last 7 days"
