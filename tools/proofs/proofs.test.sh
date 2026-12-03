#!/usr/bin/env bash
# Tests of tools/proofs/lib.sh and tools/proofs/api-success.sh (#660), against a
# fake az and curl on PATH and a fake clock (PROOF_FAKE_CLOCK): no Azure, no
# network, no real waiting. Run: bash tools/proofs/proofs.test.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pass=0; fail=0
ok()  { pass=$((pass+1)); printf 'ok   - %s\n' "$1"; }
bad() { fail=$((fail+1)); printf 'FAIL - %s\n' "$1"; }
has() { grep "$@" >/dev/null; }

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

# --- the library ------------------------------------------------------------------

# A proof that registers a restore which writes a marker, then runs $1.
cat > "$T/proof.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
. "$LIB"
proof_begin 9.1 "library test"
restore_it() { echo restored >> "$MARK"; return "${RESTORE_RC:-0}"; }
cleanup_it() { echo cleaned >> "$MARK"; }
proof_on_cleanup cleanup_it
proof_on_restore restore_it
eval "$BODY"
proof_pass "done"
EOF

run_proof() { # BODY [RESTORE_RC]
  : > "$T/mark"
  OUT="$(LIB="$DIR/lib.sh" MARK="$T/mark" BODY="$1" RESTORE_RC="${2:-0}" bash "$T/proof.sh" 2>"$T/err")"
  RC=$?
}
restores() { grep -c '^restored$' "$T/mark" || true; }

run_proof 'echo midway >&2; false; echo unreachable'
if [ "$RC" -ne 0 ] && [ "$(restores)" = "1" ] && [ "$OUT" = "FAIL 9.1 library test: stopped (status 1) during step 'start'" ]; then
  ok "a command that fails midway under set -e still runs the restore, once, and prints one FAIL line"
else bad "failed midway: rc=${RC} restores=$(restores) out=${OUT} err=$(cat "$T/err")"; fi
grep -qx cleaned "$T/mark" && ok "the cleanup runs after a failure" || bad "the cleanup must run after a failure"

run_proof 'proof_fail "it broke"'
[ "$RC" -eq 1 ] && [ "$(restores)" = "1" ] && [ "$OUT" = "FAIL 9.1 library test: it broke" ] \
  && ok "proof_fail runs the restore once and prints its reason" \
  || bad "proof_fail: rc=${RC} restores=$(restores) out=${OUT}"

run_proof 'kill -TERM $$; echo after-term'
if [ "$RC" -eq 143 ] && [ "$(restores)" = "1" ] && printf '%s' "$OUT" | has -F "FAIL 9.1 library test: stopped by SIGTERM"; then
  ok "SIGTERM (a cancelled run) runs the restore once and prints FAIL"
else bad "SIGTERM: rc=${RC} restores=$(restores) out=${OUT}"; fi

run_proof 'kill -INT $$; echo after-int'
if [ "$RC" -eq 130 ] && [ "$(restores)" = "1" ] && printf '%s' "$OUT" | has -F "stopped by SIGINT"; then
  ok "Ctrl-C (SIGINT) runs the restore once and prints FAIL"
else bad "SIGINT: rc=${RC} restores=$(restores) out=${OUT}"; fi

run_proof 'true'
[ "$RC" -eq 0 ] && [ "$(restores)" = "1" ] && [ "$OUT" = "PASS 9.1 library test: done" ] \
  && ok "proof_pass runs the restore once and prints one PASS line" \
  || bad "proof_pass: rc=${RC} restores=$(restores) out=${OUT}"

run_proof 'proof_restore_now; proof_restore_now'
[ "$RC" -eq 0 ] && [ "$(restores)" = "1" ] \
  && ok "the restore runs once however often it is asked for" \
  || bad "restore must run once: rc=${RC} restores=$(restores)"

run_proof 'true' 3
if [ "$RC" -ne 0 ] && [ "$OUT" = "FAIL 9.1 library test: done; but the restore FAILED, so dev may still be broken" ]; then
  ok "a failed restore turns PASS into FAIL"
else bad "a failed restore must fail the proof: rc=${RC} out=${OUT}"; fi

run_proof 'false' 3
if [ "$RC" -ne 0 ] && printf '%s' "$OUT" | has -F "and the restore FAILED" && [ "$(printf '%s\n' "$OUT" | grep -c .)" = "1" ]; then
  ok "a failure whose restore also fails says both, in one line"
else bad "failure + failed restore: rc=${RC} out=${OUT}"; fi

run_proof 'proof_require host "" "x"'
[ "$RC" -eq 1 ] && [ "$OUT" = "FAIL 9.1 library test: host is empty" ] && ok "proof_require stops on an empty value" || bad "proof_require empty: ${OUT}"
run_proof 'proof_require host "$(printf "a.azurewebsites.net\nb.azurewebsites.net")" "\.azurewebsites\.net$"'
printf '%s' "$OUT" | has -F "host is more than one value" && ok "proof_require stops on two values" || bad "proof_require multi-line: ${OUT}"
run_proof 'proof_require host "example.com" "\.azurewebsites\.net$"'
printf '%s' "$OUT" | has -F "host does not look right" && ok "proof_require stops on the wrong shape" || bad "proof_require shape: ${OUT}"

# A second signal while the restore runs (a GitHub cancel sends SIGINT, then
# SIGTERM) does not cut the restore short.
cat > "$T/proof-sig.sh" <<'EOF2'
#!/usr/bin/env bash
set -euo pipefail
. "$LIB"
proof_begin 9.2 "signal test"
restore_it() { echo restore-begin >> "$MARK"; kill -TERM $$; echo restore-end >> "$MARK"; }
proof_on_restore restore_it
kill -INT $$
EOF2
: > "$T/mark"
OUT="$(LIB="$DIR/lib.sh" MARK="$T/mark" bash "$T/proof-sig.sh" 2>"$T/err")"; RC=$?
if [ "$RC" -eq 130 ] && [ "$(tr '\n' ' ' < "$T/mark")" = "restore-begin restore-end " ] \
   && printf '%s' "$OUT" | has -F "FAIL 9.2 signal test: stopped by SIGINT" && has -F "caught SIGTERM while restoring" "$T/err"; then
  ok "a second signal during the restore lets the restore finish"
else bad "signal during restore: rc=${RC} mark=$(cat "$T/mark") out=${OUT} err=$(cat "$T/err")"; fi

# PROOF_PENDING_FILE exists from proof_on_restore until the restore succeeds.
rm -f "$T/pending"
run_proof_pending() { : > "$T/mark"; OUT="$(PROOF_PENDING_FILE="$T/pending" LIB="$DIR/lib.sh" MARK="$T/mark" BODY="$1" RESTORE_RC="${2:-0}" bash "$T/proof.sh" 2>"$T/err")"; RC=$?; }
run_proof_pending '[ -f "$PROOF_PENDING_FILE" ] || exit 7'
[ "$RC" -eq 0 ] && [ ! -e "$T/pending" ] && ok "the pending file exists after proof_on_restore and goes once the restore succeeds" \
  || bad "pending file after success: rc=${RC} exists=$([ -e "$T/pending" ] && echo yes || echo no)"
run_proof_pending 'true' 3
[ "$RC" -ne 0 ] && [ -e "$T/pending" ] && ok "the pending file stays when the restore fails" || bad "pending file after a failed restore: rc=${RC}"
rm -f "$T/pending"

# proof_call: a command killed at its limit reports "timed out" and 124.
mkdir -p "$T/tbin"
printf '#!/bin/sh\nexit 124\n' > "$T/tbin/timeout"; chmod +x "$T/tbin/timeout"
export TBIN="$T/tbin"
run_proof 'rc=0; PATH="$TBIN:$PATH"; proof_call 5 curl https://x || rc=$?; [ "$rc" -eq 124 ]'
[ "$RC" -eq 0 ] && has -F "timed out after 5s: curl https://x" "$T/err" \
  && ok "proof_call reports a command killed at its time limit" \
  || bad "proof_call timeout: rc=${RC} err=$(cat "$T/err")"

# proof_wait_until gives up at its deadline, on the fake clock.
echo 1000 > "$T/clock"
export PROOF_FAKE_CLOCK="$T/clock"
run_proof 'n=0; never() { n=$((n+1)); return 1; }; if proof_wait_until 60 15 "never" never; then exit 9; fi; echo "$n" > "$MARK.n"'
[ "$RC" -eq 0 ] && [ "$(cat "$T/mark.n")" = "5" ] && [ "$(cat "$T/clock")" = "1060" ] \
  && ok "proof_wait_until tries every interval and gives up at its deadline" \
  || bad "proof_wait_until: rc=${RC} tries=$(cat "$T/mark.n" 2>/dev/null) clock=$(cat "$T/clock")"

# --- api-success.sh -----------------------------------------------------------------

BIN="$T/bin"; S="$T/state"
mkdir -p "$BIN"
GOOD="https://meatgeek-v2-dev-cosmos.documents.azure.com:443/"
BADEP="https://meatgeek-unreachable.documents.azure.com:443/"

# The fake az. State: $S/endpoint (the app setting), $S/log (mutating calls),
# $S/alerts (polls since the break), and knobs in $S/*.
cat > "$BIN/az" <<'EOF'
#!/usr/bin/env bash
S="$FAKE_STATE"
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ; }
knob() { cat "$S/$1" 2>/dev/null; }
case "$*" in
  "account show --query id -o tsv") echo "11111111-1111-1111-1111-111111111111" ;;
  "account show --query user.type -o tsv") echo "servicePrincipal" ;;
  "account get-access-token"*) [ "$(knob token_fails)" = yes ] && exit 1; printf 'eyJ%0200d\n' 0 ;;
  "functionapp list"*) printf '%b\n' "$(knob funcs || echo meatgeek-v2-dev-func-abc)" ;;
  "resource show -g meatgeek-v2-dev-rg -n meatgeek-v2-dev-func-abc --resource-type Microsoft.Web/sites"*)
    knob host || echo "meatgeek-v2-dev-func-abc.azurewebsites.net" ;;
  "resource show -g meatgeek-v2-dev-rg -n meatgeek-v2-dev-api-success"*)
    echo "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/meatgeek-v2-dev-rg/providers/microsoft.insights/scheduledqueryrules/meatgeek-v2-dev-api-success" ;;
  "resource show --ids"*) echo true ;;
  "cosmosdb list"*) echo "https://meatgeek-v2-dev-cosmos.documents.azure.com:443/" ;;
  "functionapp config appsettings list"*) cat "$S/endpoint" ;;
  "functionapp config appsettings set"*)
    all="$*"; v="${all#*COSMOSDB__accountEndpoint=}"; v="${v%% *}"
    echo "SET $v" >> "$S/log"
    [ "$(knob set_fails)" = "$v" ] && exit 1
    # set_fails_once: fails the first time it is asked for that value only.
    if [ "$(knob set_fails_once)" = "$v" ]; then rm -f "$S/set_fails_once"; exit 1; fi
    echo "$v" > "$S/endpoint"; echo "COSMOSDB__accountEndpoint" ;;
  "functionapp stop"*) echo STOP >> "$S/log" ;;
  "functionapp start"*) echo START >> "$S/log"; : > "$S/started" ;;
  "rest --method get --url https://management.azure.com/"*)
    [ "$(knob alerts_fail)" = yes ] && exit 1
    # An alert from before this run, which must be ignored. Printed first, so a
    # proof that does not filter by start time would pick it. Resolved, unless
    # the knob old_open leaves it Fired (which the preflight must refuse).
    if [ "$(knob old_open)" = yes ]; then
      printf 'Fired\t2020-01-01T00:00:00Z\tNone\n'
    else
      printf 'Resolved\t2020-01-01T00:00:00Z\t2020-01-01T00:30:00Z\n'
    fi
    n=$(( $(knob alerts || echo 0) + 1 )); echo "$n" > "$S/alerts"
    fire_after="$(knob fire_after || echo 3)"
    [ "$fire_after" = never ] && exit 0
    [ "$n" -ge "$fire_after" ] || exit 0
    # Fired one interval after the break; resolved once the app has been started.
    start="$(iso "$(( $(cat "$S/broken_at") + 60 ))")"
    if [ -f "$S/started" ] && [ "$(knob resolve)" != never ]; then
      printf 'Resolved\t%s\t%s\n' "$start" "$(iso "$(cat "$PROOF_FAKE_CLOCK")")"
    else
      printf 'Fired\t%s\tNone\n' "$start"
    fi ;;
  "monitor app-insights query -g meatgeek-v2-dev-rg --app meatgeek-v2-dev-appinsights"*)
    [ "$(knob ai_fails)" = yes ] && exit 1
    # ai_bad: every query sees that many failures. ai_bad_polls: the first N
    # queries after the start each log a failure at that time, and a query counts
    # the failures since its datetime(...), as App Insights would.
    if [ -f "$S/started" ] && [ "$(knob ai_bad_polls || echo 0)" -gt 0 ]; then
      echo $(( $(knob ai_bad_polls) - 1 )) > "$S/ai_bad_polls"
      iso "$(cat "$PROOF_FAKE_CLOCK")" >> "$S/bad_times"
    fi
    all="$*"; since="${all#*datetime(}"; since="${since%%)*}"
    late=0
    if [ -f "$S/bad_times" ]; then
      while read -r t; do [[ "$t" < "$since" ]] || late=$((late + 1)); done < "$S/bad_times"
    fi
    printf 'instance-1\t%s\t4\n' "$(( $(knob ai_bad || echo 0) + late ))" ;;
  *) echo "OTHER $*" >> "$S/log" ;;
esac
EOF
cat > "$BIN/curl" <<'EOF'
#!/usr/bin/env bash
S="$FAKE_STATE"
# 401 unless the request carries the proof's bearer token header file.
auth=""
while [ $# -gt 0 ]; do
  case "$1" in -H) case "$2" in @*) auth="$(cat "${2#@}")" ;; esac; shift ;; esac
  shift
done
case "$auth" in "Authorization: Bearer eyJ"*) ;; *) printf 401; exit 0 ;; esac
if [ "$(cat "$S/endpoint")" = "https://meatgeek-unreachable.documents.azure.com:443/" ]; then
  [ -f "$S/broken_at" ] || cat "$PROOF_FAKE_CLOCK" > "$S/broken_at"
  printf 500
else
  printf 200
fi
EOF
chmod +x "$BIN/az" "$BIN/curl"

run_api() { # [args...]; knobs written to $S before
  echo 1796000000 > "$T/clock"
  OUT="$(PATH="$BIN:$PATH" FAKE_STATE="$S" PROOF_FAKE_CLOCK="$T/clock" bash "$DIR/api-success.sh" "$@" 2>"$T/err")"
  RC=$?
}
reset_state() { rm -rf "$S"; mkdir -p "$S"; echo "$GOOD" > "$S/endpoint"; : > "$S/log"; }
mutations() { tr '\n' ' ' < "$S/log" | sed 's/ $//'; }
RESTORED="SET ${BADEP} SET ${GOOD} STOP START"

reset_state; run_api --dry-run
if [ "$RC" -eq 0 ] && [ ! -s "$S/log" ] && printf '%s' "$OUT" | has -F "PASS 433.11 api-success alert: dry run: preflight passed"; then
  ok "--dry-run runs the preflight, changes nothing and prints PASS"
else bad "--dry-run: rc=${RC} log=$(mutations) out=${OUT} err=$(tail -5 "$T/err")"; fi

reset_state; run_api
if [ "$RC" -eq 0 ] && [ "$(mutations)" = "$RESTORED" ] \
   && printf '%s' "$OUT" | has -E '^PASS 433\.11 api-success alert: first failure [0-9TZ:-]+ \(HTTP 500\), fired [0-9TZ:-]+, resolved [0-9TZ:-]+$'; then
  ok "the whole proof: breaks, sees 5xx, sees Fired, restores (set back, stop, start), sees Resolved, prints PASS with the three times"
else bad "whole proof: rc=${RC} log=$(mutations) out=${OUT} err=$(tail -8 "$T/err")"; fi
printf '%s' "$OUT" | has -F "fired 2020" && bad "an alert from before the run must be ignored" || ok "an alert that started before the break is ignored"
has -E '/(tmp|var)/.*auth-header' "$T/err" && bad "the token file path must not be logged" || ok "no token or token file in the log"

reset_state; echo never > "$S/fire_after"; run_api
if [ "$RC" -ne 0 ] && [ "$(mutations)" = "$RESTORED" ] && printf '%s' "$OUT" | has -F "FAIL 433.11 api-success alert: meatgeek-v2-dev-api-success did not fire"; then
  ok "an alert that never fires: FAIL, and the setting is still restored and the app stopped and started"
else bad "never fires: rc=${RC} log=$(mutations) out=${OUT}"; fi

reset_state; echo "$BADEP" > "$S/set_fails"; run_api
if [ "$RC" -ne 0 ] && [ "$(mutations)" = "SET ${BADEP} SET ${GOOD} STOP START" ] && printf '%s' "$OUT" | has -F "FAIL 433.11"; then
  ok "a break that errors (possibly half-applied) is still restored"
else bad "failed break: rc=${RC} log=$(mutations) out=${OUT}"; fi

reset_state; echo never > "$S/resolve"; run_api
if [ "$RC" -ne 0 ] && [ "$(mutations)" = "$RESTORED" ] && printf '%s' "$OUT" | has -F "but not resolved within"; then
  ok "an alert that never resolves: FAIL after the restore, with the times so far"
else bad "never resolves: rc=${RC} log=$(mutations) out=${OUT}"; fi

reset_state; echo "$GOOD" > "$S/set_fails"; run_api
if [ "$RC" -ne 0 ] && printf '%s' "$OUT" | has -F "the restore FAILED" && has -F "By hand: az functionapp config appsettings set" "$T/err"; then
  ok "a restore that cannot set the endpoint back fails loudly and says how to fix it by hand"
else bad "failed restore: rc=${RC} log=$(mutations) out=${OUT}"; fi

reset_state; echo "" > "$S/host"; run_api
if [ "$RC" -ne 0 ] && [ ! -s "$S/log" ] && [ "$OUT" = "FAIL 433.11 api-success alert: the Function App host is empty" ]; then
  ok "preflight: an empty host stops the proof before anything changes"
else bad "empty host: rc=${RC} log=$(mutations) out=${OUT}"; fi

reset_state; echo "meatgeek-v2-dev-func-abc.example.com" > "$S/host"; run_api
[ "$RC" -ne 0 ] && [ ! -s "$S/log" ] && printf '%s' "$OUT" | has -F "host does not look right" \
  && ok "preflight: a host that is not *.azurewebsites.net stops the proof" || bad "bad host: ${OUT}"

reset_state; echo 'meatgeek-v2-dev-a\nmeatgeek-v2-dev-b' > "$S/funcs"; run_api
[ "$RC" -ne 0 ] && [ ! -s "$S/log" ] && printf '%s' "$OUT" | has -F "is more than one value" \
  && ok "preflight: two Function Apps stop the proof" || bad "two apps: ${OUT}"

reset_state; echo "$BADEP" > "$S/endpoint"; run_api
[ "$RC" -ne 0 ] && [ ! -s "$S/log" ] && printf '%s' "$OUT" | has -F "an earlier run may not have restored it" \
  && ok "preflight: an endpoint left broken by an earlier run stops the proof and says how to put it back" \
  || bad "left broken: ${OUT}"

reset_state; echo yes > "$S/ai_fails"; run_api --dry-run
[ "$RC" -ne 0 ] && printf '%s' "$OUT" | has -F "querying meatgeek-v2-dev-appinsights failed" \
  && ok "preflight: no access to App Insights stops the proof (the restore could not judge health)" \
  || bad "App Insights preflight: ${OUT}"

reset_state; echo yes > "$S/alerts_fail"; run_api --dry-run
[ "$RC" -ne 0 ] && [ ! -s "$S/log" ] && printf '%s' "$OUT" | has -F "reading meatgeek-v2-dev-api-success's alerts (Microsoft.AlertsManagement) failed" \
  && ok "preflight: no read access to the alert state stops the proof before any change" \
  || bad "alert state preflight: rc=${RC} log=$(mutations) out=${OUT}"

reset_state; echo yes > "$S/old_open"; run_api
[ "$RC" -ne 0 ] && [ ! -s "$S/log" ] && printf '%s' "$OUT" | has -F "meatgeek-v2-dev-api-success is already Fired (since 2020-01-01T00:00:00Z)" \
  && ok "preflight: an alert of the rule still Fired from before stops the proof before any change (it would not fire again)" \
  || bad "already fired: rc=${RC} log=$(mutations) out=${OUT}"

# A restore step that fails once (az's profile rewritten by the background
# sign-in) is tried again, and the proof still passes.
reset_state; echo "$GOOD" > "$S/set_fails_once"; run_api
if [ "$RC" -eq 0 ] && [ "$(mutations)" = "SET ${BADEP} SET ${GOOD} SET ${GOOD} STOP START" ] && printf '%s' "$OUT" | has -F "PASS 433.11"; then
  ok "a restore step that fails once is tried again"
else bad "retry: rc=${RC} log=$(mutations) out=${OUT} err=$(tail -5 "$T/err")"; fi

# Failures logged just after the start do not count once they leave the
# 3-minute window: the restore waits them out and passes.
reset_state; echo 4 > "$S/ai_bad_polls"; run_api
if [ "$RC" -eq 0 ] && [ "$(mutations)" = "$RESTORED" ] && has -F "instance-1 had 1 bad" "$T/err" && printf '%s' "$OUT" | has -F "PASS 433.11"; then
  ok "a failure just after the start keeps the restore waiting only until 3 quiet minutes have passed"
else bad "early failures after the start: rc=${RC} out=${OUT} err=$(tail -5 "$T/err")"; fi

# --restore: after a run killed mid-way, put the dev account's endpoint back,
# stop and start, wait until healthy. Nothing else.
reset_state; echo "$BADEP" > "$S/endpoint"; run_api --restore
if [ "$RC" -eq 0 ] && [ "$(mutations)" = "SET ${GOOD} STOP START" ] && [ "$(cat "$S/endpoint")" = "$GOOD" ] \
   && printf '%s' "$OUT" | has -F "PASS 433.11 api-success alert: put back"; then
  ok "--restore puts the endpoint back, stops and starts the app and waits until healthy"
else bad "--restore: rc=${RC} log=$(mutations) out=${OUT} err=$(tail -5 "$T/err")"; fi

# --restore without a token still puts the setting back and restarts the app;
# it cannot see 200s, so it reports FAIL.
reset_state; echo "$BADEP" > "$S/endpoint"; echo yes > "$S/token_fails"; run_api --restore
if [ "$RC" -ne 0 ] && [ "$(mutations)" = "SET ${GOOD} STOP START" ] && [ "$(cat "$S/endpoint")" = "$GOOD" ] \
   && printf '%s' "$OUT" | has -F "FAIL 433.11"; then
  ok "--restore without a token still puts the endpoint back, stops and starts the app, then reports FAIL"
else bad "--restore without a token: rc=${RC} log=$(mutations) out=${OUT} err=$(tail -5 "$T/err")"; fi

# An instance still reporting ENOTFOUND or 5xx keeps the restore waiting: here it
# never stops, so the restore gives up and the proof fails loudly.
reset_state; echo 2 > "$S/ai_bad"; run_api
if [ "$RC" -ne 0 ] && printf '%s' "$OUT" | has -F "the restore FAILED" && has -F "instance-1 had 2 bad" "$T/err"; then
  ok "an instance still failing after the start keeps dev unhealthy: the restore fails and names the instance"
else bad "bad instance: rc=${RC} out=${OUT}"; fi

# --- rum-output-key.sh (433.16, #682) -------------------------------------------------

RBIN="$T/rbin"; R="$T/rstate"
mkdir -p "$RBIN"
RUM_KEY="0a1b2c3d-1111-2222-3333-444455556666"
API_KEY="9f8e7d6c-aaaa-bbbb-cccc-ddddeeeeffff"
# The fake az. Every call goes to $R/calls; knobs in $R/*: rum_key (the RUM
# resource's key, "missing" for ResourceNotFound), state (the blob's content,
# "fails" for a download that is refused).
cat > "$RBIN/az" <<'EOF'
#!/usr/bin/env bash
R="$FAKE_STATE"
echo "$*" >> "$R/calls"
knob() { cat "$R/$1" 2>/dev/null; }
case "$*" in
  "account show --query id -o tsv") echo "11111111-1111-1111-1111-111111111111" ;;
  "resource show -g meatgeek-v2-dev-rg -n meatgeek-v2-dev-web-rum --resource-type Microsoft.Insights/components --query properties.InstrumentationKey -o tsv")
    [ "$(knob rum_key)" = missing ] && { echo "(ResourceNotFound)" >&2; exit 3; }
    knob rum_key ;;
  "storage blob download --auth-mode login --account-name meatgeekv2tf"*" --container-name tfstate-dev --name meatgeek-v2/dev.tfstate --file "*" -o none")
    [ "$(knob state)" = fails ] && { echo "(AuthorizationPermissionMismatch)" >&2; exit 1; }
    all="$*"; f="${all#*--file }"; f="${f%% -o none}"
    knob state > "$f" ;;
  *) echo "OTHER $*" >> "$R/calls"; exit 1 ;;
esac
EOF
chmod +x "$RBIN/az"

rum_state() { # the connection string as the output's value, or "null"
  local v="$1"
  [ "$v" = null ] || v="\"$v\""
  printf '{"version":4,"outputs":{"function_app_name":{"value":"meatgeek-v2-dev-func-abc","type":"string"},"browser_rum_connection_string":{"value":%s,"type":"string","sensitive":true}}}\n' "$v"
}
rum_conn() { printf 'InstrumentationKey=%s;IngestionEndpoint=https://westus2-2.in.applicationinsights.azure.com/;ApplicationId=abc' "$1"; }
reset_rum() {
  rm -rf "$R"; mkdir -p "$R"; : > "$R/calls"
  echo "$RUM_KEY" > "$R/rum_key"
  rum_state "$(rum_conn "$RUM_KEY")" > "$R/state"
}
run_rum() {
  echo 1796000000 > "$T/clock"
  OUT="$(PATH="$RBIN:$PATH" FAKE_STATE="$R" PROOF_FAKE_CLOCK="$T/clock" TMPDIR="$T/rtmp" bash "$DIR/rum-output-key.sh" "$@" 2>"$T/err")"
  RC=$?
}
mkdir -p "$T/rtmp"
only_reads() { ! grep -Ev '^(account show|resource show|storage blob download) ' "$R/calls" >/dev/null; }

reset_rum; run_rum
if [ "$RC" -eq 0 ] && only_reads \
   && [ "$OUT" = "PASS 433.16 browser_rum_connection_string carries the RUM resource's own key: browser_rum_connection_string in dev state (meatgeekv2tf$(printf '%s' 11111111-1111-1111-1111-111111111111 | { sha1sum 2>/dev/null || shasum -a 1; } | cut -c1-12)/tfstate-dev/meatgeek-v2/dev.tfstate) carries InstrumentationKey=${RUM_KEY}, and meatgeek-v2-dev-web-rum's own key is ${RUM_KEY}" ]; then
  ok "433.16: the output's key is the RUM resource's: PASS with both keys, and only reads"
else bad "433.16 pass: rc=${RC} out=${OUT} calls=$(cat "$R/calls") err=$(tail -5 "$T/err")"; fi
[ -z "$(ls -A "$T/rtmp")" ] && ok "433.16: the downloaded state does not outlive the proof" \
  || bad "433.16: left behind: $(ls -R "$T/rtmp")"

reset_rum; rum_state "$(rum_conn "$API_KEY")" > "$R/state"; run_rum
if [ "$RC" -ne 0 ] && [ "$OUT" = "FAIL 433.16 browser_rum_connection_string carries the RUM resource's own key: browser_rum_connection_string carries InstrumentationKey=${API_KEY}, but meatgeek-v2-dev-web-rum's key is ${RUM_KEY}" ]; then
  ok "433.16: an output carrying another resource's key: FAIL naming both keys"
else bad "433.16 mismatch: rc=${RC} out=${OUT}"; fi

reset_rum; printf 'ABCDEF00-1111-2222-3333-444455556666\n' > "$R/rum_key"; rum_state "$(rum_conn abcdef00-1111-2222-3333-444455556666)" > "$R/state"; run_rum
[ "$RC" -eq 0 ] && printf '%s' "$OUT" | has -F "PASS 433.16" \
  && ok "433.16: the same GUID in another case is the same key" || bad "433.16 case: rc=${RC} out=${OUT}"

reset_rum; rum_state null > "$R/state"; run_rum
[ "$RC" -ne 0 ] && printf '%s' "$OUT" | has -F "dev state has no browser_rum_connection_string output" \
  && ok "433.16: a null output (browser_rum_enabled false) is a FAIL that says so" || bad "433.16 null output: rc=${RC} out=${OUT}"

reset_rum; rum_state "$(rum_conn "$RUM_KEY");InstrumentationKey=${API_KEY}" > "$R/state"; run_rum
[ "$RC" -ne 0 ] && printf '%s' "$OUT" | has -F "the InstrumentationKey in browser_rum_connection_string is more than one value" \
  && ok "433.16: an output carrying two keys is a FAIL" || bad "433.16 two keys: rc=${RC} out=${OUT}"

reset_rum; rum_state "IngestionEndpoint=https://westus2-2.in.applicationinsights.azure.com/" > "$R/state"; run_rum
[ "$RC" -ne 0 ] && printf '%s' "$OUT" | has -F "the InstrumentationKey in browser_rum_connection_string is empty" \
  && ok "433.16: an output with no InstrumentationKey is a FAIL" || bad "433.16 no key: rc=${RC} out=${OUT}"

reset_rum; echo fails > "$R/state"; run_rum
[ "$RC" -ne 0 ] && printf '%s' "$OUT" | has -F "does this caller hold Storage Blob Data Reader on tfstate-dev" \
  && ok "433.16: a refused state download names the role it needs" || bad "433.16 refused download: rc=${RC} out=${OUT}"

reset_rum; echo '<Error>not a state file</Error>' > "$R/state"; run_rum
[ "$RC" -ne 0 ] && printf '%s' "$OUT" | has -F "dev state is not JSON" && [ -z "$(ls -A "$T/rtmp")" ] \
  && ok "433.16: a state blob that is not JSON is a FAIL, and the download is still removed" \
  || bad "433.16 not JSON: rc=${RC} out=${OUT} left=$(ls -A "$T/rtmp")"

reset_rum; echo missing > "$R/rum_key"; run_rum
if [ "$RC" -ne 0 ] && ! grep -q '^storage blob download' "$R/calls" \
   && printf '%s' "$OUT" | has -F "dev has not been applied with browser_rum_enabled"; then
  ok "433.16: preflight: a missing RUM resource stops before reading state"
else bad "433.16 missing RUM: rc=${RC} out=${OUT} calls=$(cat "$R/calls")"; fi

reset_rum; echo "not-a-guid" > "$R/rum_key"; run_rum
[ "$RC" -ne 0 ] && ! grep -q '^storage blob download' "$R/calls" \
  && printf '%s' "$OUT" | has -F "meatgeek-v2-dev-web-rum's instrumentation key does not look right" \
  && ok "433.16: preflight: a bad key from the resource stops before reading state" || bad "433.16 bad resource key: rc=${RC} out=${OUT}"

reset_rum; run_rum --dry-run
if [ "$RC" -eq 0 ] && only_reads && ! grep -q '^storage blob download' "$R/calls" \
   && printf '%s' "$OUT" | has -F "PASS 433.16 browser_rum_connection_string carries the RUM resource's own key: dry run: preflight passed, nothing changed"; then
  ok "433.16: --dry-run runs the preflight only and changes nothing"
else bad "433.16 dry run: rc=${RC} out=${OUT} calls=$(cat "$R/calls")"; fi

reset_rum; PROOF_PENDING_FILE="$T/rpending"; export PROOF_PENDING_FILE; run_rum; unset PROOF_PENDING_FILE
[ "$RC" -eq 0 ] && [ ! -e "$T/rpending" ] \
  && ok "433.16: a read-only proof leaves no pending file, so proof.yml's Put dev back does nothing" \
  || bad "433.16 pending file: rc=${RC} exists=$([ -e "$T/rpending" ] && echo yes || echo no)"

reset_rum; run_rum --restore
if [ "$RC" -eq 0 ] && [ ! -s "$R/calls" ] && printf '%s' "$OUT" | has -F "PASS 433.16 browser_rum_connection_string carries the RUM resource's own key: nothing to put back"; then
  ok "433.16: --restore works on its own: nothing to put back, no az call"
else bad "433.16 --restore: rc=${RC} out=${OUT} calls=$(cat "$R/calls")"; fi

# --- activity-updates.sh (433.12, #683) ------------------------------------------------

ABIN="$T/abin"; A="$T/astate"
mkdir -p "$ABIN"
APNS_KEY="ABCDE12345"
# The fake az. State: $A/key (APNS_KEY_ID), $A/log (mutating calls), knobs in $A/*.
cat > "$ABIN/az" <<'EOF'
#!/usr/bin/env bash
A="$FAKE_STATE"
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ; }
knob() { cat "$A/$1" 2>/dev/null; }
case "$*" in
  "account show --query id -o tsv") echo "11111111-1111-1111-1111-111111111111" ;;
  "account show --query user.type -o tsv") echo "servicePrincipal" ;;
  "account get-access-token"*) [ "$(knob token_fails)" = yes ] && exit 1; printf 'eyJ%0200d\n' 0 ;;
  "functionapp list"*) echo meatgeek-v2-dev-func-abc ;;
  "resource show -g meatgeek-v2-dev-rg -n meatgeek-v2-dev-func-abc --resource-type Microsoft.Web/sites"*)
    echo "meatgeek-v2-dev-func-abc.azurewebsites.net" ;;
  "resource show -g meatgeek-v2-dev-rg -n meatgeek-v2-dev-lock-screen-activity-updates"*)
    echo "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/meatgeek-v2-dev-rg/providers/microsoft.insights/scheduledqueryrules/meatgeek-v2-dev-lock-screen-activity-updates" ;;
  "resource show --ids"*) echo true ;;
  "iot dps list"*) knob scope || echo "0ne00ABCDEF" ;;
  "functionapp config appsettings list"*) cat "$A/key" ;;
  "functionapp config appsettings set"*)
    all="$*"; v="${all#*APNS_KEY_ID=}"; v="${v%% *}"
    echo "SET $v" >> "$A/log"
    [ "$(knob set_fails)" = "$v" ] && exit 1
    # A call killed at its time limit: proof_call reads 124 as "timed out".
    [ "$(knob set_hangs)" = "$v" ] && exit 124
    echo "$v" > "$A/key"
    if [ "$v" = WRONGKEY00 ]; then cat "$PROOF_FAKE_CLOCK" > "$A/broken_at"; elif [ -f "$A/broken_at" ]; then : > "$A/fixed"; fi
    echo APNS_KEY_ID ;;
  "rest --method get --url https://management.azure.com/"*)
    [ "$(knob alerts_fail)" = yes ] && exit 1
    # An alert from before this run, which must be ignored (or still Fired: old_open).
    if [ "$(knob old_open)" = yes ]; then printf 'Fired\t2020-01-01T00:00:00Z\tNone\n'
    else printf 'Resolved\t2020-01-01T00:00:00Z\t2020-01-01T00:30:00Z\n'; fi
    [ -f "$A/broken_at" ] || exit 0
    n=$(( $(knob polls || echo 0) + 1 )); echo "$n" > "$A/polls"
    [ "$(knob fire)" = never ] && exit 0
    [ "$n" -ge 2 ] || exit 0
    start="$(iso "$(( $(cat "$A/broken_at") + 60 ))")"
    if [ -f "$A/fixed" ] && [ "$(knob resolve)" != never ]; then
      printf 'Resolved\t%s\t%s\n' "$start" "$(iso "$(cat "$PROOF_FAKE_CLOCK")")"
    else
      printf 'Fired\t%s\tNone\n' "$start"
    fi ;;
  "monitor app-insights query -g meatgeek-v2-dev-rg --app meatgeek-v2-dev-appinsights"*)
    [ "$(knob ai_fails)" = yes ] && exit 1
    # <accepted> <rejected> Live Activity broadcasts: refused while the key is wrong.
    if [ "$(cat "$A/key")" = WRONGKEY00 ]; then printf '0\t3\n'
    elif [ "$(knob never_accepted)" = yes ]; then printf '0\t0\n'
    else printf '4\t0\n'; fi ;;
  *) echo "OTHER $*" >> "$A/log" ;;
esac
EOF
# The fake dev API (the routes in libs/api-specs: GET /devices/{id}, POST
# /devices/claim, GET /cooks?deviceId&status=active, POST /cooks, POST
# /cooks/{id}/stop), 401 without the bearer header. State: $A/claimed, $A/active
# (active Cook ids).
cat > "$ABIN/curl" <<'EOF'
#!/usr/bin/env bash
A="$FAKE_STATE"
method=GET out=/dev/stdout data="" auth="" url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X) method="$2"; shift ;;
    -o) out="$2"; shift ;;
    --data) data="$2"; shift ;;
    -H) case "$2" in @*) auth="$(cat "${2#@}")" ;; esac; shift ;;
    --max-time|-w) shift ;;
    https://*) url="$1" ;;
  esac
  shift
done
case "$auth" in "Authorization: Bearer eyJ"*) ;; *) printf 401; exit 0 ;; esac
path="${url#https://meatgeek-v2-dev-func-abc.azurewebsites.net/api}"
touch "$A/active"
case "$method $path" in
  "GET /devices/proof-sim-1") [ -f "$A/claimed" ] && { echo '{"id":"proof-sim-1"}' > "$out"; printf 200; } || printf 404 ;;
  "POST /devices/claim")
    echo "CLAIM $(printf '%s' "$data" | jq -r '.deviceId + " " + .claimCode')" >> "$A/log"
    : > "$A/claimed"; echo '{}' > "$out"; printf 201 ;;
  "GET /cooks?deviceId=proof-sim-1&status=active"*)
    jq -Rn '{cooks: [inputs | select(length > 0) | {id: .}], hasMore: false}' < "$A/active" > "$out"; printf 200 ;;
  "POST /cooks")
    # One active Cook per Device: 409 COOK_ALREADY_ACTIVE, as the API answers.
    if [ -s "$A/active" ]; then
      printf '{"code":"COOK_ALREADY_ACTIVE","activeCookId":"%s"}' "$(head -n 1 "$A/active")" > "$out"; printf 409; exit 0
    fi
    id="$(printf '%s' "$data" | jq -r .id)"
    echo "START $(printf '%s' "$data" | jq -r '.deviceId + " " + .name')" >> "$A/log"
    echo "$id" >> "$A/active"; printf '{"id":"%s"}' "$id" > "$out"; printf 201 ;;
  "POST /cooks/"*"/stop")
    id="${path#/cooks/}"; id="${id%/stop}"
    echo "STOP" >> "$A/log"; echo "$id" >> "$A/stopped"
    grep -vx "$id" "$A/active" > "$A/active.new"; mv "$A/active.new" "$A/active"
    echo '{}' > "$out"; printf 200 ;;
  *) echo "OTHER-API $method $path" >> "$A/log"; printf 404 ;;
esac
EOF
# The fake simdevice: sending Readings, it prints its twin (the active Cook)
# and then waits until it is stopped, like the real one between Readings.
cat > "$ABIN/simdevice" <<'EOF'
#!/usr/bin/env bash
A="$FAKE_STATE"
case "$*" in
  "identity init"*) echo "-----BEGIN CERTIFICATE-----" ;;
  "claim-code"*) echo '{"deviceId":"proof-sim-1","state":"unclaimed","claimCode":"ABCD-EFGH-JKLM","expiresAt":"x"}' ;;
  "--twin --count 0") echo '{"event":"twin","desired":{"activeCookId":null}}' ;;
  "--twin --count 300 --interval 30s")
    [ "$MEATGEEK_DEVICE_ID" = proof-sim-1 ] && [ "$MEATGEEK_DPS_ID_SCOPE" = 0ne00ABCDEF ] || exit 3
    echo "SIM" >> "$A/log"; echo "$$" > "$A/simpid"
    cook="$(head -n 1 "$A/active")"
    [ "$(cat "$A/twin_cook" 2>/dev/null)" = other ] && cook="11111111-2222-3333-4444-555555555555"
    printf '{"event":"twin","desired":{"activeCookId":"%s"}}\n' "$cook"
    [ "$(cat "$A/sim_exits" 2>/dev/null)" = yes ] && exit 1
    # Its command line stays simdevice's, which the restore checks before a kill.
    exec -a "simdevice --twin --count 300 --interval 30s" tail -f /dev/null ;;
  *) echo "OTHER-SIM $*" >> "$A/log"; exit 2 ;;
esac
EOF
printf '#!/usr/bin/env bash\necho "ENROL $*" | sed "s/--certificate [^ ]*/--certificate PEM/" >> "$FAKE_STATE/log"\necho "enrolled proof-sim-1"\n' > "$ABIN/enrol"
chmod +x "$ABIN/az" "$ABIN/curl" "$ABIN/simdevice" "$ABIN/enrol"

reset_act() { rm -rf "$A" "$T/asave"; mkdir -p "$A"; echo "$APNS_KEY" > "$A/key"; : > "$A/log"; : > "$A/active"; }
run_act() {
  echo 1796000000 > "$T/clock"
  OUT="$(PATH="$ABIN:$PATH" FAKE_STATE="$A" PROOF_FAKE_CLOCK="$T/clock" PROOF_SAVE_DIR="$T/asave" \
    SIMDEVICE="$ABIN/simdevice" ENROL_DEVICE="$ABIN/enrol" bash "$DIR/activity-updates.sh" "$@" 2>"$T/err")"
  RC=$?
  # A fake simdevice the proof failed to stop must not outlive the test.
  [ ! -f "$A/simpid" ] || kill "$(cat "$A/simpid")" 2>/dev/null || true
}
amut() { sed 's/^ENROL .*/ENROL/' "$A/log" | tr '\n' ' ' | sed 's/ $//'; }
sim_stopped() { [ ! -e "$T/asave/433.12-simdevice-pid" ] && has -F "stopped simdevice (pid $(cat "$A/simpid"))" "$T/err"; }
SETUP="ENROL CLAIM proof-sim-1 ABCD-EFGH-JKLM START proof-sim-1 Proof 433.12 SIM"

reset_act; run_act --dry-run
if [ "$RC" -eq 0 ] && [ ! -s "$A/log" ] && [ ! -e "$T/asave" ] \
   && printf '%s' "$OUT" | has -F "PASS 433.12 lock-screen-activity-updates alert: dry run: preflight passed, nothing changed"; then
  ok "433.12: --dry-run runs the preflight, changes nothing and prints PASS"
else bad "433.12 dry run: rc=${RC} log=$(amut) out=${OUT} err=$(tail -5 "$T/err")"; fi

reset_act; run_act
if [ "$RC" -eq 0 ] && [ "$(amut)" = "${SETUP} SET WRONGKEY00 SET ${APNS_KEY} STOP" ] \
   && [ "$(cat "$A/key")" = "$APNS_KEY" ] && [ ! -s "$A/active" ] && [ "$(cat "$A/stopped")" = "$(sed -n 's/.*started Cook \([0-9a-f-]*\) .*/\1/p' "$T/err")" ] \
   && [ ! -e "$T/asave/433.12-apns-key-id" ] && sim_stopped \
   && printf '%s' "$OUT" | has -E '^PASS 433\.12 lock-screen-activity-updates alert: Cook [0-9a-f-]{36}: Apple accepted 4 updates, key wrong [0-9TZ:-]+, refused 3, fired [0-9TZ:-]+, key back [0-9TZ:-]+, accepted 4, resolved [0-9TZ:-]+$'; then
  ok "433.12: the whole proof: claims, starts a Cook and Readings, breaks the key, sees Fired, puts it back, sees Resolved, stops the Cook and simdevice, prints PASS"
else bad "433.12 whole proof: rc=${RC} log=$(amut) key=$(cat "$A/key") active=$(cat "$A/active") out=${OUT} err=$(tail -8 "$T/err")"; fi
has -F "$APNS_KEY" "$T/err" || printf '%s' "$OUT" | has -F "$APNS_KEY" \
  && bad "433.12: the APNs key id must never be logged" || ok "433.12: the APNs key id is never logged"
printf '%s' "$OUT" | has -F "fired 2020" && bad "433.12: an alert from before the run must be ignored" || ok "433.12: an alert that started before the break is ignored"

reset_act; : > "$A/claimed"; run_act
[ "$RC" -eq 0 ] && [ "$(amut)" = "ENROL START proof-sim-1 Proof 433.12 SIM SET WRONGKEY00 SET ${APNS_KEY} STOP" ] \
  && ok "433.12: a Device the caller already claimed is not claimed again" || bad "433.12 claimed: rc=${RC} log=$(amut)"

reset_act; : > "$A/claimed"; echo "aaaaaaaa-0000-0000-0000-000000000000" > "$A/active"; run_act
[ "$RC" -eq 0 ] && [ "$(amut)" = "ENROL STOP START proof-sim-1 Proof 433.12 SIM SET WRONGKEY00 SET ${APNS_KEY} STOP" ] \
  && ok "433.12: a Cook left on the Device by an earlier run is stopped before the new one starts" || bad "433.12 leftover cook: rc=${RC} log=$(amut)"

reset_act; echo never > "$A/fire"; run_act
if [ "$RC" -ne 0 ] && [ "$(amut)" = "${SETUP} SET WRONGKEY00 SET ${APNS_KEY} STOP" ] && [ "$(cat "$A/key")" = "$APNS_KEY" ] && sim_stopped \
   && printf '%s' "$OUT" | has -F "FAIL 433.12 lock-screen-activity-updates alert: meatgeek-v2-dev-lock-screen-activity-updates did not fire"; then
  ok "433.12: an alert that never fires: FAIL, and the key is put back, the Cook and simdevice stopped"
else bad "433.12 never fires: rc=${RC} log=$(amut) out=${OUT}"; fi

reset_act; echo WRONGKEY00 > "$A/set_fails"; run_act
if [ "$RC" -ne 0 ] && [ "$(amut)" = "${SETUP} SET WRONGKEY00 SET WRONGKEY00 STOP" ] && [ "$(cat "$A/key")" = "$APNS_KEY" ] && [ ! -s "$A/active" ] \
   && printf '%s' "$OUT" | has -F "FAIL 433.12 lock-screen-activity-updates alert: setting APNS_KEY_ID to WRONGKEY00 failed"; then
  ok "433.12: a failure midway (the break errors, twice) still restores: the Cook is stopped, the key left as it was"
else bad "433.12 failed break: rc=${RC} log=$(amut) out=${OUT}"; fi

reset_act; echo "$APNS_KEY" > "$A/set_hangs"; run_act
if [ "$RC" -ne 0 ] && [ "$(cat "$A/key")" = WRONGKEY00 ] && [ ! -s "$A/active" ] && sim_stopped \
   && has -F "timed out after 120s: az functionapp config appsettings set -g meatgeek-v2-dev-rg -n meatgeek-v2-dev-func-abc --settings APNS_KEY_ID=<hidden>" "$T/err" \
   && ! has -F "$APNS_KEY" "$T/err" && ! printf '%s' "$OUT" | has -F "$APNS_KEY" && has -F "By hand:" "$T/err"; then
  ok "433.12: putting the key back timing out: FAIL with the by-hand command, the Cook stopped, and the key id still never logged"
else bad "433.12 key back times out: rc=${RC} log=$(amut) out=${OUT} err=$(tail -8 "$T/err")"; fi

reset_act; echo never > "$A/resolve"; run_act
if [ "$RC" -ne 0 ] && [ "$(amut)" = "${SETUP} SET WRONGKEY00 SET ${APNS_KEY} STOP" ] && printf '%s' "$OUT" | has -F "but not resolved with accepted updates"; then
  ok "433.12: an alert that never resolves: FAIL after the key is back, and the Cook is still stopped"
else bad "433.12 never resolves: rc=${RC} log=$(amut) out=${OUT}"; fi

reset_act; echo yes > "$A/never_accepted"; run_act
if [ "$RC" -ne 0 ] && [ "$(amut)" = "${SETUP} STOP" ] && [ ! -s "$A/active" ] && printf '%s' "$OUT" | has -F "Apple accepted no Live Activity update"; then
  ok "433.12: Apple accepting nothing before the break stops the proof before the key is touched; the Cook is stopped"
else bad "433.12 never accepted: rc=${RC} log=$(amut) out=${OUT}"; fi

reset_act; echo other > "$A/twin_cook"; run_act
if [ "$RC" -ne 0 ] && [ "$(amut)" = "${SETUP} STOP" ] && printf '%s' "$OUT" | has -F "the Device was not told about the Cook"; then
  ok "433.12: a twin without the new Cook stops the proof before the break"
else bad "433.12 twin: rc=${RC} log=$(amut) out=${OUT}"; fi

reset_act; echo yes > "$A/sim_exits"; run_act
if [ "$RC" -ne 0 ] && [ "$(cat "$A/key")" = "$APNS_KEY" ] && [ ! -s "$A/active" ] && printf '%s' "$OUT" | has -F "simdevice stopped sending Readings"; then
  ok "433.12: simdevice stopping midway fails the proof and still restores"
else bad "433.12 sim exits: rc=${RC} log=$(amut) out=${OUT}"; fi

reset_act; echo "abc" > "$A/key"; run_act
[ "$RC" -ne 0 ] && [ ! -s "$A/log" ] && printf '%s' "$OUT" | has -F "APNS_KEY_ID does not look right" \
  && ok "433.12: preflight: a key id of the wrong shape stops the proof before any change" || bad "433.12 bad key: rc=${RC} log=$(amut) out=${OUT}"

reset_act; echo WRONGKEY00 > "$A/key"; run_act
[ "$RC" -ne 0 ] && [ ! -s "$A/log" ] && printf '%s' "$OUT" | has -F "APNS_KEY_ID is WRONGKEY00: an earlier run did not put it back" \
  && ok "433.12: preflight: a key left wrong by an earlier run stops the proof and says how to put it back" || bad "433.12 left wrong: ${OUT}"

reset_act; echo "" > "$A/scope"; run_act
[ "$RC" -ne 0 ] && [ ! -s "$A/log" ] && [ "$OUT" = "FAIL 433.12 lock-screen-activity-updates alert: the DPS ID scope is empty" ] \
  && ok "433.12: preflight: an empty DPS ID scope stops the proof before any change" || bad "433.12 empty scope: ${OUT}"

reset_act; echo yes > "$A/old_open"; run_act
[ "$RC" -ne 0 ] && [ ! -s "$A/log" ] && printf '%s' "$OUT" | has -F "is already Fired (since 2020-01-01T00:00:00Z)" \
  && ok "433.12: preflight: an alert of the rule still Fired stops the proof before any change" || bad "433.12 already fired: ${OUT}"

reset_act; echo yes > "$A/ai_fails"; run_act --dry-run
[ "$RC" -ne 0 ] && printf '%s' "$OUT" | has -F "querying meatgeek-v2-dev-appinsights failed" \
  && ok "433.12: preflight: no access to App Insights stops the proof" || bad "433.12 App Insights preflight: ${OUT}"

reset_act; mkdir -p "$T/asave"; echo "$APNS_KEY" > "$T/asave/433.12-apns-key-id"; run_act
[ "$RC" -ne 0 ] && [ ! -s "$A/log" ] && printf '%s' "$OUT" | has -F "from an earlier run that did not put it back: run" \
  && ok "433.12: preflight: a key saved by an earlier run that did not restore stops the proof" || bad "433.12 saved key: ${OUT}"

# --restore on its own: the key from the saved file, the Cooks stopped.
reset_act; echo WRONGKEY00 > "$A/key"; mkdir -p "$T/asave"; echo "$APNS_KEY" > "$T/asave/433.12-apns-key-id"
: > "$A/claimed"; echo "aaaaaaaa-0000-0000-0000-000000000000" > "$A/active"; run_act --restore
if [ "$RC" -eq 0 ] && [ "$(amut)" = "SET ${APNS_KEY} STOP" ] && [ "$(cat "$A/key")" = "$APNS_KEY" ] && [ ! -s "$A/active" ] \
   && [ ! -e "$T/asave/433.12-apns-key-id" ] && printf '%s' "$OUT" | has -F "PASS 433.12 lock-screen-activity-updates alert: put back"; then
  ok "433.12: --restore puts the saved key back and stops the Cooks on the Device"
else bad "433.12 --restore: rc=${RC} log=$(amut) out=${OUT} err=$(tail -5 "$T/err")"; fi

reset_act; run_act --restore
[ "$RC" -eq 0 ] && [ ! -s "$A/log" ] && printf '%s' "$OUT" | has -F "PASS 433.12" \
  && ok "433.12: --restore with nothing to put back changes nothing" || bad "433.12 --restore nothing: rc=${RC} log=$(amut) out=${OUT}"

# A pid file from a run killed long ago whose pid is now another process.
reset_act; mkdir -p "$T/asave"; tail -f /dev/null & other=$!; echo "$other" > "$T/asave/433.12-simdevice-pid"; run_act --restore
if [ "$RC" -eq 0 ] && kill -0 "$other" 2>/dev/null && [ ! -e "$T/asave/433.12-simdevice-pid" ] && has -F "is no longer the proof's simdevice: left alone" "$T/err"; then
  ok "433.12: --restore leaves alone a process that took over simdevice's old pid"
else bad "433.12 --restore stale pid: rc=${RC} out=${OUT} err=$(tail -5 "$T/err")"; fi
kill "$other" 2>/dev/null || true; wait "$other" 2>/dev/null || true

reset_act; echo WRONGKEY00 > "$A/key"; run_act --restore
[ "$RC" -ne 0 ] && [ ! -s "$A/log" ] && printf '%s' "$OUT" | has -F "FAIL 433.12" && has -F "By hand:" "$T/err" \
  && ok "433.12: --restore with the key wrong and nothing saved fails and says how to put it back by hand" || bad "433.12 --restore unsaved: rc=${RC} out=${OUT}"

# oidc-login.sh: a fresh GitHub OIDC token, then az login with it.
OB="$T/obin"; mkdir -p "$OB"
printf '#!/bin/sh\necho "{\\"value\\":\\"${FAKE_OIDC:-}\\"}"\n' > "$OB/curl"
printf '#!/bin/sh\necho "$*" >> "$AZLOG"\n' > "$OB/az"
chmod +x "$OB/curl" "$OB/az"
run_login() { : > "$T/azlog"; OUT="$(PATH="$OB:$PATH" AZLOG="$T/azlog" FAKE_OIDC="$1" ACTIONS_ID_TOKEN_REQUEST_URL="https://x?a=1" ACTIONS_ID_TOKEN_REQUEST_TOKEN=t DEV_PROOF_CLIENT_ID=c AZURE_TENANT_ID=tn AZURE_SUBSCRIPTION_ID=s bash "$DIR/oidc-login.sh" 2>&1)"; RC=$?; }
run_login jwt123
if [ "$RC" -eq 0 ] && has -F "login --service-principal -u c -t tn --federated-token jwt123" "$T/azlog" && has -Fx "account set -s s" "$T/azlog"; then
  ok "oidc-login signs az in with a fresh OIDC token and selects the subscription"
else bad "oidc-login: rc=${RC} out=${OUT} az=$(cat "$T/azlog")"; fi
run_login ""
[ "$RC" -ne 0 ] && [ ! -s "$T/azlog" ] && ok "oidc-login stops when GitHub issues no token" || bad "oidc-login without a token: rc=${RC}"

echo "-----------------------------------------"
echo "passed=$pass failed=$fail"
[ "$fail" -eq 0 ]
