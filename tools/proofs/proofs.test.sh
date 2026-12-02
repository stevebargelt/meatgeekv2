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
if [ "$RC" -ne 0 ] && printf '%s' "$OUT" | has -F "FAIL 9.1 library test: done; but the restore FAILED"; then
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
  "account get-access-token"*) printf 'eyJ%0200d\n' 0 ;;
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
    echo "$v" > "$S/endpoint"; echo "COSMOSDB__accountEndpoint" ;;
  "functionapp stop"*) echo STOP >> "$S/log" ;;
  "functionapp start"*) echo START >> "$S/log"; : > "$S/started" ;;
  "rest --method get --url https://management.azure.com/"*)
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
    fi
    # An alert from before this run, which must be ignored.
    printf 'Fired\t2020-01-01T00:00:00Z\tNone\n' ;;
  "monitor app-insights query -g meatgeek-v2-dev-rg --app meatgeek-v2-dev-appinsights"*)
    [ "$(knob ai_fails)" = yes ] && exit 1
    printf 'instance-1\t%s\t4\n' "$(knob ai_bad || echo 0)" ;;
  *) echo "OTHER $*" >> "$S/log" ;;
esac
EOF
cat > "$BIN/curl" <<'EOF'
#!/usr/bin/env bash
S="$FAKE_STATE"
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

# An instance still reporting ENOTFOUND or 5xx keeps the restore waiting: here it
# never stops, so the restore gives up and the proof fails loudly.
reset_state; echo 2 > "$S/ai_bad"; run_api
if [ "$RC" -ne 0 ] && printf '%s' "$OUT" | has -F "the restore FAILED" && has -F "instance-1 had 2 bad" "$T/err"; then
  ok "an instance still failing after the start keeps dev unhealthy: the restore fails and names the instance"
else bad "bad instance: rc=${RC} out=${OUT}"; fi

echo "-----------------------------------------"
echo "passed=$pass failed=$fail"
[ "$fail" -eq 0 ]
