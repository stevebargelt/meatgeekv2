#!/usr/bin/env bash
# Proof of owner check 433.11 (#660): the api-success alert fires when a route of
# the dev API answers 5xx, and resolves when it recovers.
#
#   tools/proofs/api-success.sh            # the whole proof, about an hour
#   tools/proofs/api-success.sh --dry-run  # the preflight only: reads, changes nothing
#   tools/proofs/api-success.sh --restore  # only step 4, with the dev Cosmos account's
#                                          # endpoint: after a run killed mid-way
#
# Needs az signed in to the dev subscription: as the owner (az login), or as the
# dev-proof identity in .github/workflows/proof.yml. What it does:
#   1. Preflight: one Function App, its host, the alert rule and its alerts (none
#      still Fired),
#      App Insights, the Cosmos endpoint (it must be the dev account's), a token,
#      and /api/devices answering 200.
#   2. Points COSMOSDB__accountEndpoint at a host that does not resolve.
#   3. Sends authenticated GET /api/devices every 15 s until Azure reports the
#      meatgeek-v2-dev-api-success alert Fired (alerts management API).
#   4. Restores: sets the endpoint back and reads it back, stops and starts the
#      app (a restart can leave an old instance on the broken endpoint), then
#      waits for 5 answers of 200 in a row and for the last 3 minutes of App
#      Insights to show requests but no 5xx and no ENOTFOUND from any
#      cloud_RoleInstance.
#   5. Waits for Azure to report the alert Resolved.
# Step 4 runs on any exit after step 2: a failure, Ctrl-C, or a cancelled run.
# The last stdout line is "PASS 433.11 ..." or "FAIL 433.11 ...".
set -euo pipefail
# az installs the application-insights extension when first needed, without a
# prompt that would hang inside $( ).
export AZURE_EXTENSION_USE_DYNAMIC_INSTALL=yes_without_prompt

PROOFS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$PROOFS_DIR/../.." && pwd)"
# shellcheck source=tools/proofs/lib.sh
. "$PROOFS_DIR/lib.sh"

RG="meatgeek-v2-dev-rg"
ALERT_RULE="meatgeek-v2-dev-api-success"
APP_INSIGHTS="meatgeek-v2-dev-appinsights"
SETTING="COSMOSDB__accountEndpoint"
UNREACHABLE="https://meatgeek-unreachable.documents.azure.com:443/"

# Time limits and pacing, in seconds. Tests shorten nothing: they run on a fake
# clock (PROOF_FAKE_CLOCK).
CALL_LIMIT=120
CURL_LIMIT=30
TRAFFIC_EVERY=15
FIRE_WITHIN=2700      # the rule runs every 5 min over 30 min of requests
HEALTHY_WITHIN=1500
HEALTHY_OK_IN_A_ROW=5
HEALTHY_QUIET=180
HEALTH_EVERY=30
RESOLVE_WITHIN=3600   # failures leave the 30-minute window, then one more run
RESOLVE_EVERY=60

MODE=proof
case "${1:-}" in
  --dry-run) MODE=dry-run ;;
  --restore) MODE=restore ;;
  "") ;;
  *) echo "usage: $0 [--dry-run | --restore]" >&2; exit 2 ;;
esac

proof_begin 433.11 "api-success alert"

WORK="$(mktemp -d)"
HEADERS="$WORK/auth-header"
cleanup_work() { rm -rf "$WORK"; }
proof_on_cleanup cleanup_work

# --- az and curl helpers ------------------------------------------------------

az_tsv() { proof_call "$CALL_LIMIT" az "$@" -o tsv; }

# For the restore's changes: one more try after RETRY_AFTER seconds. In proof.yml
# a background `az login` rewrites az's profile every few minutes, and a call
# that lands on it fails once; a restore must not give up on that.
RETRY_AFTER=10
az_tsv_retry() {
  az_tsv "$@" && return 0
  proof_log "az $1 $2 failed; trying once more in ${RETRY_AFTER}s"
  proof_sleep "$RETRY_AFTER"
  az_tsv "$@"
}

current_endpoint() {
  az_tsv functionapp config appsettings list -g "$RG" -n "$FUNC" \
    --query "[?name=='${SETTING}'].value | [0]"
}

# Prints the status code; 000 when the request failed (curl -sS prints why).
get_devices() {
  local code
  code="$(proof_call "$((CURL_LIMIT + 5))" curl -sS --max-time "$CURL_LIMIT" -o /dev/null \
    -w '%{http_code}' -H "@${HEADERS}" "https://${HOST}/api/devices")" || true
  printf '%s' "${code:-000}"
}

fetch_token() {
  local scope token
  if [ "$(az_tsv account show --query user.type)" = "servicePrincipal" ]; then
    scope="api://${API_CLIENT_ID}/.default"
  else
    scope="api://${API_CLIENT_ID}/access_as_user"
  fi
  token="$(az_tsv account get-access-token --scope "$scope" --query accessToken)" || return 1
  [ "${#token}" -gt 100 ] || return 1
  ( umask 077; printf 'Authorization: Bearer %s\n' "$token" > "$HEADERS" )
}

# Alerts from the rule that started at or after the proof's first change, one per
# line: <monitorCondition> <startDateTime> <resolvedDateTime or None>.
# One page is enough: the list is filtered to one stateful rule over one day, and
# a stateful rule opens one alert per fire, so a day holds a handful, far under
# a page.
alerts_since_start() {
  local rows line cond started resolved
  rows="$(az_tsv rest --method get \
    --url "https://management.azure.com/subscriptions/${SUB}/providers/Microsoft.AlertsManagement/alerts" \
    --url-parameters api-version=2019-05-05-preview "alertRule=${RULE_ID}" timeRange=1d \
    --query "value[].[properties.essentials.monitorCondition, properties.essentials.startDateTime, properties.essentials.monitorConditionResolvedDateTime]")" \
    || return 1
  while IFS=$'\t' read -r cond started resolved; do
    [ -n "$cond" ] || continue
    # ISO-8601 in UTC compares as text, to the second.
    if [[ ! "${started:0:19}" < "${BROKEN_AT_ISO:0:19}" ]]; then
      line="${cond} ${started} ${resolved:-None}"
      printf '%s\n' "$line"
    fi
  done <<< "$rows"
}

# Rows <cloud_RoleInstance> <bad> <requests> from App Insights since the restart.
app_insights_since() {
  local query
  query="union requests, exceptions, traces, dependencies
| where timestamp > datetime(${1})
| extend Code = toint(resultCode)
| extend Bad = (itemType == 'request' and (isnull(Code) or Code >= 500)) or tostring(pack_all()) has 'ENOTFOUND'
| summarize Bad = countif(Bad), Requests = countif(itemType == 'request') by cloud_RoleInstance"
  az_tsv monitor app-insights query -g "$RG" --app "$APP_INSIGHTS" \
    --analytics-query "$query" --query "tables[0].rows"
}

# --- restore --------------------------------------------------------------------

STARTED_AT=0
OK_IN_A_ROW=0

# Healthy: HEALTHY_OK_IN_A_ROW answers of 200 in a row, and App Insights shows
# requests but no 5xx and no ENOTFOUND in the last HEALTHY_QUIET seconds (a
# window that moves, so a failure just after the start does not count forever).
healthy() {
  local code rows bad requests now since
  code="$(get_devices)"
  if [ "$code" = "200" ]; then
    OK_IN_A_ROW=$((OK_IN_A_ROW + 1))
  else
    OK_IN_A_ROW=0
    # A new token, in case the old one expired during a long wait.
    [ "$code" = "401" ] && { fetch_token || proof_log "could not get a new token"; }
  fi
  now="$(proof_now)"
  since=$((now - HEALTHY_QUIET))
  [ "$since" -ge "$STARTED_AT" ] || since="$STARTED_AT"
  if ! rows="$(app_insights_since "$(proof_iso "$since")")"; then
    proof_log "App Insights query failed; not counted as quiet"
    return 1
  fi
  bad="$(printf '%s\n' "$rows" | awk -F'\t' 'NF >= 3 { s += $2 } END { print s + 0 }')"
  requests="$(printf '%s\n' "$rows" | awk -F'\t' 'NF >= 3 { s += $3 } END { print s + 0 }')"
  proof_log "GET /api/devices ${code} (${OK_IN_A_ROW} in a row); App Insights since $(proof_iso "$since"): ${bad} bad, ${requests} requests$(printf '%s\n' "$rows" | awk -F'\t' 'NF >= 3 && $2 > 0 { printf "; %s had %s bad", $1, $2 }')"
  [ "$OK_IN_A_ROW" -ge "$HEALTHY_OK_IN_A_ROW" ] && [ "$bad" -eq 0 ] && [ "$requests" -gt 0 ] \
    && [ $((now - STARTED_AT)) -ge "$HEALTHY_QUIET" ]
}

restore() {
  local rc=0 now
  if ! az_tsv_retry functionapp config appsettings set -g "$RG" -n "$FUNC" \
      --settings "${SETTING}=${OLD_ENDPOINT}" --query "[?name=='${SETTING}'].name | [0]" >/dev/null; then
    proof_log "setting ${SETTING} back failed"
    rc=1
  fi
  now="$(current_endpoint)" || { proof_sleep "$RETRY_AFTER"; now="$(current_endpoint)"; } || now=""
  if [ "$now" != "$OLD_ENDPOINT" ]; then
    proof_log "${SETTING} reads '${now}', not '${OLD_ENDPOINT}'. By hand: az functionapp config appsettings set -g ${RG} -n ${FUNC} --settings ${SETTING}=${OLD_ENDPOINT}"
    rc=1
  fi
  # Stop and start, not restart: a restart left one old instance serving with the
  # broken endpoint cached (#660).
  az_tsv_retry functionapp stop -g "$RG" -n "$FUNC" >/dev/null || { proof_log "az functionapp stop failed"; rc=1; }
  az_tsv_retry functionapp start -g "$RG" -n "$FUNC" >/dev/null || { proof_log "az functionapp start failed"; rc=1; }
  STARTED_AT="$(proof_now)"
  OK_IN_A_ROW=0
  if ! proof_wait_until "$HEALTHY_WITHIN" "$HEALTH_EVERY" "the API to answer 200 and App Insights to stay quiet" healthy; then
    proof_log "the API is not healthy ${HEALTHY_WITHIN}s after the start"
    rc=1
  fi
  return "$rc"
}

# --- 1. preflight (read-only) -----------------------------------------------------

proof_step preflight
for tool in az curl awk grep; do
  command -v "$tool" >/dev/null 2>&1 || proof_fail "${tool} is not installed"
done

API_CLIENT_ID="$(sed -nE 's/^functions_auth_client_id[[:space:]]*=[[:space:]]*"([^"]*)".*/\1/p' \
  "$REPO_ROOT/apps/infrastructure/environments/dev.tfvars")"
proof_require "functions_auth_client_id in dev.tfvars" "$API_CLIENT_ID" '^[0-9a-f-]{36}$'

SUB="$(az_tsv account show --query id)" || proof_fail "az account show failed: sign in with az login"
proof_require "the subscription id" "$SUB" '^[0-9a-f-]{36}$'

FUNC="$(az_tsv functionapp list -g "$RG" --query '[].name')" \
  || proof_fail "listing the Function Apps in ${RG} failed: is az on the dev subscription?"
proof_require "the Function App in ${RG}" "$FUNC" '^meatgeek-v2-dev-[a-z0-9-]+$'
# Not `az functionapp show`: on this Flex Consumption app its defaultHostName
# comes back empty.
HOST="$(az_tsv resource show -g "$RG" -n "$FUNC" --resource-type Microsoft.Web/sites \
  --query properties.defaultHostName)" || proof_fail "reading ${FUNC}'s host failed"
proof_require "the Function App host" "$HOST" '^[a-z0-9.-]+\.azurewebsites\.net$'

COSMOS_ENDPOINT="$(az_tsv cosmosdb list -g "$RG" --query '[].documentEndpoint')" || proof_fail "listing Cosmos accounts in ${RG} failed"
COSMOS_SHAPE='^https://[a-z0-9-]+\.documents\.azure\.com(:443)?/?$'
proof_require "the Cosmos account's endpoint" "$COSMOS_ENDPOINT" "$COSMOS_SHAPE"

if [ "$MODE" = restore ]; then
  # Put dev back after a run that was killed before its own restore finished:
  # the setting to the dev account's endpoint, stop, start, wait until healthy.
  # The setting goes back even without a token: the token only lets the health
  # wait see 200s, so without one the restore still runs and then reports FAIL.
  fetch_token || proof_log "could not get a token for api://${API_CLIENT_ID}: putting ${SETTING} back anyway, but the health wait will not see 200"
  OLD_ENDPOINT="$COSMOS_ENDPOINT"
  proof_on_restore restore
  proof_restore_now || proof_fail "putting ${SETTING} back to ${COSMOS_ENDPOINT} on ${FUNC} failed"
  proof_pass "put back: ${SETTING} is ${COSMOS_ENDPOINT}, ${FUNC} stopped and started, /api/devices answers 200"
fi

RULE_ID="$(az_tsv resource show -g "$RG" -n "$ALERT_RULE" \
  --resource-type Microsoft.Insights/scheduledQueryRules --query id)" \
  || proof_fail "the alert rule ${ALERT_RULE} was not found in ${RG}: has dev been applied?"
proof_require "the alert rule id" "$RULE_ID" "^/subscriptions/${SUB}/resourceGroups/${RG}/providers/microsoft\.insights/scheduledqueryrules/${ALERT_RULE}\$"
RULE_ENABLED="$(az_tsv resource show --ids "$RULE_ID" --query properties.enabled)" || proof_fail "reading ${ALERT_RULE} failed"
[ "$RULE_ENABLED" = "true" ] || proof_fail "the alert rule ${ALERT_RULE} is not enabled"

# The query the restore relies on, run once now: it needs the application-insights
# extension (installed without a prompt) and read access to the logs.
app_insights_since "$(proof_iso "$(( $(proof_now) - 600 ))")" >/dev/null \
  || proof_fail "querying ${APP_INSIGHTS} failed: the restore could not tell when dev is healthy again"

# The alert state the proof waits on, read once now: a caller that cannot read
# it must stop here, not after the break. An alert of the rule still Fired from
# earlier would keep the stateful rule from firing again, and the proof only
# counts alerts that start after its change, so it would wait out FIRE_WITHIN
# and blame the alert: stop now instead.
BROKEN_AT_ISO="1970-01-01T00:00:00Z"
OPEN_ALERTS="$(alerts_since_start)" \
  || proof_fail "reading ${ALERT_RULE}'s alerts (Microsoft.AlertsManagement) failed: the proof could not see it fire"
OPEN_SINCE="$(printf '%s\n' "$OPEN_ALERTS" | awk '$1 == "Fired" { print $2; exit }')"
[ -z "$OPEN_SINCE" ] \
  || proof_fail "${ALERT_RULE} is already Fired (since ${OPEN_SINCE}), so it would not fire again: wait until it resolves, then run the proof"

OLD_ENDPOINT="$(current_endpoint)" || proof_fail "reading ${SETTING} failed"
proof_require "${SETTING}" "$OLD_ENDPOINT" "$COSMOS_SHAPE"
strip_endpoint() { local e="${1%/}"; printf '%s' "${e%:443}"; }
if [ "$(strip_endpoint "$OLD_ENDPOINT")" != "$(strip_endpoint "$COSMOS_ENDPOINT")" ]; then
  proof_fail "${SETTING} is '${OLD_ENDPOINT}', not the dev account's '${COSMOS_ENDPOINT}': an earlier run may not have restored it. Put it back first: az functionapp config appsettings set -g ${RG} -n ${FUNC} --settings ${SETTING}=${COSMOS_ENDPOINT}"
fi

fetch_token || proof_fail "could not get a token for api://${API_CLIENT_ID}: is this caller in the dev Easy Auth allow-list (functions_auth_allowed_client_app_ids)?"
code="$(get_devices)"
[ "$code" = "200" ] || proof_fail "GET https://${HOST}/api/devices answered ${code} before anything was changed; dev is not healthy, so the proof would show nothing"
proof_log "ok: ${FUNC} (${HOST}), ${ALERT_RULE} enabled, ${SETTING} is the dev account's, /api/devices answers 200"

if [ "$MODE" = dry-run ]; then
  proof__result PASS "dry run: preflight passed, nothing changed (${FUNC}, ${HOST})"
  exit 0
fi

# --- 2. break -----------------------------------------------------------------------

proof_step break
# Registered before the change, so even a half-applied set is put back.
proof_on_restore restore
BROKEN_AT="$(proof_now)"
BROKEN_AT_ISO="$(proof_iso "$BROKEN_AT")"
az_tsv functionapp config appsettings set -g "$RG" -n "$FUNC" \
  --settings "${SETTING}=${UNREACHABLE}" --query "[?name=='${SETTING}'].name | [0]" >/dev/null \
  || proof_fail "setting ${SETTING} to the unreachable host failed"
proof_log "${SETTING} now points at ${UNREACHABLE}"

# --- 3. traffic until the alert fires ------------------------------------------------

proof_step traffic
FIRST_FAILURE=""
FIRED_AT=""
traffic_until_fired() {
  local code fired
  code="$(get_devices)"
  if [ "$code" != "200" ] && [ "$code" != "401" ] && [ -z "$FIRST_FAILURE" ]; then
    FIRST_FAILURE="$(proof_iso "$(proof_now)") (HTTP ${code})"
    proof_log "first failure: ${FIRST_FAILURE}"
  fi
  [ "$code" = "401" ] && { fetch_token || proof_log "could not get a new token"; }
  fired="$(alerts_since_start)" || { proof_log "reading the alert state failed"; return 1; }
  FIRED_AT="$(printf '%s\n' "$fired" | awk '$1 == "Fired" || $1 == "Resolved" { print $2; exit }')"
  proof_log "GET /api/devices ${code}; ${ALERT_RULE}: ${FIRED_AT:+fired at ${FIRED_AT}}${FIRED_AT:-not fired}"
  [ -n "$FIRED_AT" ]
}
if ! proof_wait_until "$FIRE_WITHIN" "$TRAFFIC_EVERY" "${ALERT_RULE} to fire" traffic_until_fired; then
  [ -n "$FIRST_FAILURE" ] || proof_fail "the API never failed while ${SETTING} pointed at an unreachable host"
  proof_fail "${ALERT_RULE} did not fire within ${FIRE_WITHIN}s of the change (first failure ${FIRST_FAILURE})"
fi
[ -n "$FIRST_FAILURE" ] || proof_fail "${ALERT_RULE} fired at ${FIRED_AT}, but this run saw no failed request"

# --- 4. restore ---------------------------------------------------------------------

proof_restore_now || proof_fail "first failure ${FIRST_FAILURE}, fired ${FIRED_AT}"

# --- 5. resolve ---------------------------------------------------------------------

proof_step resolve
RESOLVED_AT=""
resolved() {
  local rows
  rows="$(alerts_since_start)" || { proof_log "reading the alert state failed"; return 1; }
  if printf '%s\n' "$rows" | awk '$1 == "Fired" { found = 1 } END { exit !found }'; then
    proof_log "${ALERT_RULE} still fired"
    return 1
  fi
  RESOLVED_AT="$(printf '%s\n' "$rows" | awk '$1 == "Resolved" { print $3 }' | sort | tail -n 1)"
  [ -n "$RESOLVED_AT" ] && [ "$RESOLVED_AT" != "None" ]
}
proof_wait_until "$RESOLVE_WITHIN" "$RESOLVE_EVERY" "${ALERT_RULE} to resolve" resolved \
  || proof_fail "first failure ${FIRST_FAILURE}, fired ${FIRED_AT}, but not resolved within ${RESOLVE_WITHIN}s of the restore"

proof_pass "first failure ${FIRST_FAILURE}, fired ${FIRED_AT}, resolved ${RESOLVED_AT}"
