#!/usr/bin/env bash
# HAR-169 (goal HAR-157) — the live iOS proof's runner.
#
# Runs MeatGeekLiveUITests (the `Live` test plan) against dev, in a throwaway
# simulator, while simdevice sends the iOS device's readings. #954: everything
# that drives simdevice (the twin sync, the Claim Code, redaction, the steady
# sender, the wait past the Claim's minute and the burst) is the Device
# driver's (libs/live-proofs), through its command-line adapter
# (libs/live-proofs/bin/device-driver.cjs, JSON lines on stdout); this script
# keeps the simulator and xcodebuild work, and only reads the driver's lines.
#
#   1. checks its inputs (below), naming every missing one;
#   2. syncs the device's twin (`device-driver sync-twin`), so a device
#      released since its last sync mints a fresh claim code, then reads it
#      (`device-driver claim-code`): `unclaimed` passes the code to the test,
#      `claimed` passes `already-claimed` (an earlier run stopped before it
#      released the device);
#   3. creates an iPhone simulator on the iOS runtime matching Xcode's SDK and
#      boots it (deleted again on exit, so no sign-in or cookie outlives it);
#   4. builds the app and the live tests (`xcodebuild build-for-testing`);
#   5. starts the steady sender (`device-driver steady`: simdevice sending a
#      reading every 2 s) in the background, and waits for its `sending` line
#      (the driver bounds that wait, and fails naming why);
#   5b. waits up to 3 min for the API the built app calls to answer
#      (api-warm.mjs, #932): `PASS 0. api warm after <s> s`, or
#      `FAIL 0. the API did not answer within 3 min` and exit 3 (exit 2
#      when api-warm refuses the built app's URL or fails itself);
#   6. runs the test plan (`xcodebuild test-without-building -testPlan Live`)
#      with the test's inputs as TEST_RUNNER_MEATGEEK_LIVE_* variables, and
#      meanwhile answers the proof's background step (#879): once the test
#      writes `backgrounded` in the handshake directory (holding the time it
#      did, after the Claim), waits past the first chart minute of that time
#      (`device-driver chart-minute`, #891, #953), stops the steady sender,
#      sends BURST_COUNT readings with the smoker at BURST_SMOKER °F stamped
#      from that minute (`device-driver burst`) and writes `sent` (or
#      `failed`, with why). The steady sender stays stopped (#881): the
#      proof's step 7 waits for the live panel to leave Live once no Readings
#      arrive. The names and numbers are also in
#      apps/ios/MeatGeekLiveUITests/BackgroundHandshake.swift. #882: the
#      app (a Debug build, launched by the proof with MEATGEEK_LIVE_TOKEN_FILE)
#      also writes its access token to token.json in the handshake directory,
#      for the proof's own API calls (steps 5.1-5.3); this script never reads
#      it, and the EXIT trap deletes it with the directory;
#      #914: when step 1 failed on Microsoft's side (Microsoft's error on its
#      UPN page, that page never appearing, or, #987, the password or
#      second-factor page never appearing after it, or, #1082, the Paste menu
#      never appearing on one of its fields; `microsoft_side`), erases the
#      simulator (#992: attempt 1's Microsoft cookies otherwise meet the
#      retry), waits past the TOTP window the first attempt ended in and runs
#      the test plan once more; prints `METRIC ios-sign-in-retries 0|1` either way;
#   7. when the test failed, prints the app's request log (#656) as
#      `app-request: ` lines, Claim Codes masked (`device-driver redact`);
#   8. on exit, whatever happened: stops the steady sender (the driver exits
#      only once simdevice has), says how many readings it sent, deletes the
#      simulator and its own temporary files.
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
# the test runner, and the claim code is read from the driver's output into a
# variable. The driver runs with PATH and HOME only, and hands simdevice PATH,
# HOME and its MEATGEEK_* variables only. Nothing here prints a secret: the
# driver's output stays in a temporary directory, and its stderr (one
# `device-driver: <command>: <why>` line, Claim Codes masked by the driver) is
# printed only when a driver step fails or the sender stops before the test
# ends.
#
# Docs: "Live iOS proof" in docs/development/live-acceptance.md.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
PROJECT="$REPO_ROOT/apps/ios/MeatGeek.xcodeproj"
DRIVER="$REPO_ROOT/libs/live-proofs/bin/device-driver.cjs"
# Every bound below has a row in "The iOS proof's waits" in
# docs/development/live-acceptance.md.
SEND_INTERVAL_MS=2000
# 1650 readings 2 s apart: 55 min, the job's timeout (ios-live-proof.yml),
# so a retry after the simulator's erase (#992) never outlasts them.
SEND_COUNT=1650
FIRST_READING_CAP_MS=60000
# #879: the burst sent while the app is in the background. Its timestamps
# start at the first chart minute after the Claim and step 200 ms, so all 5
# land within a second; 150 °F is far below the synthetic smoker.
BURST_COUNT=5
BURST_SMOKER=150
BURST_STEP_MS=200
# #914: before the one retry of a step 1 that failed on Microsoft's side, wait
# until this many seconds past the end of the 30 s TOTP window the first
# attempt ended in: at most 32 s.
TOTP_WINDOW_S=30
TOTP_SLACK_S=2

note() { printf 'run-live-proof: %s\n' "$*"; }
fail() { printf 'run-live-proof: %s\n' "$*" >&2; exit 2; }
# The driver's stderr ($1), each line a `run-live-proof:` line so the
# workflow's log filter keeps it. The driver has masked any Claim Code.
driver_said() {
  if [ -s "$1" ]; then
    sed 's/^/run-live-proof:   /' "$1"
  else
    printf 'run-live-proof:   (the driver wrote nothing to stderr)\n'
  fi
}
# fail, with the driver's stderr ($1) that says why.
fail_driver() {
  local err=$1
  shift
  { printf 'run-live-proof: %s:\n' "$*"; driver_said "$err"; } >&2
  exit 2
}
# The value of key $2 in the last JSON line of file $1 that has it, or empty.
json_value() {
  /usr/bin/python3 -I -c '
import json, sys
value = ""
with open(sys.argv[1]) as lines:
    for line in lines:
        try:
            item = json.loads(line)
        except ValueError:
            continue
        if isinstance(item, dict) and sys.argv[2] in item:
            value = item[sys.argv[2]]
print(value)
' "$1" "$2"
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

# The driver's environment: PATH and HOME only (no acceptance secret). Sets
# the array driver_cmd; append the command and its options.
driver_env() {
  driver_cmd=(env -i PATH="$PATH" HOME="$HOME" node "$DRIVER")
}
# The Device the driver drives. Sets the array device_args.
device_options() {
  device_args=(--simdevice "$ACCEPTANCE_SIMDEVICE_BIN" --device-id "$ACCEPTANCE_IOS_DEVICE_ID"
    --state-dir "$ACCEPTANCE_IOS_STATE_DIR" --id-scope "$ACCEPTANCE_DPS_ID_SCOPE")
  [ -z "${ACCEPTANCE_DPS_ENDPOINT:-}" ] || device_args+=(--dps-endpoint "$ACCEPTANCE_DPS_ENDPOINT")
}
# One driver command ($1) for the Device, in the foreground.
device_driver() {
  local command=$1
  shift
  driver_env
  device_options
  "${driver_cmd[@]}" "$command" "${device_args[@]}" "$@"
}

work="$(mktemp -d)"
handshake="$work/handshake"
mkdir "$handshake"
sender_pid=""
test_pid=""
udid=""

# The steady sender: `device-driver steady` in the background, its JSON lines
# in steady.jsonl. #935: the command itself goes in the background, not a
# function (a backgrounded function is a subshell, and $! would be that
# subshell): env execs node, so $! is the driver's own pid, and the driver
# holds simdevice's.
start_sender() {
  driver_env
  device_options
  "${driver_cmd[@]}" steady "${device_args[@]}" --interval-ms "$SEND_INTERVAL_MS" \
    --count "$SEND_COUNT" --first-reading-cap-ms "$FIRST_READING_CAP_MS" \
    >>"$work/steady.jsonl" 2>>"$work/steady.err" &
  sender_pid=$!
}
# Stops it: SIGTERM, then the driver exits 0 only once simdevice has exited,
# and 1 (its stderr says why) when it could not confirm that. Returns that.
stop_sender() {
  local rc=0
  [ -n "$sender_pid" ] || return 0
  kill "$sender_pid" 2>/dev/null || true
  wait "$sender_pid" 2>/dev/null || rc=$?
  sender_pid=""
  return "$rc"
}

# shellcheck disable=SC2329 # run by the EXIT trap
cleanup() {
  local rc=$?
  if [ -n "$test_pid" ] && kill -0 "$test_pid" 2>/dev/null; then
    # xcodebuild and tee are the subshell's children (#914).
    pkill -P "$test_pid" 2>/dev/null || true
    kill "$test_pid" 2>/dev/null || true
    wait "$test_pid" 2>/dev/null || true
  fi
  if [ -n "$sender_pid" ] && ! stop_sender; then
    note "the steady sender could not confirm simdevice stopped; its stderr:"
    driver_said "$work/steady.err"
  fi
  # #881: also after the burst, which leaves the steady sender stopped.
  if [ -s "$work/steady.jsonl" ]; then
    note "simdevice: stopped; it sent $(json_value "$work/steady.jsonl" count) readings as $ACCEPTANCE_IOS_DEVICE_ID"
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

# 2. The claim code.
if ! device_driver sync-twin >"$work/twin.jsonl" 2>"$work/twin.err"; then
  fail_driver "$work/twin.err" "the driver could not sync $ACCEPTANCE_IOS_DEVICE_ID's twin"
fi
if ! device_driver claim-code >"$work/claim.jsonl" 2>"$work/claim.err"; then
  fail_driver "$work/claim.err" "the driver could not read $ACCEPTANCE_IOS_DEVICE_ID's claim code"
fi
claim_state="$(json_value "$work/claim.jsonl" state)"
case "$claim_state" in
  unclaimed)
    claim_code="$(json_value "$work/claim.jsonl" claimCode)"
    [ -n "$claim_code" ] || fail "the driver reports $ACCEPTANCE_IOS_DEVICE_ID unclaimed, with no code"
    note "claim: $ACCEPTANCE_IOS_DEVICE_ID is unclaimed; the test claims it with the code it reports"
    ;;
  claimed)
    claim_code="already-claimed"
    note "claim: $ACCEPTANCE_IOS_DEVICE_ID reports claimed (an earlier run did not release it); the test expects it on the acceptance user's Devices tab"
    ;;
  no-claim-yet)
    fail "the driver reports $ACCEPTANCE_IOS_DEVICE_ID has minted no claim code, even after a twin sync"
    ;;
  *)
    fail "the driver reports $ACCEPTANCE_IOS_DEVICE_ID ${claim_state:-in no readable state}; expected unclaimed or claimed"
    ;;
esac
rm -f "$work/claim.jsonl"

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

# The test's answer ($1: sent or failed; $2: its text), written whole (a
# rename), so the test never reads half of it.
answer() {
  printf '%s\n' "$2" >"$handshake/answer.tmp"
  mv "$handshake/answer.tmp" "$handshake/$1"
}
# A burst step that failed: its stderr in the log, `failed` to the test.
burst_failed() {
  { printf 'run-live-proof: burst: %s; its stderr:\n' "$1"; driver_said "$2"; } >&2
  answer failed "$1 (its stderr is in the runner log)"
}

# #879: the proof's app is in the background. One device id holds one IoT
# Hub connection, so the steady sender stops before the burst sends. #881: it
# does not start again: the burst is the run's last Reading, so the proof's
# step 7 sees the live panel leave Live once 3 reading intervals have passed
# (its wait starts during step 6's rollup wait).
send_burst() {
  local backgrounded first_minute waited_ms
  driver_env
  # #891, #953: the burst starts at the first chart minute after the Claim.
  # The test claimed before it wrote `backgrounded`, so the time in it is
  # later than the Claim's, and its first chart minute no earlier.
  backgrounded="$(tr -d '[:space:]' <"$handshake/backgrounded")"
  if ! "${driver_cmd[@]}" chart-minute --claimed-at "$backgrounded" \
    >"$work/minute.jsonl" 2>"$work/minute.err"; then
    burst_failed "the wait past the claim's minute failed" "$work/minute.err"
    return
  fi
  first_minute="$(json_value "$work/minute.jsonl" firstMinute)"
  waited_ms="$(json_value "$work/minute.jsonl" waitedMs)"
  # A line without them would end the script mid-test (an empty or non-integer
  # value is an arithmetic error under set -e), not answer the test.
  if [ -z "$first_minute" ] || ! [[ "$waited_ms" =~ ^[0-9]+$ ]]; then
    burst_failed "the driver's chart-minute line has no firstMinute or whole waitedMs" "$work/minute.err"
    return
  fi
  note "burst: waited $((waited_ms / 1000)) s, to $first_minute, past the minute of the claim (#891)"
  if ! stop_sender; then
    burst_failed "the steady sender could not confirm simdevice stopped" "$work/steady.err"
    return
  fi
  if ! device_driver burst --count "$BURST_COUNT" --smoker "$BURST_SMOKER" \
    --step-ms "$BURST_STEP_MS" --start "$first_minute" >"$work/burst.jsonl" 2>"$work/burst.err"; then
    burst_failed "the driver could not send the burst" "$work/burst.err"
    return
  fi
  note "burst: sent $(json_value "$work/burst.jsonl" count) readings at $BURST_SMOKER °F stamped from $first_minute, ${BURST_STEP_MS} ms apart, while the app was in the background; no more readings this run (#881)"
  answer sent "$(json_value "$work/burst.jsonl" count) readings from $(json_value "$work/burst.jsonl" first) to $(json_value "$work/burst.jsonl" last)"
}

# 5. Readings, for the length of the test. The driver bounds the wait for the
# first (FIRST_READING_CAP_MS), and exits 1 saying so.
start_sender
while ! grep -q '"event":"sending"' "$work/steady.jsonl" 2>/dev/null; do
  if ! kill -0 "$sender_pid" 2>/dev/null; then
    sender_rc=0
    wait "$sender_pid" || sender_rc=$?
    sender_pid=""
    fail_driver "$work/steady.err" "the steady sender exited $sender_rc before sending a reading"
  fi
  sleep 1
done
note "simdevice: sending a reading every $SEND_INTERVAL_MS ms as $ACCEPTANCE_IOS_DEVICE_ID"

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
# #1082: also the edit menu's Paste never appearing on one of Microsoft's
# sign-in fields (the UPN, password or code field), after `Live.paste` waited
# for the field to take taps and tapped it again through its bound: Microsoft's
# page not ready. Not the app's claim code field: that one is ours.
microsoft_side() {
  grep -E '^FAIL 1\. [^:]*: ' "$1" | grep -Eq \
    -e '^[^:]*: Microsoft refused MEATGEEK_LIVE_UPN \(step upn\): Microsoft says "' \
    -e '^[^:]*: Microsoft refused MEATGEEK_LIVE_UPN \(step upn, after tapping Next once\)' \
    -e "^[^:]*: Microsoft's UPN page: none of " \
    -e '^[^:]*: (password|second factor): none of .* within [0-9]+ s' \
    -e '^[^:]*: the Paste menu did not appear on the (UPN|password|code) field within [0-9]+ s'
}

run_proof "$work/attempt-1.out"
retries=0
if [ "$test_rc" -ne 0 ] && microsoft_side "$work/attempt-1.out"; then
  # Once only. Microsoft refuses a reused TOTP code, so the second attempt
  # starts past the 30 s window the first one ended in: any code the first
  # used came from that window or an earlier one.
  retries=1
  note "attempt 1 failed at step 1 on Microsoft's side (its FAIL 1. line above); running the proof once more (#914)"
  # #992: when attempt 1 got past the password, it left Microsoft's cookies
  # in the simulator, and the retry met "Pick an account" (50606688992,
  # 50671214744), never the page attempt 1 saw. Erased, the retry starts from
  # the state attempt 1 did; test-without-building installs the app again.
  # The erase also removes attempt 1's request log (#656, #919), so a retry
  # run's request log and METRIC ios-requests-sent-again cover the retry only.
  # A failed shutdown is only noted: simctl refuses to shut down a simulator
  # that is already shut down, and erase needs it shut down, so erase's own
  # answer decides. Each failure says which step failed and what the retry
  # then runs on.
  xcrun simctl shutdown "$udid" >/dev/null 2>&1 ||
    note "retry: simctl shutdown failed for $udid (it may already be shut down); erasing it anyway"
  if ! erase_err="$(xcrun simctl erase "$udid" 2>&1 >/dev/null)"; then
    xcrun simctl bootstatus "$udid" -b >/dev/null 2>&1 ||
      note "retry: the simulator ($udid) did not boot again after the failed erase; xcodebuild boots it for the retry"
    note "retry: simctl erase failed for $udid ($(printf '%s' "$erase_err" | tr '\n' ' ')); the retry runs on it as it is, with attempt 1's Microsoft sign-in in it"
  elif ! xcrun simctl bootstatus "$udid" -b >/dev/null 2>&1; then
    note "retry: erased the simulator ($udid), but it did not boot again; xcodebuild boots it for the retry"
  else
    note "retry: erased the simulator ($udid), so no Microsoft sign-in from attempt 1 is left (#992)"
  fi
  # After the erase and boot, which can take minutes (#992: 410 s on a
  # macos-26 runner): the wait is from now.
  now="$(date -u +%s)"
  totp_wait=$((TOTP_WINDOW_S - now % TOTP_WINDOW_S + TOTP_SLACK_S))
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
    # Claim Codes masked by the driver: one {"text":…} line per log line.
    driver_env
    if "${driver_cmd[@]}" redact <"$requests" >"$work/requests.jsonl" 2>"$work/redact.err"; then
      /usr/bin/python3 -I -c '
import json, sys
with open(sys.argv[1]) as lines:
    for line in lines:
        print("app-request: " + json.loads(line)["text"])
' "$work/requests.jsonl"
    else
      note "the driver could not mask the app's request log, so it is not printed; its stderr:"
      driver_said "$work/redact.err"
    fi
  else
    note "no request log from the app (it did not launch, or wrote none)"
  fi
fi

if [ -n "$sender_pid" ] && ! kill -0 "$sender_pid" 2>/dev/null; then
  sender_rc=0
  wait "$sender_pid" || sender_rc=$?
  sender_pid=""
  note "the steady sender exited $sender_rc during the test, after $(json_value "$work/steady.jsonl" count) readings; its stderr:"
  driver_said "$work/steady.err"
fi
note "xcodebuild test-without-building exited $test_rc"
exit "$test_rc"
