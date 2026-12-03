#!/usr/bin/env bash
# Proof of owner check 433.12 (#683): the lock-screen-activity-updates alert
# fires when Apple refuses every Live Activity update, and resolves when updates
# flow again.
#
#   tools/proofs/activity-updates.sh            # the whole proof, about 1 to 2 hours
#   tools/proofs/activity-updates.sh --dry-run  # the preflight only: reads, changes nothing
#   tools/proofs/activity-updates.sh --restore  # only the restore: after a run killed mid-way
#
# Needs az (with the azure-iot extension, installed without a prompt), curl, jq
# and go, signed in to the dev subscription: as the owner (az login), or as the
# dev-proof identity in .github/workflows/proof.yml. What it does:
#   1. Preflight: one Function App and its host, the alert rule (enabled, no
#      alert of it still Fired), App Insights, APNS_KEY_ID (10 letters and
#      digits, not the proof's wrong one), the DPS ID scope, a token, and the
#      proof's simulated Device (proof-sim-1) either the caller's or unclaimed.
#      Builds simdevice from apps/data-pusher.
#   2. Setup: a new identity for proof-sim-1 on this machine, enrolled in DPS
#      (enrol-device.sh --auth-type login), claimed when it is not yet the
#      caller's; stops any Cook left on it; starts the Cook "Proof 433.12" and
#      simdevice sending a Reading every 30 s for that Cook; waits until App
#      Insights shows Apple accepting the Cook's Live Activity updates.
#   3. Break: APNS_KEY_ID set to WRONGKEY00, so Apple refuses every update
#      (403 InvalidProviderToken). The old value is kept only in a private file
#      (PROOF_SAVE_DIR), never in the log: it names the owner's Apple account.
#   4. Waits for Azure to report the alert Fired, then puts APNS_KEY_ID back and
#      reads it back.
#   5. With the Cook still running, waits until App Insights shows accepted
#      updates again and Azure reports the alert Resolved.
#   6. Restore: APNS_KEY_ID back (if it is not), every Cook on proof-sim-1
#      stopped (a standing Cook would keep device-silent-during-cook fired,
#      #348), simdevice stopped.
# Step 6 runs on any exit after step 2 starts: a failure, Ctrl-C, or a cancelled
# run. proof-sim-1 stays claimed by the caller and enrolled, with no Cook.
# The last stdout line is "PASS 433.12 ..." or "FAIL 433.12 ...".
set -euo pipefail
# az installs the azure-iot and application-insights extensions when first
# needed, without a prompt that would hang inside $( ).
export AZURE_EXTENSION_USE_DYNAMIC_INSTALL=yes_without_prompt

PROOFS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$PROOFS_DIR/../.." && pwd)"
# shellcheck source=tools/proofs/lib.sh
. "$PROOFS_DIR/lib.sh"

RG="meatgeek-v2-dev-rg"
ALERT_RULE="meatgeek-v2-dev-lock-screen-activity-updates"
APP_INSIGHTS="meatgeek-v2-dev-appinsights"
SETTING="APNS_KEY_ID"
WRONG_KEY="WRONGKEY00"
DEVICE_ID="proof-sim-1"
DEVICE_NAME="Proof sim (433.12)"
COOK_NAME="Proof 433.12"
# simdevice and enrol-device.sh; the tests put fakes here.
SIMDEVICE="${SIMDEVICE:-}"
ENROL_DEVICE="${ENROL_DEVICE:-$REPO_ROOT/apps/data-pusher/deploy/enrol-device.sh}"
# Where the old APNS_KEY_ID and simdevice's pid wait for a later --restore (the
# Proof workflow's "Put dev back" step runs on the same runner, same $HOME).
SAVE_DIR="${PROOF_SAVE_DIR:-$HOME/.meatgeek/proofs}"
KEY_FILE="$SAVE_DIR/433.12-apns-key-id"
PID_FILE="$SAVE_DIR/433.12-simdevice-pid"

# Time limits and pacing, in seconds. Tests shorten nothing: they run on a fake
# clock (PROOF_FAKE_CLOCK).
CALL_LIMIT=120
CURL_LIMIT=30
BUILD_LIMIT=600
READING_EVERY=30
READINGS=300          # 150 minutes of Readings, longer than the proof's waits
TWIN_WITHIN=180
ACCEPTED_WITHIN=900   # Apple accepts the Cook's updates before the break
FIRE_WITHIN=2700      # the rule judges minutes 5 to 20 old, every 5 min
RESOLVE_WITHIN=3600   # the refused minutes leave that window, then one more run
POLL_EVERY=60

MODE=proof
case "${1:-}" in
  --dry-run) MODE=dry-run ;;
  --restore) MODE=restore ;;
  "") ;;
  *) echo "usage: $0 [--dry-run | --restore]" >&2; exit 2 ;;
esac

proof_begin 433.12 "lock-screen-activity-updates alert"

WORK="$(mktemp -d)"
HEADERS="$WORK/auth-header"
SIM_PID=""
cleanup_work() {
  # simdevice is stopped by the restore; this only covers a run that never got
  # that far (it is never started before the restore is registered).
  [ -z "$SIM_PID" ] || kill "$SIM_PID" 2>/dev/null || true
  rm -rf "$WORK"
}
proof_on_cleanup cleanup_work

# --- az and curl helpers ------------------------------------------------------

az_tsv() { proof_call "$CALL_LIMIT" az "$@" -o tsv; }

# For the restore's changes: one more try after RETRY_AFTER seconds. In proof.yml
# a background `az login` rewrites az's profile every few minutes, and a call
# that lands on it fails once; a restore must not give up on that.
RETRY_AFTER=10

# The value is never logged: the key id names the owner's Apple account.
current_key() {
  az_tsv functionapp config appsettings list -g "$RG" -n "$FUNC" \
    --query "[?name=='${SETTING}'].value | [0]"
}

# A timeout logs the command with the value hidden, never the value itself.
set_key_once() {
  proof_call_as "$CALL_LIMIT" "az functionapp config appsettings set -g ${RG} -n ${FUNC} --settings ${SETTING}=<hidden>" \
    az functionapp config appsettings set -g "$RG" -n "$FUNC" \
    --settings "${SETTING}=$1" --query "[?name=='${SETTING}'].name | [0]" -o tsv >/dev/null
}

set_key() {
  set_key_once "$1" && return 0
  proof_log "setting ${SETTING} failed; trying once more in ${RETRY_AFTER}s"
  proof_sleep "$RETRY_AFTER"
  set_key_once "$1"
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

# usage: api <method> <path under /api> [json body]
# Sets API_STATUS (000 when the request failed; curl -sS prints why) and leaves
# the body in $WORK/body. A 401 fetches a new token and tries once more.
API_STATUS=""
api() {
  local method="$1" path="$2" body="${3:-}" try
  local args=(-sS --max-time "$CURL_LIMIT" -o "$WORK/body" -w '%{http_code}' -X "$method" -H "@${HEADERS}")
  [ -z "$body" ] || args+=(-H 'Content-Type: application/json' --data "$body")
  for try in 1 2; do
    : > "$WORK/body"
    API_STATUS="$(proof_call "$((CURL_LIMIT + 5))" curl "${args[@]}" "https://${HOST}/api${path}")" || true
    API_STATUS="${API_STATUS:-000}"
    [ "$API_STATUS" = "401" ] && [ "$try" -eq 1 ] || break
    fetch_token || { proof_log "could not get a new token"; break; }
  done
}

# Active Cooks on the proof's Device, one id per line. One page is enough: a
# Device runs one Cook at a time (POST /cooks answers 409 while one is active),
# far under the page's 100.
active_cooks() {
  api GET "/cooks?deviceId=${DEVICE_ID}&status=active&limit=100"
  [ "$API_STATUS" = "200" ] || { proof_log "GET /cooks?deviceId=${DEVICE_ID}&status=active answered ${API_STATUS}"; return 1; }
  jq -r '.cooks[].id' "$WORK/body"
}

# Live Activity broadcasts App Insights counted since <iso>: "<accepted> <rejected>".
pushes_since() {
  local query rows
  query="customMetrics
| where timestamp > datetime(${1})
| where name == 'meatgeek.apns.pushes'
| where tostring(customDimensions['delivery']) == 'broadcast' and tostring(customDimensions['push_type']) == 'liveactivity'
| summarize Accepted = sumif(valueSum, tostring(customDimensions['outcome']) == 'accepted'), Rejected = sumif(valueSum, tostring(customDimensions['outcome']) == 'rejected')"
  rows="$(az_tsv monitor app-insights query -g "$RG" --app "$APP_INSIGHTS" \
    --analytics-query "$query" --query "tables[0].rows")" || return 1
  printf '%s\n' "$rows" | awk -F'\t' 'NF >= 2 { a += $1; r += $2 } END { printf "%d %d\n", a, r }'
}

alerts_since() { proof_alerts_since "$SUB" "$RULE_ID" "$1"; }

# --- restore --------------------------------------------------------------------

OLD_KEY=""

put_key_back() {
  local now
  if [ -z "$OLD_KEY" ]; then
    now="$(current_key)" || { proof_log "reading ${SETTING} failed"; return 1; }
    if [ "$now" = "$WRONG_KEY" ]; then
      proof_log "${SETTING} is ${WRONG_KEY} and no earlier value was saved in ${KEY_FILE}. By hand: re-run the last Apply Dev Infrastructure run (it publishes ${SETTING} from the APNS_KEY_ID secret), or az functionapp config appsettings set -g ${RG} -n ${FUNC} --settings ${SETTING}=<the APNs key id>"
      return 1
    fi
    proof_log "${SETTING} is not ${WRONG_KEY}: nothing to put back"
    return 0
  fi
  now="$(current_key)" || now=""
  if [ "$now" != "$OLD_KEY" ]; then
    set_key "$OLD_KEY" || proof_log "setting ${SETTING} back failed"
    now="$(current_key)" || { proof_sleep "$RETRY_AFTER"; now="$(current_key)"; } || now=""
  fi
  if [ "$now" != "$OLD_KEY" ]; then
    proof_log "${SETTING} does not read back as the value saved in ${KEY_FILE}. By hand: az functionapp config appsettings set -g ${RG} -n ${FUNC} --settings ${SETTING}=\$(cat ${KEY_FILE})"
    return 1
  fi
  proof_log "${SETTING} is back (read back)"
  rm -f "$KEY_FILE"
}

stop_cooks() {
  local ids id left rc=0
  ids="$(active_cooks)" || { proof_log "could not list the Cooks on ${DEVICE_ID}; stop them on the web (Cooks → the Cook → Stop cook)"; return 1; }
  for id in $ids; do
    api POST "/cooks/${id}/stop"
    if [ "$API_STATUS" = "200" ]; then
      proof_log "stopped Cook ${id}"
    else
      proof_log "POST /cooks/${id}/stop answered ${API_STATUS}"
      rc=1
    fi
  done
  left="$(active_cooks)" || return 1
  if [ -n "$left" ]; then
    proof_log "Cooks still active on ${DEVICE_ID}: $(printf '%s' "$left" | tr '\n' ' '). Stop them on the web (Cooks → the Cook → Stop cook)"
    return 1
  fi
  return "$rc"
}

# Exited, or exited and not yet reaped (a zombie).
sim_gone() {
  local stat
  stat="$(ps -p "$1" -o stat= 2>/dev/null)" || return 0
  [ -z "$stat" ] || [ "${stat#Z}" != "$stat" ]
}

stop_simdevice() {
  local pid="$SIM_PID"
  [ -n "$pid" ] || pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -n "$pid" ] && ! sim_gone "$pid"; then
    # A pid from the file of a run killed long ago may now be another process.
    case "$(ps -p "$pid" -o args= 2>/dev/null)" in
      *"simdevice --twin --count ${READINGS} "*) ;;
      *) proof_log "pid ${pid} in ${PID_FILE} is no longer the proof's simdevice: left alone"
         SIM_PID=""; rm -f "$PID_FILE"; return 0 ;;
    esac
    kill "$pid" 2>/dev/null || true
    if ! proof_wait_until 30 1 "simdevice (pid ${pid}) to stop" sim_gone "$pid"; then
      kill -KILL "$pid" 2>/dev/null || true
      proof_wait_until 10 1 "simdevice (pid ${pid}) to stop after SIGKILL" sim_gone "$pid" \
        || { proof_log "simdevice (pid ${pid}) did not stop. By hand: kill -9 ${pid}"; return 1; }
    fi
    proof_log "stopped simdevice (pid ${pid})"
  fi
  SIM_PID=""
  rm -f "$PID_FILE"
}

restore() {
  local rc=0
  put_key_back || rc=1
  stop_cooks || rc=1
  stop_simdevice || rc=1
  return "$rc"
}

# --- 1. preflight (read-only) -----------------------------------------------------

proof_step preflight
for tool in az curl jq awk; do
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

if [ "$MODE" = restore ]; then
  # Put dev back after a run that was killed before its own restore finished:
  # APNS_KEY_ID from the saved file, every Cook on proof-sim-1 stopped,
  # simdevice stopped. The key goes back even without a token.
  fetch_token || proof_log "could not get a token for api://${API_CLIENT_ID}: putting ${SETTING} back anyway, but the Cooks cannot be stopped"
  OLD_KEY="$(cat "$KEY_FILE" 2>/dev/null || true)"
  proof_on_restore restore
  proof_restore_now || proof_fail "putting dev back failed (${SETTING} on ${FUNC}, Cooks on ${DEVICE_ID})"
  proof_pass "put back: ${SETTING} is not ${WRONG_KEY}, no Cook active on ${DEVICE_ID}, simdevice stopped"
fi

[ ! -e "$KEY_FILE" ] \
  || proof_fail "${KEY_FILE} holds ${SETTING} from an earlier run that did not put it back: run $0 --restore first"

RULE_ID="$(az_tsv resource show -g "$RG" -n "$ALERT_RULE" \
  --resource-type Microsoft.Insights/scheduledQueryRules --query id)" \
  || proof_fail "the alert rule ${ALERT_RULE} was not found in ${RG}: has dev been applied?"
proof_require "the alert rule id" "$RULE_ID" "^/subscriptions/${SUB}/resourceGroups/${RG}/providers/microsoft\.insights/scheduledqueryrules/${ALERT_RULE}\$"
RULE_ENABLED="$(az_tsv resource show --ids "$RULE_ID" --query properties.enabled)" || proof_fail "reading ${ALERT_RULE} failed"
[ "$RULE_ENABLED" = "true" ] || proof_fail "the alert rule ${ALERT_RULE} is not enabled"

# The alert state the proof waits on, read once now. An alert of the rule still
# Fired would keep the stateful rule from firing again: stop now instead.
# awk reads every line (no early exit): a closed pipe would kill alerts_since
# with SIGPIPE, and pipefail would read that as "the read failed".
OPEN_SINCE="$(alerts_since "1970-01-01T00:00:00Z" | awk '$1 == "Fired" && first == "" { first = $2 } END { print first }')" \
  || proof_fail "reading ${ALERT_RULE}'s alerts (Microsoft.AlertsManagement) failed: the proof could not see it fire"
[ -z "$OPEN_SINCE" ] \
  || proof_fail "${ALERT_RULE} is already Fired (since ${OPEN_SINCE}), so it would not fire again: wait until it resolves (a Cook left running with no lock-screen updates keeps it fired), then run the proof"

# The query the proof judges Apple's answers by, run once now.
pushes_since "$(proof_iso "$(( $(proof_now) - 600 ))")" >/dev/null \
  || proof_fail "querying ${APP_INSIGHTS} failed: the proof could not see Apple accept or refuse updates"

OLD_KEY="$(current_key)" || proof_fail "reading ${SETTING} failed"
[ "$OLD_KEY" != "$WRONG_KEY" ] \
  || proof_fail "${SETTING} is ${WRONG_KEY}: an earlier run did not put it back. Re-run the last Apply Dev Infrastructure run (it publishes ${SETTING} from the APNS_KEY_ID secret), then run the proof"
proof_require "${SETTING}" "$OLD_KEY" '^[A-Z0-9]{10}$'

SCOPE_ID="$(az_tsv iot dps list -g "$RG" --query '[0].properties.idScope')" \
  || proof_fail "reading the DPS ID scope in ${RG} failed"
proof_require "the DPS ID scope" "$SCOPE_ID" '^0ne[0-9A-F]{8}$'

fetch_token || proof_fail "could not get a token for api://${API_CLIENT_ID}: is this caller in the dev Easy Auth allow-list (functions_auth_allowed_client_app_ids)?"
api GET "/devices/${DEVICE_ID}"
case "$API_STATUS" in
  200) CLAIMED=yes ;;
  404) CLAIMED=no ;;
  *) proof_fail "GET /api/devices/${DEVICE_ID} answered ${API_STATUS} before anything was changed; dev is not healthy" ;;
esac

if [ -z "$SIMDEVICE" ]; then
  command -v go >/dev/null 2>&1 || proof_fail "go is not installed (simdevice is built from apps/data-pusher)"
  SIMDEVICE="$WORK/simdevice"
  proof_call "$BUILD_LIMIT" go -C "$REPO_ROOT/apps/data-pusher" build -o "$SIMDEVICE" ./cmd/simdevice \
    || proof_fail "building simdevice failed"
fi
proof_log "ok: ${FUNC} (${HOST}), ${ALERT_RULE} enabled and not fired, ${SETTING} set, ${DEVICE_ID} $([ "$CLAIMED" = yes ] && echo "is this caller's" || echo "is not claimed yet")"

if [ "$MODE" = dry-run ]; then
  proof__result PASS "dry run: preflight passed, nothing changed (${FUNC}, ${HOST})"
  exit 0
fi

# --- 2. setup: the Device, the Cook, Readings ---------------------------------------

proof_step setup
mkdir -p "$SAVE_DIR"
# Registered before the first change: everything below is put back.
proof_on_restore restore

export MEATGEEK_DEVICE_ID="$DEVICE_ID" MEATGEEK_STATE_DIR="$WORK/sim-state" MEATGEEK_DPS_ID_SCOPE="$SCOPE_ID"
proof_call "$CALL_LIMIT" "$SIMDEVICE" identity init --device-id "$DEVICE_ID" --state-dir "$MEATGEEK_STATE_DIR" > "$WORK/device.pem" \
  || proof_fail "simdevice identity init failed"
proof_call "$((CALL_LIMIT * 3))" bash "$ENROL_DEVICE" --device-id "$DEVICE_ID" --certificate "$WORK/device.pem" \
  --resource-group "$RG" --auth-type login >&2 \
  || proof_fail "enrolling ${DEVICE_ID} in DPS failed: does this caller hold Device Provisioning Service Data Contributor (ADR 0023)?"

if [ "$CLAIMED" = no ]; then
  proof_call "$CALL_LIMIT" "$SIMDEVICE" --twin --count 0 >&2 || proof_fail "simdevice --twin --count 0 (reporting the claim code) failed"
  CLAIM_CODE="$(proof_call "$CALL_LIMIT" "$SIMDEVICE" claim-code | tail -n 1 | jq -r '.claimCode // empty')" \
    || proof_fail "simdevice claim-code failed"
  # simdevice prints it as XXXX-XXXX-XXXX (claim.Format); the API ignores hyphens.
  proof_require "the claim code" "$CLAIM_CODE" '^[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$'
  api POST /devices/claim "$(jq -cn --arg d "$DEVICE_ID" --arg c "$CLAIM_CODE" --arg n "$DEVICE_NAME" '{deviceId: $d, claimCode: $c, name: $n}')"
  case "$API_STATUS" in
    200|201) proof_log "claimed ${DEVICE_ID} as \"${DEVICE_NAME}\"" ;;
    *) proof_fail "POST /api/devices/claim answered ${API_STATUS}: $(head -c 300 "$WORK/body")" ;;
  esac
fi

# A Cook left on the Device by an earlier run would hold the new one off.
stop_cooks || proof_fail "could not stop the Cooks left on ${DEVICE_ID}"

COOK_ID="$( (uuidgen 2>/dev/null || cat /proc/sys/kernel/random/uuid) | tr 'A-F' 'a-f')"
proof_require "the new Cook id" "$COOK_ID" '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
api POST /cooks "$(jq -cn --arg i "$COOK_ID" --arg d "$DEVICE_ID" --arg n "$COOK_NAME" '{id: $i, deviceId: $d, name: $n}')"
case "$API_STATUS" in
  200|201) ;;
  *) proof_fail "POST /api/cooks answered ${API_STATUS}: $(head -c 300 "$WORK/body")" ;;
esac
COOK_AT="$(proof_now)"
proof_log "started Cook ${COOK_ID} (\"${COOK_NAME}\") on ${DEVICE_ID}"

# simdevice runs beside the proof, bounded by its own count; the restore stops it.
"$SIMDEVICE" --twin --count "$READINGS" --interval "${READING_EVERY}s" > "$WORK/sim.out" 2> "$WORK/sim.err" &
SIM_PID=$!
printf '%s\n' "$SIM_PID" > "$PID_FILE"

TWIN_COOK=""
twin_has_cook() {
  TWIN_COOK="$(jq -r 'select(.event == "twin") | .desired.activeCookId // "null"' "$WORK/sim.out" 2>/dev/null | head -n 1)"
  [ -n "$TWIN_COOK" ] && return 0
  kill -0 "$SIM_PID" 2>/dev/null || { proof_log "simdevice exited: $(tail -n 3 "$WORK/sim.err" | tr '\n' ' ')"; return 0; }
  return 1
}
proof_wait_until "$TWIN_WITHIN" 5 "simdevice to read its twin" twin_has_cook \
  || proof_fail "simdevice printed no twin within ${TWIN_WITHIN}s: $(tail -n 3 "$WORK/sim.err" | tr '\n' ' ')"
[ -n "$TWIN_COOK" ] || proof_fail "simdevice exited before it printed its twin: $(tail -n 3 "$WORK/sim.err" | tr '\n' ' ')"
[ "$TWIN_COOK" = "$COOK_ID" ] \
  || proof_fail "simdevice's twin carries activeCookId ${TWIN_COOK}, not the Cook ${COOK_ID}: the Device was not told about the Cook"
proof_log "simdevice sends a Reading every ${READING_EVERY}s for Cook ${COOK_ID}"

sim_running() {
  kill -0 "$SIM_PID" 2>/dev/null && return 0
  proof_fail "simdevice stopped sending Readings: $(tail -n 3 "$WORK/sim.err" | tr '\n' ' ')"
}

ACCEPTED_BEFORE=0
accepted_since_cook() {
  local counts
  sim_running
  counts="$(pushes_since "$(proof_iso "$COOK_AT")")" || { proof_log "App Insights query failed"; return 1; }
  ACCEPTED_BEFORE="${counts%% *}"
  proof_log "since the Cook started, Apple accepted ${ACCEPTED_BEFORE} and refused ${counts#* } Live Activity updates"
  [ "$ACCEPTED_BEFORE" -gt 0 ]
}
proof_wait_until "$ACCEPTED_WITHIN" "$POLL_EVERY" "Apple to accept the Cook's Live Activity updates" accepted_since_cook \
  || proof_fail "Apple accepted no Live Activity update within ${ACCEPTED_WITHIN}s of the Cook's start, before anything was broken: check GET /api/health/apns and the activity channel lines (docs/monitoring/observability.md)"

# --- 3. break -----------------------------------------------------------------------

proof_step break
( umask 077; printf '%s\n' "$OLD_KEY" > "$KEY_FILE" )
BROKEN_AT="$(proof_now)"
BROKEN_AT_ISO="$(proof_iso "$BROKEN_AT")"
set_key "$WRONG_KEY" || proof_fail "setting ${SETTING} to ${WRONG_KEY} failed"
[ "$(current_key)" = "$WRONG_KEY" ] || proof_fail "${SETTING} does not read back as ${WRONG_KEY}"
proof_log "${SETTING} is now ${WRONG_KEY}"

# --- 4. fire ------------------------------------------------------------------------

proof_step fire
FIRED_AT=""
REFUSED=0
fired() {
  local counts rows
  sim_running
  if counts="$(pushes_since "$BROKEN_AT_ISO")"; then REFUSED="${counts#* }"; fi
  rows="$(alerts_since "$BROKEN_AT_ISO")" || { proof_log "reading the alert state failed"; return 1; }
  FIRED_AT="$(printf '%s\n' "$rows" | awk '$1 == "Fired" || $1 == "Resolved" { print $2; exit }')"
  proof_log "Apple refused ${REFUSED} updates since the break; ${ALERT_RULE}: ${FIRED_AT:+fired at ${FIRED_AT}}${FIRED_AT:-not fired}"
  [ -n "$FIRED_AT" ]
}
proof_wait_until "$FIRE_WITHIN" "$POLL_EVERY" "${ALERT_RULE} to fire" fired \
  || proof_fail "${ALERT_RULE} did not fire within ${FIRE_WITHIN}s of ${SETTING}=${WRONG_KEY} (Apple refused ${REFUSED} updates)"
[ "$REFUSED" -gt 0 ] || proof_fail "${ALERT_RULE} fired at ${FIRED_AT}, but App Insights shows no update Apple refused since the break"

# --- 5. key back, resolve -------------------------------------------------------------

proof_step resolve
put_key_back || proof_fail "fired ${FIRED_AT}, but putting ${SETTING} back failed"
FIXED_AT_ISO="$(proof_iso "$(proof_now)")"
ACCEPTED_AFTER=0
RESOLVED_AT=""
resolved() {
  local counts rows
  sim_running
  if counts="$(pushes_since "$FIXED_AT_ISO")"; then ACCEPTED_AFTER="${counts%% *}"; fi
  rows="$(alerts_since "$BROKEN_AT_ISO")" || { proof_log "reading the alert state failed"; return 1; }
  RESOLVED_AT="$(printf '%s\n' "$rows" | awk '$1 == "Resolved" && $3 != "None" { print $3 }' | sort | tail -n 1)"
  if printf '%s\n' "$rows" | awk '$1 == "Fired" { found = 1 } END { exit !found }'; then
    RESOLVED_AT=""
  fi
  proof_log "Apple accepted ${ACCEPTED_AFTER} updates since the key went back; ${ALERT_RULE}: ${RESOLVED_AT:+resolved at ${RESOLVED_AT}}${RESOLVED_AT:-still fired}"
  [ -n "$RESOLVED_AT" ] && [ "$ACCEPTED_AFTER" -gt 0 ]
}
proof_wait_until "$RESOLVE_WITHIN" "$POLL_EVERY" "${ALERT_RULE} to resolve with updates flowing" resolved \
  || proof_fail "key wrong ${BROKEN_AT_ISO}, fired ${FIRED_AT}, key back ${FIXED_AT_ISO}, but not resolved with accepted updates within ${RESOLVE_WITHIN}s (accepted ${ACCEPTED_AFTER})"

proof_pass "Cook ${COOK_ID}: Apple accepted ${ACCEPTED_BEFORE} updates, key wrong ${BROKEN_AT_ISO}, refused ${REFUSED}, fired ${FIRED_AT}, key back ${FIXED_AT_ISO}, accepted ${ACCEPTED_AFTER}, resolved ${RESOLVED_AT}"
