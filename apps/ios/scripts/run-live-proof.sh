#!/usr/bin/env bash
# HAR-169 (goal HAR-157) — the live iOS proof's runner.
#
# Runs MeatGeekLiveUITests (the `Live` test plan) against dev, in a throwaway
# simulator, while simdevice sends the iOS device's readings:
#
#   1. checks its inputs (below), naming every missing one;
#   2. syncs the device's twin (`simdevice --twin --count 0`), so a device
#      released since its last sync mints a fresh claim code, then reads it
#      (`simdevice claim-code`): `unclaimed` passes the code to the test,
#      `claimed` passes `already-claimed` (an earlier run stopped before it
#      released the device);
#   3. creates an iPhone simulator on the iOS runtime matching Xcode's SDK and
#      boots it (deleted again on exit, so no sign-in or cookie outlives it);
#   4. builds the app and the live tests (`xcodebuild build-for-testing`);
#   5. starts simdevice in the background, sending a reading every 2 s, and
#      waits for its first one;
#   5b. waits up to 3 min for the API the built app calls to answer
#      (api-warm.mjs, #932): `PASS 0. api warm after <s> s`, or
#      `FAIL 0. the API did not answer within 3 min` and exit 3 (exit 2
#      when api-warm refuses the built app's URL or fails itself);
#   6. runs the test plan (`xcodebuild test-without-building -testPlan Live`)
#      with the test's inputs as TEST_RUNNER_MEATGEEK_LIVE_* variables, and
#      meanwhile answers the proof's background step (#879): once the test
#      writes `backgrounded` in the handshake directory, stops the steady
#      sender, sends BURST_COUNT readings with the smoker at BURST_SMOKER °F
#      and writes `sent` (or `failed`, with why). The steady sender stays
#      stopped (#881): the proof's step 7 waits for the live panel to leave
#      Live once no Readings arrive. The names and numbers are also in
#      apps/ios/MeatGeekLiveUITests/BackgroundHandshake.swift. #882: the
#      app (a Debug build, launched by the proof with MEATGEEK_LIVE_TOKEN_FILE)
#      also writes its access token to token.json in the handshake directory,
#      for the proof's own API calls (steps 5.1-5.3); this script never reads
#      it, and the EXIT trap deletes it with the directory;
#      #914: when step 1 failed on Microsoft's side (Microsoft's error on its
#      UPN page, that page never appearing, or, #987, the password or
#      second-factor page never appearing after it; `microsoft_side`), waits past
#      the TOTP window the first attempt ended in and runs the test plan once
#      more; prints `METRIC ios-sign-in-retries 0|1` either way;
#   7. when the test failed, prints the app's request log (#656) as
#      `app-request: ` lines;
#   8. on exit, whatever happened: stops simdevice, says how many readings it
#      sent, deletes the simulator and its own temporary files.
#
# Exits with xcodebuild's status, 3 when the API never answered (5b), or 2
# for a usage or setup problem. Not 1 for the API: xcodebuild exits 1 too.
#
# Inputs, all from the environment (the same names as the web proof's):
#   ACCEPTANCE_USER_UPN, ACCEPTANCE_USER_PASSWORD, ACCEPTANCE_USER_TOTP_SECRET
#       the acceptance user
#   ACCEPTANCE_IOS_DEVICE_ID   the device the proof claims and sends as
#   ACCEPTANCE_IOS_STATE_DIR   its simdevice state dir (its DPS identity)
#   ACCEPTANCE_DPS_ID_SCOPE    the dev DPS's ID scope
#   ACCEPTANCE_SIMDEVICE_BIN   the built simdevice
# Optional:
#   ACCEPTANCE_DPS_ENDPOINT    simdevice's DPS endpoint (its default otherwise)
#   ACCEPTANCE_RUN_ID          names the cook (default: a UTC timestamp)
#   IOS_SIMULATOR              device type (default "iPhone 17")
#   IOS_LIVE_RESULT_BUNDLE     the .xcresult to write (default ./ios-live-proof.xcresult; must not exist)
#   IOS_LIVE_DERIVED_DATA      DerivedData (default under $TMPDIR)
#
# Secrets never reach a command line: the password, TOTP secret and claim code
# go to xcodebuild only as exported TEST_RUNNER_* variables, which it hands to
# the test runner, and the claim code is read from simdevice's output into a
# variable. simdevice itself gets PATH, HOME and its MEATGEEK_* variables only.
# Nothing here prints a secret; simdevice's own output stays in a temporary
# directory, and its stderr is printed only when a simdevice step fails or the
# sender stops before the test ends: the first and the last 5 non-empty lines
# (stderr_lines), each with anything shaped like a claim code masked.
#
# Docs: "Live iOS proof" in docs/development/live-acceptance.md.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
PROJECT="$REPO_ROOT/apps/ios/MeatGeek.xcodeproj"
# Every bound below has a row in "The iOS proof's waits" in
# docs/development/live-acceptance.md.
TWIN_SYNC_TIMEOUT=60s
SEND_INTERVAL=2s
# 900 readings 2 s apart: 30 min, longer than the job's timeout.
SEND_COUNT=900
FIRST_READING_BOUND_S=60
# #879: the burst sent while the app is in the background. Its timestamps
# start at the second it is sent and step 200 ms, so all 5 land within a
# second, with no gap between sends; 150 °F is far below the synthetic smoker.
BURST_COUNT=5
BURST_SMOKER=150
BURST_STEP=200ms
# #891: GET /cooks/{cookId}/chart starts at the first whole minute at or
# after the Device's claimedAt (HAR-136), so a burst stamped in the claim's
# own minute never reaches the stored chart. The claim came before
# `backgrounded`, so the burst waits until this clock is this many seconds
# past the next whole minute (room for it behind the API's, which stamps
# claimedAt): at most 62 s.
BURST_MINUTE_SKEW_S=2
# #914: before the one retry of a step 1 that failed on Microsoft's side, wait
# until this many seconds past the end of the 30 s TOTP window the first
# attempt ended in: at most 32 s.
TOTP_WINDOW_S=30
TOTP_SLACK_S=2

note() { printf 'run-live-proof: %s\n' "$*"; }
fail() { printf 'run-live-proof: %s\n' "$*" >&2; exit 2; }
# simdevice's stderr can quote a claim code; mask anything shaped like one.
# Two passes: each match eats the separator after a code, so /g alone skips a
# second code one character later (`A B` masks A only).
CLAIM_CODE_SED='s/(^|[^0-9A-Za-z-])[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}([^0-9A-Za-z-]|$)/\1[redacted]\2/g'
mask() { sed -E -e "$CLAIM_CODE_SED" -e "$CLAIM_CODE_SED"; }
# #804: why a simdevice step failed. Its first stderr line is routine
# (`iothub: hub assigned`); the reason is at the end. Prints the first and the
# last STDERR_LINES non-empty lines of $1, masked, each as a `run-live-proof:`
# line so the workflow's log filter keeps it.
STDERR_LINES=5
stderr_lines() {
  awk -v last="$STDERR_LINES" 'NF { line[++n] = $0 }
    END {
      if (n == 0) print "(simdevice wrote nothing to stderr)"
      for (i = 1; i <= n; i++) {
        if (i == 2 && n - last > 1) print "..."
        if (i == 1 || i > n - last) print line[i]
      }
    }' "$1" | mask | sed 's/^/run-live-proof:   stderr: /'
}
# fail, with the lines of simdevice's stderr ($1) that say why.
fail_simdevice() {
  local err=$1
  shift
  { printf 'run-live-proof: %s; its stderr:\n' "$*"; stderr_lines "$err"; } >&2
  exit 2
}

missing=()
for name in ACCEPTANCE_USER_UPN ACCEPTANCE_USER_PASSWORD ACCEPTANCE_USER_TOTP_SECRET \
  ACCEPTANCE_IOS_DEVICE_ID ACCEPTANCE_IOS_STATE_DIR ACCEPTANCE_DPS_ID_SCOPE ACCEPTANCE_SIMDEVICE_BIN; do
  [ -n "${!name:-}" ] || missing+=("$name")
done
[ "${#missing[@]}" -eq 0 ] || fail "missing: ${missing[*]} (see \"Live iOS proof\" in docs/development/live-acceptance.md)"
[ -x "$ACCEPTANCE_SIMDEVICE_BIN" ] || fail "ACCEPTANCE_SIMDEVICE_BIN is not an executable file"
[ -d "$ACCEPTANCE_IOS_STATE_DIR" ] || fail "ACCEPTANCE_IOS_STATE_DIR is not a directory (enrol the device first)"

RESULT_BUNDLE="${IOS_LIVE_RESULT_BUNDLE:-$PWD/ios-live-proof.xcresult}"
DERIVED_DATA="${IOS_LIVE_DERIVED_DATA:-${TMPDIR:-/tmp}/meatgeek-ios-live-derived-data}"
SIMULATOR="${IOS_SIMULATOR:-iPhone 17}"
RUN_ID="${ACCEPTANCE_RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)}"
[ ! -e "$RESULT_BUNDLE" ] || fail "$RESULT_BUNDLE already exists: remove it or set IOS_LIVE_RESULT_BUNDLE"

work="$(mktemp -d)"
handshake="$work/handshake"
mkdir "$handshake"
sender_pid=""
test_pid=""
udid=""
# shellcheck disable=SC2329 # run by the EXIT trap
cleanup() {
  local rc=$?
  if [ -n "$test_pid" ] && kill -0 "$test_pid" 2>/dev/null; then
    # xcodebuild and tee are the subshell's children (#914).
    pkill -P "$test_pid" 2>/dev/null || true
    kill "$test_pid" 2>/dev/null || true
    wait "$test_pid" 2>/dev/null || true
  fi
  if [ -n "$sender_pid" ]; then
    if kill -0 "$sender_pid" 2>/dev/null; then
      kill "$sender_pid" 2>/dev/null || true
    fi
    wait "$sender_pid" 2>/dev/null || true
  fi
  # #881: also after the burst, which leaves the steady sender stopped.
  if [ -f "$work/sent.jsonl" ]; then
    note "simdevice: stopped; it sent $(wc -l < "$work/sent.jsonl" | tr -d ' ') readings as $ACCEPTANCE_IOS_DEVICE_ID"
  fi
  if [ -n "$udid" ]; then
    xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true
    xcrun simctl delete "$udid" >/dev/null 2>&1 || true
    note "simulator: deleted $udid"
  fi
  rm -rf "$work"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# simdevice's own environment only: PATH, HOME, the device's DPS mode.
# Sets the array sim_env.
simdevice_env() {
  sim_env=(PATH="$PATH" HOME="$HOME"
    MEATGEEK_DPS_ID_SCOPE="$ACCEPTANCE_DPS_ID_SCOPE"
    MEATGEEK_DEVICE_ID="$ACCEPTANCE_IOS_DEVICE_ID"
    MEATGEEK_STATE_DIR="$ACCEPTANCE_IOS_STATE_DIR")
  [ -z "${ACCEPTANCE_DPS_ENDPOINT:-}" ] || sim_env+=(MEATGEEK_DPS_ENDPOINT="$ACCEPTANCE_DPS_ENDPOINT")
}
# simdevice with that environment, in the foreground.
simdevice() {
  simdevice_env
  env -i "${sim_env[@]}" "$ACCEPTANCE_SIMDEVICE_BIN" "$@"
}

# 2. The claim code.
if ! simdevice --twin --count 0 --timeout "$TWIN_SYNC_TIMEOUT" >"$work/twin.out" 2>"$work/twin.err"; then
  fail_simdevice "$work/twin.err" "simdevice could not sync $ACCEPTANCE_IOS_DEVICE_ID's twin"
fi
claim_rc=0
env -i PATH="$PATH" HOME="$HOME" "$ACCEPTANCE_SIMDEVICE_BIN" claim-code \
  --state-dir "$ACCEPTANCE_IOS_STATE_DIR" >"$work/claim.json" 2>"$work/claim.err" || claim_rc=$?
if [ "$claim_rc" -eq 3 ]; then
  fail "simdevice claim-code: $ACCEPTANCE_IOS_DEVICE_ID has minted no claim code, even after a twin sync"
elif [ "$claim_rc" -ne 0 ]; then
  fail_simdevice "$work/claim.err" "simdevice claim-code exited $claim_rc"
fi
claim_state="$(plutil -extract state raw -o - "$work/claim.json" 2>/dev/null)" || claim_state=""
case "$claim_state" in
  unclaimed)
    claim_code="$(plutil -extract claimCode raw -o - "$work/claim.json" 2>/dev/null)" || claim_code=""
    [ -n "$claim_code" ] || fail "simdevice claim-code reports $ACCEPTANCE_IOS_DEVICE_ID unclaimed, with no code"
    note "claim: $ACCEPTANCE_IOS_DEVICE_ID is unclaimed; the test claims it with the code it reports"
    ;;
  claimed)
    claim_code="already-claimed"
    note "claim: $ACCEPTANCE_IOS_DEVICE_ID reports claimed (an earlier run did not release it); the test expects it on the acceptance user's Devices tab"
    ;;
  *)
    fail "simdevice claim-code reports $ACCEPTANCE_IOS_DEVICE_ID ${claim_state:-in no readable state}; expected unclaimed or claimed"
    ;;
esac
rm -f "$work/claim.json"

# 3. A throwaway simulator on the runtime matching Xcode's simulator SDK.
sdk="$(xcrun --sdk iphonesimulator --show-sdk-version)"
runtime="$(xcrun simctl list runtimes -j | /usr/bin/python3 -I -c '
import json, sys
sdk = sys.argv[1]
for r in json.load(sys.stdin)["runtimes"]:
    if r.get("platform") == "iOS" and r.get("isAvailable") and (r["version"] == sdk or r["version"].startswith(sdk + ".")):
        print(r["identifier"]); break
' "$sdk")"
[ -n "$runtime" ] || fail "no available iOS $sdk simulator runtime for $(xcodebuild -version | head -n 1)"
udid="$(xcrun simctl create "MeatGeek live proof $RUN_ID" "$SIMULATOR" "$runtime")"
note "simulator: created $SIMULATOR on $runtime ($udid)"
xcrun simctl bootstatus "$udid" -b >/dev/null
note "simulator: booted"

# 4. Build. Default simulator signing ("Sign to Run Locally"): the app's MSAL
# keychain cache needs the build's entitlements, which CODE_SIGNING_ALLOWED=NO
# drops. No team id is involved.
xcodebuild build-for-testing -quiet \
  -project "$PROJECT" -scheme MeatGeek -testPlan Live \
  -destination "id=$udid" -derivedDataPath "$DERIVED_DATA" \
  -skipPackagePluginValidation
note "build: done"

# The steady sender: a reading every SEND_INTERVAL, appended to sent.jsonl.
# #935: the command itself goes in the background, not the simdevice function.
# A backgrounded function runs in a subshell, $! is that subshell, and killing
# it left the simdevice under it sending. Here env execs simdevice in the
# background child, so $! is simdevice's own pid and stop_sender stops it.
start_sender() {
  simdevice_env
  env -i "${sim_env[@]}" "$ACCEPTANCE_SIMDEVICE_BIN" --count "$SEND_COUNT" --interval "$SEND_INTERVAL" \
    >>"$work/sent.jsonl" 2>>"$work/sent.err" &
  sender_pid=$!
}
stop_sender() {
  [ -n "$sender_pid" ] || return 0
  kill "$sender_pid" 2>/dev/null || true
  wait "$sender_pid" 2>/dev/null || true
  sender_pid=""
}

# #879: the proof's app is in the background. One device id holds one IoT
# Hub connection, so the steady sender stops before the burst sends. #881: it
# does not start again: the burst is the run's last Reading, so the proof's
# step 7 sees the live panel leave Live once 3 reading intervals have passed
# (its wait starts during step 6's rollup wait). The answer is written whole
# (a rename), so the test never reads half of it.
send_burst() {
  local start now past rc=0
  # #891: past the claim's minute first (BURST_MINUTE_SKEW_S). `now` is
  # whole seconds, so +1 covers the fraction date drops.
  now="$(date -u +%s)"
  past=$(( (now + 1 + 59) / 60 * 60 + BURST_MINUTE_SKEW_S ))
  note "burst: waiting $(( past - now )) s, past the minute of the claim (#891)"
  sleep "$(( past - now ))"
  stop_sender
  start="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  simdevice --count "$BURST_COUNT" --smoker "$BURST_SMOKER" --start "$start" --step "$BURST_STEP" \
    >"$work/burst.jsonl" 2>"$work/burst.err" || rc=$?
  if [ "$rc" -eq 0 ]; then
    note "burst: sent $BURST_COUNT readings at $BURST_SMOKER °F stamped from $start, $BURST_STEP apart, while the app was in the background; no more readings this run (#881)"
    printf '%s readings from %s, %s apart\n' "$BURST_COUNT" "$start" "$BURST_STEP" >"$handshake/answer.tmp"
    mv "$handshake/answer.tmp" "$handshake/sent"
  else
    { printf 'run-live-proof: burst: simdevice exited %s; its stderr:\n' "$rc"; stderr_lines "$work/burst.err"; } >&2
    printf 'simdevice exited %s (its stderr is in the runner log)\n' "$rc" >"$handshake/answer.tmp"
    mv "$handshake/answer.tmp" "$handshake/failed"
  fi
}

# 5. Readings, for the length of the test.
start_sender
waited=0
while [ ! -s "$work/sent.jsonl" ]; do
  if ! kill -0 "$sender_pid" 2>/dev/null; then
    sender_rc=0
    wait "$sender_pid" || sender_rc=$?
    sender_pid=""
    fail_simdevice "$work/sent.err" "simdevice exited $sender_rc before sending a reading"
  fi
  [ "$waited" -lt "$FIRST_READING_BOUND_S" ] || fail "simdevice sent no reading within ${FIRST_READING_BOUND_S} s"
  sleep 1
  waited=$((waited + 1))
done
note "simdevice: sending a reading every $SEND_INTERVAL as $ACCEPTANCE_IOS_DEVICE_ID (first after ~${waited} s)"

# 5b. #932: the API answers before the app's first request. A dev redeploy
# drains every instance, and the cold start after it held GET /devices past
# the app's 15 s and its one retry. api-warm.mjs waits up to 3 min for the URL
# the built app calls (its Info.plist's MeatGeekAPIBaseURL) and prints
# `PASS 0. api warm after <s> s` or `FAIL 0. the API did not answer within
# 3 min`, which the workflow's filter and run summary keep. On FAIL the test
# never starts.
app_plist=""
for plist in "$DERIVED_DATA"/Build/Products/*-iphonesimulator/MeatGeek.app/Info.plist; do
  if [ -f "$plist" ]; then app_plist=$plist; break; fi
done
api_base_url="$(plutil -extract MeatGeekAPIBaseURL raw -o - "$app_plist" 2>/dev/null)" || api_base_url=""
[ -n "$api_base_url" ] || fail "the built app's Info.plist (${app_plist:-not found under $DERIVED_DATA}) has no MeatGeekAPIBaseURL"
warm_rc=0
node "$REPO_ROOT/apps/ios/scripts/api-warm.mjs" "$api_base_url" || warm_rc=$?
if [ "$warm_rc" -eq 1 ]; then
  note "the API at $api_base_url did not answer (api-warm exited 1); the test did not start"
  exit 3
fi
# Anything else (2: the plist's URL is not an http(s) URL; 3: api-warm failed
# itself) is a setup problem.
[ "$warm_rc" -eq 0 ] || fail "api-warm could not run against \"$api_base_url\" (exited $warm_rc); the test did not start"

# 6. The proof. Exported in a subshell, so only xcodebuild's environment holds
# them; xcodebuild passes TEST_RUNNER_<NAME> to the test runner as <NAME>.
# Its output goes on to this script's, and also to $1, for the retry's
# classifier (#914). The subshell waits for the pipeline, so $1 is whole once
# it has exited; pipefail gives it xcodebuild's status.
burst_sent=""
run_proof() {
  local out=$1
  test_rc=0
  (
    export TEST_RUNNER_MEATGEEK_LIVE_UPN="$ACCEPTANCE_USER_UPN"
    export TEST_RUNNER_MEATGEEK_LIVE_PASSWORD="$ACCEPTANCE_USER_PASSWORD"
    export TEST_RUNNER_MEATGEEK_LIVE_TOTP_SECRET="$ACCEPTANCE_USER_TOTP_SECRET"
    export TEST_RUNNER_MEATGEEK_LIVE_DEVICE_ID="$ACCEPTANCE_IOS_DEVICE_ID"
    export TEST_RUNNER_MEATGEEK_LIVE_CLAIM_CODE="$claim_code"
    export TEST_RUNNER_MEATGEEK_LIVE_RUN_ID="$RUN_ID"
    export TEST_RUNNER_MEATGEEK_LIVE_HANDSHAKE_DIR="$handshake"
    xcodebuild test-without-building \
      -project "$PROJECT" -scheme MeatGeek -testPlan Live \
      -destination "id=$udid" -derivedDataPath "$DERIVED_DATA" \
      -resultBundlePath "$RESULT_BUNDLE" 2>&1 | tee "$out"
  ) &
  test_pid=$!
  # While the test runs: answer its background step once (#879). Looks once a
  # second; the test allows 95 s for the answer (LiveBound.burst), the wait past the claim's minute (#891) included.
  while kill -0 "$test_pid" 2>/dev/null; do
    if [ -z "$burst_sent" ] && [ -e "$handshake/backgrounded" ]; then
      burst_sent=1
      send_burst
    fi
    sleep 1
  done
  wait "$test_pid" || test_rc=$?
  test_pid=""
}

# #914: whether a proof's output ($1) failed at step 1 on Microsoft's side,
# not ours: Microsoft's own error on its UPN page ("There was an issue looking
# up your account"), or its UPN page never appearing. Not the app's sign-in
# error, not a refused password or TOTP code, not a later step. After the
# proof's one tap on Next, the UPN step failing counts whatever is on screen:
# Microsoft's error may have gone by then (no `Microsoft says`).
# #987: also Microsoft's next page never appearing after the UPN: the
# `password` and `second factor` waits ending with none of their outcomes
# (`<step>: none of … within N s`). A refused password or code is not that:
# Microsoft said so on screen, and the proof names it (`step password`,
# `step totp`).
microsoft_side() {
  grep -E '^FAIL 1\. [^:]*: ' "$1" | grep -Eq \
    -e '^[^:]*: Microsoft refused MEATGEEK_LIVE_UPN \(step upn\): Microsoft says "' \
    -e '^[^:]*: Microsoft refused MEATGEEK_LIVE_UPN \(step upn, after tapping Next once\)' \
    -e "^[^:]*: Microsoft's UPN page: none of " \
    -e '^[^:]*: (password|second factor): none of .* within [0-9]+ s'
}

run_proof "$work/attempt-1.out"
retries=0
if [ "$test_rc" -ne 0 ] && microsoft_side "$work/attempt-1.out"; then
  # Once only. Microsoft refuses a reused TOTP code, so the second attempt
  # starts past the 30 s window the first one ended in: any code the first
  # used came from that window or an earlier one.
  retries=1
  now="$(date -u +%s)"
  totp_wait=$((TOTP_WINDOW_S - now % TOTP_WINDOW_S + TOTP_SLACK_S))
  note "attempt 1 failed at step 1 on Microsoft's side (its FAIL 1. line above); running the proof once more (#914)"
  note "retry: waiting $totp_wait s, past the TOTP window attempt 1 ended in"
  sleep "$totp_wait"
  # The workflow exports screenshots from RESULT_BUNDLE: the retry's.
  [ ! -e "$RESULT_BUNDLE" ] || mv "$RESULT_BUNDLE" "${RESULT_BUNDLE%.xcresult}-attempt-1.xcresult"
  run_proof "$work/attempt-2.out"
  note "attempt 2 (the retry) exited $test_rc"
fi
unset claim_code
# Both attempts' PASS and FAIL lines are in the summary; this counts the
# runs that needed the retry, a pass on it included.
printf 'METRIC ios-sign-in-retries %s\n' "$retries"

# #656: on a failure, the app's request log (each API request's send, token
# and answer, with times; MeatGeekKit's RequestLog), from the simulator before
# it is deleted. Each line is prefixed `app-request: `, so the CI job prints
# it only with the whole log, after its leak check.
container="$(xcrun simctl get_app_container "$udid" com.meatgeek.ios data 2>/dev/null)" || container=""
requests="$container/Library/Caches/meatgeek-requests.log"
# #919: on every run, how many API requests the app gave up on after
# RequestPolicy.timeLimit with no answer and sent once more (RequestLog's
# "sent once more" lines, RequestLog.sentAgainMarker; the script's test reads
# the marker from RequestLog.swift), so a dropped request the proof rode out
# stays seen. A METRIC line, so the run summary shows it too.
if [ -n "$container" ] && [ -f "$requests" ]; then
  printf 'METRIC ios-requests-sent-again %s\n' "$(grep -c 'sent once more' "$requests" || true)"
else
  note "API requests sent once more after no answer: unknown (no request log from the app)"
fi
if [ "$test_rc" -ne 0 ]; then
  if [ -n "$container" ] && [ -f "$requests" ]; then
    note "the app's request log ($(wc -l < "$requests" | tr -d ' ') lines) follows as app-request: lines"
    mask < "$requests" | sed 's/^/app-request: /'
  else
    note "no request log from the app (it did not launch, or wrote none)"
  fi
fi

if [ -n "$sender_pid" ] && ! kill -0 "$sender_pid" 2>/dev/null; then
  sender_rc=0
  wait "$sender_pid" || sender_rc=$?
  sender_pid=""
  note "simdevice: exited $sender_rc during the test, after $(wc -l < "$work/sent.jsonl" | tr -d ' ') readings; its stderr:"
  stderr_lines "$work/sent.err"
fi
note "xcodebuild test-without-building exited $test_rc"
exit "$test_rc"
