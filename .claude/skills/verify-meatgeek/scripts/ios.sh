#!/usr/bin/env bash
# Verification helper for the MeatGeek iOS app against the live dev backend.
# Needs VERIFY_RUN_DIR (eval "$(verify.sh run-dir)"), Xcode 26 and az signed in to dev.
#   ios.sh launch                 create and boot this run's own simulator, build the app and VerifyUITests (Debug)
#   ios.sh doctor                 read-only: Xcode, az, the API, this run's simulator booted and the build present
#   ios.sh drive cook-history     the Cooks tab lists the newest completed Cook; it opens and reads Completed
#   ios.sh drive start-stop       start a Cook on the Verification Device (device.sh), see a pushed Reading, stop it
#   ios.sh stop                   delete this run's simulator (by its recorded udid only); evidence stays
set -euo pipefail

REPO=$(git rev-parse --show-toplevel)
HERE="$(cd "$(dirname "$0")" && pwd)"
PROJECT="$REPO/apps/ios/MeatGeek.xcodeproj"
SIMDEVICE="$REPO/apps/data-pusher/dist/simdevice"
# Shared across runs so a rebuild is incremental; one iOS run at a time (the lock below).
DERIVED="$REPO/dist/.verify/ios-derived-data"

need_run() { [ -n "${VERIFY_RUN_DIR:-}" ] || { echo "VERIFY_RUN_DIR is not set: eval \"\$(verify.sh run-dir)\" first" >&2; exit 2; }; }
udid_file() { echo "$VERIFY_RUN_DIR/state/simulator.udid"; }
recorded_udid() { cat "$(udid_file)" 2>/dev/null || true; }
products() { ls -d "$DERIVED"/Build/Products/Debug-iphonesimulator/MeatGeek.app 2>/dev/null || true; }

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
    -configuration Debug -destination "id=$udid" -derivedDataPath "$DERIVED" -skipPackagePluginValidation \
    > "$VERIFY_RUN_DIR/state/ios-build.log" 2>&1 \
    || { tail -30 "$VERIFY_RUN_DIR/state/ios-build.log"; echo "build: FAIL (full log: $VERIFY_RUN_DIR/state/ios-build.log)" >&2; exit 1; }
  echo "ready: Debug build of $(git -C "$REPO" rev-parse --short HEAD)$(git -C "$REPO" diff --quiet -- apps/ios || echo ' + uncommitted apps/ios changes') for simulator $udid"
}

cmd_doctor() {
  local ok=1 udid state
  if xcodebuild -version >/dev/null 2>&1; then echo "ok   $(xcodebuild -version | head -1)"; else echo "FAIL no Xcode"; ok=0; fi
  "$HERE/verify.sh" doctor | grep -E '^(ok|FAIL)   (az|dev API)' || ok=0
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
      -destination "id=$udid" -derivedDataPath "$DERIVED" -resultBundlePath "$result" \
      -only-testing:"MeatGeekLiveUITests/VerifyUITests/$test"
  ) > "$VERIFY_RUN_DIR/state/$test.log" 2>&1 || rc=$?
  grep -E '^(PASS|FAIL|SKIP|METRIC) |^(Claimed|The cook screen|Stopping|No system alert|Step 4)' "$VERIFY_RUN_DIR/state/$test.log" \
    | tee "$out/steps.log" || true
  if grep -q "Test Case.*$test.*skipped" "$VERIFY_RUN_DIR/state/$test.log"; then
    echo "RESULT SKIP $(grep -m1 -o 'Test skipped.*' "$VERIFY_RUN_DIR/state/$test.log" || echo)"
    return 1
  fi
  xcrun xcresulttool export attachments --path "$result" --output-path "$out" >/dev/null 2>&1 || true
  # Name the files by the attachment names (manifest.json maps them).
  if [ -f "$out/manifest.json" ]; then
    jq -r '.[].attachments[] | "\(.exportedFileName)\t\(.suggestedHumanReadableName)"' "$out/manifest.json" \
      | while IFS="$(printf '\t')" read -r file name; do
          [ -f "$out/$file" ] && mv "$out/$file" "$out/$(echo "$name" | sed 's/_[0-9]*_[0-9A-F-]*\././')"
        done
  fi
  if grep -rlI 'eyJ[A-Za-z0-9_-]\{20,\}' "$out" "$VERIFY_RUN_DIR/state/$test.log" >/dev/null 2>&1; then
    echo "FAIL a token was found in the evidence or the log: deleting them" >&2
    rm -rf "$out" "$result" "$VERIFY_RUN_DIR/state/$test.log"
    exit 1
  fi
  if [ $rc = 0 ]; then echo "RESULT PASS ($out)"; else echo "RESULT FAIL (xcodebuild exit $rc; log $VERIFY_RUN_DIR/state/$test.log)"; fi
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
    run_test testCookHistory "$out"
  elif [ "$journey" = start-stop ]; then
    local env
    # Checked before anything changes, as device.mjs does. A missing binary made the silenced first call
    # below exit 127 with no output.
    [ -x "$SIMDEVICE" ] || { echo "precondition unmet: $SIMDEVICE is not built (make -C apps/data-pusher build)" >&2; exit 1; }
    env=$("$HERE/device.sh") || exit 1
    eval "$env"
    "$SIMDEVICE" --twin --count 0 >/dev/null 2>&1
    local claim sender rc=0
    claim=$("$SIMDEVICE" claim-code --state-dir "$MEATGEEK_STATE_DIR" 2>/dev/null || true)
    TEST_RUNNER_MEATGEEK_VERIFY_CLAIM_CODE=$(echo "$claim" | jq -r 'select(.state=="unclaimed") | .claimCode // empty' 2>/dev/null || true)
    export TEST_RUNNER_MEATGEEK_VERIFY_CLAIM_CODE
    export TEST_RUNNER_MEATGEEK_VERIFY_DEVICE_ID="$MEATGEEK_DEVICE_ID"
    TEST_RUNNER_MEATGEEK_VERIFY_RUN_ID=$(basename "$VERIFY_RUN_DIR")
    export TEST_RUNNER_MEATGEEK_VERIFY_RUN_ID
    lock
    mkdir -p "$out"
    # Readings for the whole test: --twin, so each carries the Cook the twin names.
    "$SIMDEVICE" --twin --count 150 --interval 2s --smoker 231 > "$out/simdevice.log" 2>&1 &
    sender=$!
    run_test testStartStopCook "$out" || rc=$?
    kill "$sender" 2>/dev/null || true
    unset TEST_RUNNER_MEATGEEK_VERIFY_CLAIM_CODE
    return $rc
  else
    echo "usage: ios.sh drive cook-history|start-stop" >&2; exit 2
  fi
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
