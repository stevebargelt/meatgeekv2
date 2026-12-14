#!/usr/bin/env bash
# Verification helper for the MeatGeek iOS app against the live dev backend.
# Needs VERIFY_RUN_DIR (eval "$(verify.sh run-dir)"), Xcode 26 and az signed in to dev.
#   ios.sh launch                 create and boot this run's own simulator, build the app and VerifyUITests (Debug)
#   ios.sh doctor                 read-only: Xcode, az, the API, this run's simulator booted and the build present
#   ios.sh drive cook-history     the Cooks tab lists the newest completed Cook; it opens and reads Completed
#   ios.sh drive start-stop       start a Cook on the Verification Device (device.sh), see a pushed Reading, stop it
#   ios.sh drive cuts-milestones  an open Cook screen shows a Milestone Reached, then acknowledged elsewhere, with no reload (#737)
#   ios.sh stop                   delete this run's simulator (by its recorded udid only); evidence stays
set -euo pipefail

REPO=$(git rev-parse --show-toplevel)
HERE="$(cd "$(dirname "$0")" && pwd)"
PROJECT="$REPO/apps/ios/MeatGeek.xcodeproj"
SIMDEVICE="$REPO/apps/data-pusher/dist/simdevice"
# Shared across runs so a rebuild is incremental; one iOS run at a time (the lock below).
# VERIFY_IOS_DERIVED_DATA and VERIFY_IOS_SOURCE_PACKAGES point at a prebuilt cache instead (#980):
# the agent runner resolves the packages and builds for testing in $RUNNER_TEMP/DerivedData and
# $RUNNER_TEMP/SourcePackages, and a build that resolves packages itself hangs there. Unset, each
# defaults to that $RUNNER_TEMP folder when it exists.
runner_dir() { if [ -n "${RUNNER_TEMP:-}" ] && [ -d "$RUNNER_TEMP/$1" ]; then echo "$RUNNER_TEMP/$1"; fi; }
DERIVED="${VERIFY_IOS_DERIVED_DATA:-$(runner_dir DerivedData)}"
DERIVED="${DERIVED:-$REPO/dist/.verify/ios-derived-data}"
PACKAGES="${VERIFY_IOS_SOURCE_PACKAGES:-$(runner_dir SourcePackages)}"
# xcodebuild's flags for the build cache: with PACKAGES, the packages already resolved there, never
# fetched or resolved again. Never empty (bash 3.2's set -u fails on an empty array).
CACHE_FLAGS=(-derivedDataPath "$DERIVED" -skipPackagePluginValidation)
if [ -n "$PACKAGES" ]; then
  CACHE_FLAGS+=(-clonedSourcePackagesDirPath "$PACKAGES" -disablePackageRepositoryCache -disableAutomaticPackageResolution)
fi

need_run() { [ -n "${VERIFY_RUN_DIR:-}" ] || { echo "VERIFY_RUN_DIR is not set: eval \"\$(verify.sh run-dir)\" first" >&2; exit 2; }; }
udid_file() { echo "$VERIFY_RUN_DIR/state/simulator.udid"; }
recorded_udid() { cat "$(udid_file)" 2>/dev/null || true; }
products() { ls -d "$DERIVED"/Build/Products/Debug-iphonesimulator/MeatGeek.app 2>/dev/null || true; }

# A drive's evidence folder, empty. An earlier attempt's folder in this run is kept as
# <folder>.<UTC time>, not overwritten: a failed drive's evidence outlives the retry.
fresh_out() {
  if [ -d "$1" ] && [ -n "$(ls -A "$1")" ]; then mv "$1" "$1.$(date -u +%Y%m%dT%H%M%SZ)"; fi
  mkdir -p "$1"
}
lock() {
  if ! mkdir "$REPO/dist/.verify/ios.lock" 2>/dev/null; then
    echo "another iOS verify run holds $REPO/dist/.verify/ios.lock (pid $(cat "$REPO/dist/.verify/ios.lock/pid" 2>/dev/null || echo '?'))" >&2
    exit 2
  fi
  echo $$ > "$REPO/dist/.verify/ios.lock/pid"
  trap 'rm -rf "$REPO/dist/.verify/ios.lock"' EXIT
}

cmd_launch() {
  need_run
  mkdir -p "$REPO/dist/.verify"
  lock
  local udid runtime sdk
  udid=$(recorded_udid)
  if [ -z "$udid" ]; then
    sdk=$(xcodebuild -showsdks 2>/dev/null | sed -n 's/.*-sdk iphonesimulator\([0-9.]*\).*/\1/p' | tail -1)
    runtime=$(xcrun simctl list runtimes available | sed -n "s/^iOS $sdk .* - \(com\.apple\.CoreSimulator\.SimRuntime\.[^ ]*\).*/\1/p" | head -1)
    [ -n "$runtime" ] || { echo "no available iOS $sdk simulator runtime" >&2; exit 2; }
    udid=$(xcrun simctl create "verify-meatgeek $(basename "$VERIFY_RUN_DIR")" "iPhone 17" "$runtime")
    echo "$udid" > "$(udid_file)"
  fi
  xcrun simctl bootstatus "$udid" -b >/dev/null
  echo "simulator: $udid booted (this run's own)"
  xcodebuild build-for-testing -quiet -project "$PROJECT" -scheme MeatGeek -testPlan Verify \
    -configuration Debug -destination "id=$udid" "${CACHE_FLAGS[@]}" \
    > "$VERIFY_RUN_DIR/state/ios-build.log" 2>&1 \
    || { tail -30 "$VERIFY_RUN_DIR/state/ios-build.log"; echo "build: FAIL (full log: $VERIFY_RUN_DIR/state/ios-build.log)" >&2; exit 1; }
  echo "build cache: $DERIVED${PACKAGES:+ (packages from $PACKAGES)}"
  echo "ready: Debug build of $(git -C "$REPO" rev-parse --short HEAD)$(git -C "$REPO" diff --quiet -- apps/ios || echo ' + uncommitted apps/ios changes') for simulator $udid"
}

cmd_doctor() {
  local ok=1 udid state
  if xcodebuild -version >/dev/null 2>&1; then echo "ok   $(xcodebuild -version | head -1)"; else echo "FAIL no Xcode"; ok=0; fi
  # The web doctor's checks minus its :4200 ones: a web server serving an older build says
  # nothing about the iOS app (it made this print "doctor: FAIL" under all-ok lines).
  local web
  web=$("$HERE/verify.sh" doctor 2>&1 | grep -E '^(ok|FAIL) ' | grep -v ':4200' || true)
  if [ -n "$web" ]; then echo "$web"; else echo "FAIL verify.sh doctor printed no sign-in or API check"; ok=0; fi
  if grep -q '^FAIL' <<<"$web"; then ok=0; fi
  if [ -n "${VERIFY_RUN_DIR:-}" ] && udid=$(recorded_udid) && [ -n "$udid" ]; then
    state=$(xcrun simctl list devices | grep "$udid" | sed 's/.*(\([A-Za-z]*\)) *$/\1/' || true)
    if [ "$state" = Booted ]; then echo "ok   simulator $udid (this run's) is booted"
    else echo "FAIL simulator $udid is ${state:-gone}: run ios.sh launch"; ok=0; fi
  else
    echo "info no simulator recorded for this run: run ios.sh launch"
  fi
  if [ -n "$(products)" ]; then echo "ok   app built in $DERIVED"; else echo "info no build yet: run ios.sh launch"; fi
  if [ $ok = 1 ]; then echo "doctor: OK"; else echo "doctor: FAIL"; exit 1; fi
}

# Runs one VerifyUITests test with its inputs as TEST_RUNNER_* (only xcodebuild's
# environment holds them), then exports its screenshots and trees to the evidence dir.
run_test() {
  local test=$1 out=$2 udid result rc=0
  udid=$(recorded_udid)
  [ -n "$udid" ] && [ -n "$(products)" ] || { echo "run ios.sh launch first" >&2; exit 2; }
  result="$VERIFY_RUN_DIR/state/$test.xcresult"
  rm -rf "$result"
  mkdir -p "$out"
  (
    TEST_RUNNER_MEATGEEK_VERIFY_ACCESS_TOKEN=$("$HERE/verify.sh" token)
    export TEST_RUNNER_MEATGEEK_VERIFY_ACCESS_TOKEN
    exec xcodebuild test-without-building -project "$PROJECT" -scheme MeatGeek -testPlan Verify \
      -destination "id=$udid" "${CACHE_FLAGS[@]}" -resultBundlePath "$result" \
      -only-testing:"MeatGeekLiveUITests/VerifyUITests/$test"
  ) > "$VERIFY_RUN_DIR/state/$test.log" 2>&1 || rc=$?
  grep -E '^(PASS|FAIL|SKIP|METRIC) |^(Claimed|The cook screen|Stopping|No system alert|Step 4)|^the [A-Za-z]+ tab: tapped' "$VERIFY_RUN_DIR/state/$test.log" \
    | tee "$out/steps.log" || true
  if grep -q "Test Case.*$test.*skipped" "$VERIFY_RUN_DIR/state/$test.log"; then
    echo "RESULT SKIP $(grep -m1 -o 'Test skipped.*' "$VERIFY_RUN_DIR/state/$test.log" || echo)"
    return 1
  fi
  # A rerun in the same run dir: xcresulttool does not overwrite an earlier manifest.json.
  rm -f "$out/manifest.json"
  xcrun xcresulttool export attachments --path "$result" --output-path "$out" >/dev/null 2>&1 || true
  # Name the files by the attachment names (manifest.json maps them).
  if [ -f "$out/manifest.json" ]; then
    jq -r '.[].attachments[] | "\(.exportedFileName)\t\(.suggestedHumanReadableName)"' "$out/manifest.json" \
      | while IFS="$(printf '\t')" read -r file name; do
          # An if, not `&&`: a missing file must not end the loop non-zero under set -e.
          if [ -f "$out/$file" ]; then mv "$out/$file" "$out/$(echo "$name" | sed 's/_[0-9]*_[0-9A-F-]*\././')"; fi
        done
  fi
  if grep -rlI 'eyJ[A-Za-z0-9_-]\{20,\}' "$out" "$VERIFY_RUN_DIR/state/$test.log" >/dev/null 2>&1; then
    echo "FAIL a token was found in the evidence or the log: deleting them" >&2
    rm -rf "$out" "$result" "$VERIFY_RUN_DIR/state/$test.log"
    exit 1
  fi
  # Token-checked above. Claim codes are masked on the copy: start-stop hands the test a live
  # one, and XCTest logs what it types. A later attempt overwrites the state/ copy, not this one.
  sed -E 's/[0-9A-HJKMNP-TV-Z]{4}-?[0-9A-HJKMNP-TV-Z]{4}-?[0-9A-HJKMNP-TV-Z]{4}/<masked>/g' \
    "$VERIFY_RUN_DIR/state/$test.log" > "$out/xcodebuild.log"
  if [ $rc = 0 ]; then echo "RESULT PASS ($out)"; else echo "RESULT FAIL (xcodebuild exit $rc; log $out/xcodebuild.log)"; fi
  return $rc
}

cmd_drive() {
  need_run
  local journey=${1:-} out
  out="$VERIFY_EVIDENCE_DIR/ios-$journey"
  if [ "$journey" = cook-history ]; then
    TEST_RUNNER_MEATGEEK_VERIFY_COOK_ID=$("$HERE/verify.sh" api GET '/cooks?limit=100' | sed '$d' \
      | jq -r '[.cooks[] | select(.status=="completed")] | sort_by(.startTime) | last | .id // empty')
    [ -n "$TEST_RUNNER_MEATGEEK_VERIFY_COOK_ID" ] || { echo "precondition unmet: no completed Cook in this account" >&2; exit 1; }
    export TEST_RUNNER_MEATGEEK_VERIFY_COOK_ID
    echo "cook: $TEST_RUNNER_MEATGEEK_VERIFY_COOK_ID (newest completed)"
    lock
    fresh_out "$out"
    run_test testCookHistory "$out"
  elif [ "$journey" = start-stop ]; then
    local env
    # Checked before anything changes, as device.mjs does. A missing binary made the silenced first call
    # below exit 127 with no output.
    [ -x "$SIMDEVICE" ] || { echo "precondition unmet: $SIMDEVICE is not built (make -C apps/data-pusher build)" >&2; exit 1; }
    env=$("$HERE/device.sh") || exit 1
    eval "$env"
    # Under set -e a failed sync exited 1 with no output (IoT Hub refusing the Device, 2026-12-07).
    # Its stderr could quote a claim code: drop lines naming one, mask anything shaped like one.
    local sync_err="$VERIFY_RUN_DIR/state/twin-sync.err" why
    if ! "$SIMDEVICE" --twin --count 0 >/dev/null 2>"$sync_err"; then
      why=$(grep -v -i claimcode "$sync_err" || true)
      why=$(grep -m1 '^simdevice' <<<"$why" || tail -n 1 <<<"$why")
      why=$(sed -E 's/[0-9A-HJKMNP-TV-Z]{4}-?[0-9A-HJKMNP-TV-Z]{4}-?[0-9A-HJKMNP-TV-Z]{4}/<masked>/g' <<<"$why")
      rm -f "$sync_err"
      echo "precondition unmet: simdevice could not sync $MEATGEEK_DEVICE_ID's twin: $why" >&2
      exit 1
    fi
    rm -f "$sync_err"
    local claim sender rc=0
    claim=$("$SIMDEVICE" claim-code --state-dir "$MEATGEEK_STATE_DIR" 2>/dev/null || true)
    TEST_RUNNER_MEATGEEK_VERIFY_CLAIM_CODE=$(echo "$claim" | jq -r 'select(.state=="unclaimed") | .claimCode // empty' 2>/dev/null || true)
    export TEST_RUNNER_MEATGEEK_VERIFY_CLAIM_CODE
    export TEST_RUNNER_MEATGEEK_VERIFY_DEVICE_ID="$MEATGEEK_DEVICE_ID"
    TEST_RUNNER_MEATGEEK_VERIFY_RUN_ID=$(basename "$VERIFY_RUN_DIR")
    export TEST_RUNNER_MEATGEEK_VERIFY_RUN_ID
    lock
    fresh_out "$out"
    # Readings for the whole test: --twin, so each carries the Cook the twin names.
    "$SIMDEVICE" --twin --count 150 --interval 2s --smoker 231 > "$out/simdevice.log" 2>&1 &
    sender=$!
    run_test testStartStopCook "$out" || rc=$?
    kill "$sender" 2>/dev/null || true
    unset TEST_RUNNER_MEATGEEK_VERIFY_CLAIM_CODE
    return $rc
  elif [ "$journey" = cuts-milestones ]; then
    drive_cuts_milestones "$out"
  else
    echo "usage: ios.sh drive cook-history|start-stop|cuts-milestones" >&2; exit 2
  fi
}

# #737: an open Cook screen follows cook_changed with no reload. Starts a Cook through the
# API on the Verification Device with a Milestone below simdevice's Food Port 1 (150 °F and
# climbing), runs testCutsMilestones in the background and paces it by its step lines:
# the Smoker Target change once the screen is open (PASS 2), Readings only once the screen
# shows the Milestone Pending (PASS 4), the acknowledge only once it shows Reached (PASS 5)
# and the last Reading has landed, so no Reading can be what shows it Acknowledged. Stops the
# Cook on every exit: a failed start, a failed step, Ctrl-C (an EXIT trap).
drive_cuts_milestones() {
  local out=$1 env devices leftover cook_id milestone_id body started tester rc=0
  local log="$VERIFY_RUN_DIR/state/testCutsMilestones.log"
  env=$("$HERE/device.sh") || exit 1
  eval "$env"
  devices=$("$HERE/verify.sh" api GET /devices | sed '$d')
  jq -e --arg d "$MEATGEEK_DEVICE_ID" '[.. | objects | select(.id? == $d)] | length > 0' <<<"$devices" >/dev/null \
    || { echo "precondition unmet: $MEATGEEK_DEVICE_ID is not this account's; run ios.sh drive start-stop once to claim it" >&2; exit 1; }
  lock
  fresh_out "$out"
  : > "$out/runner.log"
  note() { echo "$*" | tee -a "$out/runner.log"; }
  for leftover in $("$HERE/verify.sh" api GET '/cooks?limit=100' | sed '$d' \
      | jq -r --arg d "$MEATGEEK_DEVICE_ID" '.cooks[] | select(.status=="active" and .deviceId==$d) | .id'); do
    note "stopping a Cook an earlier run left on $MEATGEEK_DEVICE_ID: $leftover ($(stop_cook "$leftover"))"
  done
  cook_id=$(uuidgen | tr '[:upper:]' '[:lower:]')
  # Set before the start: a start that times out may still have made the Cook.
  CUTS_COOK_ID=$cook_id CUTS_OUT=$out CUTS_TESTER=
  trap 'cuts_cleanup' EXIT
  trap 'exit 130' INT TERM
  body=$(jq -nc --arg id "$cook_id" --arg name "verify ios cuts $(basename "$VERIFY_RUN_DIR")" --arg d "$MEATGEEK_DEVICE_ID" \
    '{id: $id, name: $name, deviceId: $d, smokerTarget: 225,
      cuts: [{id: "verify-brisket", name: "Brisket", meatType: "Brisket", foodPort: 1,
               milestones: [{id: "verify-wrap", temperature: 140, action: "Wrap"}]}]}')
  started=$("$HERE/verify.sh" api POST /cooks "$body")
  if ! [[ "$(tail -1 <<<"$started")" =~ ^HTTP\ 20[01]$ ]]; then
    echo "starting the Cook failed: $(tail -1 <<<"$started") $(sed '$d' <<<"$started" | head -c 300)" >&2; exit 1
  fi
  milestone_id=$(sed '$d' <<<"$started" | jq -r '(.data // .) | .cuts[0].milestones[0].id // empty')
  [ -n "$milestone_id" ] || { echo "the started Cook has no Milestone in its answer" >&2; exit 1; }
  note "started Cook $cook_id on $MEATGEEK_DEVICE_ID: Brisket on Food Port 1, Milestone $milestone_id at 140 °F (Wrap)"
  export TEST_RUNNER_MEATGEEK_VERIFY_DEVICE_ID="$MEATGEEK_DEVICE_ID"
  export TEST_RUNNER_MEATGEEK_VERIFY_COOK_ID="$cook_id"
  export TEST_RUNNER_MEATGEEK_VERIFY_MILESTONE_ID="$milestone_id"
  TEST_RUNNER_MEATGEEK_VERIFY_RUN_ID=$(basename "$VERIFY_RUN_DIR")
  export TEST_RUNNER_MEATGEEK_VERIFY_RUN_ID
  rm -f "$log"
  run_test testCutsMilestones "$out" &
  tester=$!
  CUTS_TESTER=$tester
  # Waits for the test's step line, or returns 1 once the test has ended without it.
  passed() {
    until grep -q "^PASS $1\\." "$log" 2>/dev/null; do
      kill -0 "$tester" 2>/dev/null || return 1
      sleep 2
    done
  }
  if passed 2; then
    # Another phone changing the Smoker Target: only cook_changed can show it (#760).
    local target
    target=$("$HERE/verify.sh" api PUT "/cooks/$cook_id/smoker-target" '{"smokerTarget":240}' | tail -1)
    note "the screen is open: set the Smoker Target to 240 °F through the API: $target"
    [[ "$target" =~ ^HTTP\ 2 ]] || note "the Smoker Target change failed ($target): step 3 cannot pass"
  fi
  if passed 4; then
    note "the screen shows the Milestone Pending: sending 20 Readings, 2 s apart"
    "$SIMDEVICE" --twin --count 20 --interval 2s --smoker 226 > "$out/simdevice.log" 2>&1 \
      || note "simdevice exited $? (see simdevice.log)"
    note "simdevice done: no more Readings"
    if passed 5; then
      # A Reading takes seconds from simdevice to the screen; let the last one land, so
      # only cook_changed can show the acknowledge.
      sleep 30
      local acked
      acked=$("$HERE/verify.sh" api POST "/cooks/$cook_id/milestones/$milestone_id/acknowledge" | tail -1)
      note "acknowledging Milestone $milestone_id through the API: $acked"
      [[ "$acked" =~ ^HTTP\ 2 ]] || note "the acknowledge failed ($acked): step 6 cannot pass"
    fi
  fi
  wait "$tester" || rc=$?
  CUTS_TESTER=
  cuts_stop_cook
  cat "$out/runner.log" >> "$out/steps.log" 2>/dev/null || true
  return $rc
}

# A Cook stop through the API, retried while it answers 503 DEVICE_TWIN_UPDATE_FAILED: the Cook
# is stopped but the Device's twin still names it (scripts/cook.mjs does the same for web.mjs).
stop_cook() {
  local id=$1 out status i
  for i in 1 2 3 4 5 6; do
    out=$("$HERE/verify.sh" api POST "/cooks/$id/stop")
    status=$(tail -n 1 <<<"$out")
    if [ "$status" != "HTTP 503" ] || ! grep -q DEVICE_TWIN_UPDATE_FAILED <<<"$out"; then break; fi
    if [ "$i" -lt 6 ]; then sleep 5; fi
  done
  if [ "$status" = "HTTP 503" ] && grep -q DEVICE_TWIN_UPDATE_FAILED <<<"$out"; then
    echo "$status: the Device's twin still names $id; run verify.sh api POST /cooks/$id/stop until it answers 200"
  else
    echo "$status"
  fi
}

# drive_cuts_milestones' Cook, stopped once: on the normal path, or from the EXIT trap.
cuts_stop_cook() {
  [ -n "${CUTS_COOK_ID:-}" ] || return 0
  local id=$CUTS_COOK_ID
  CUTS_COOK_ID=
  echo "stopped Cook $id: $(stop_cook "$id")" | tee -a "$CUTS_OUT/runner.log"
}

cuts_cleanup() {
  if [ -n "${CUTS_TESTER:-}" ]; then kill "$CUTS_TESTER" 2>/dev/null || true; fi
  cuts_stop_cook
  rm -rf "$REPO/dist/.verify/ios.lock"
}

cmd_stop() {
  need_run
  local udid
  udid=$(recorded_udid)
  if [ -n "$udid" ]; then
    xcrun simctl shutdown "$udid" 2>/dev/null || true
    xcrun simctl delete "$udid"
    rm -f "$(udid_file)"
    echo "deleted simulator $udid; evidence kept in $VERIFY_EVIDENCE_DIR"
  else
    echo "no simulator recorded for this run; evidence kept in ${VERIFY_EVIDENCE_DIR:-?}"
  fi
}

case "${1:-}" in
  launch) cmd_launch ;;
  doctor) cmd_doctor ;;
  drive) shift; cmd_drive "$@" ;;
  stop) cmd_stop ;;
  *) sed -n '2,10p' "$0"; exit 2 ;;
esac
