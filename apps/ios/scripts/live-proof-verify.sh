#!/usr/bin/env bash
# #1079 (#881): the live iOS proof's verify step, for the Kit's called
# workflow ios-live-proof.yml (LIVE_PROOF_VERIFY). The Kit runs it from main,
# never the pull request's code and never with the test account, after a
# passing proof, in the trusted environment with az signed in as the dev
# app-publish identity (Monitoring Data Reader on the Azure Monitor workspace
# alone). Its failure fails the proof.
#
# Checks the proof's sign-in reached dev's Azure Monitor workspace, read with
# the PromQL of the two iOS alert rules (sign-in-metrics.mjs), counted from
# $LIVE_PROOF_STARTED, so no sign-in before the proof counts. The query's
# window runs to now, which is after $LIVE_PROOF_FINISHED. One PASS or FAIL
# line per query. The token is never printed; the query names no secret.
#
# Inputs, from the Kit:
#   LIVE_PROOF_RESOLVED  file of KEY=value lines from live-proof-resolve.sh
#                        (DEVICE_METRICS_QUERY_ENDPOINT)
#   LIVE_PROOF_STARTED, LIVE_PROOF_FINISHED   the proof's start and end, Unix s
#   LIVE_PROOF_SHA       the commit proven (for the log)
#
# Exits 2 for a missing or bad input; az's own status when it cannot get the
# token; otherwise sign-in-metrics.mjs's status (0 every query held, 1 one
# did not, 2 its own usage error).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=live-proof-env.sh
. "$HERE/live-proof-env.sh"

usage_fail() {
  printf 'live-proof-verify: %s\n' "$*" >&2
  exit 2
}

[ -n "${LIVE_PROOF_RESOLVED:-}" ] && [ -f "$LIVE_PROOF_RESOLVED" ] || usage_fail "LIVE_PROOF_RESOLVED is not a file"
for name in LIVE_PROOF_STARTED LIVE_PROOF_FINISHED; do
  case "${!name:-}" in '' | *[!0-9]*) usage_fail "$name is not Unix seconds" ;; esac
done
[ "$LIVE_PROOF_FINISHED" -ge "$LIVE_PROOF_STARTED" ] || usage_fail "LIVE_PROOF_FINISHED is before LIVE_PROOF_STARTED"
PROMETHEUS_QUERY_ENDPOINT="$(kv_get "$LIVE_PROOF_RESOLVED" DEVICE_METRICS_QUERY_ENDPOINT)" ||
  usage_fail "the resolved file lacks: DEVICE_METRICS_QUERY_ENDPOINT"
export PROMETHEUS_QUERY_ENDPOINT

printf 'live-proof-verify: sign-ins from %s to %s, commit %s\n' \
  "$LIVE_PROOF_STARTED" "$LIVE_PROOF_FINISHED" "${LIVE_PROOF_SHA:-unknown}"
PROMETHEUS_TOKEN="$(az account get-access-token --resource https://prometheus.monitor.azure.com --query accessToken -o tsv)"
[ -z "${GITHUB_ACTIONS:-}" ] || echo "::add-mask::$PROMETHEUS_TOKEN"
export PROMETHEUS_TOKEN
exec node "$HERE/sign-in-metrics.mjs" --since "$LIVE_PROOF_STARTED"
