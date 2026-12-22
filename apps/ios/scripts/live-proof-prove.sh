#!/usr/bin/env bash
# #1079: the live iOS proof's prove step, for the Kit's called workflow
# ios-live-proof.yml (LIVE_PROOF_PROVE). The Kit runs it on its macOS runner
# at the commit under proof (a pull request's head, or main after a dev
# deploy), in the `live-proof` environment, whose one secret is LIVE_PROOF_ENV.
# It holds no Azure identity: live-proof-resolve.sh did the Azure work before
# it, and live-proof-verify.sh checks the metrics after it.
#
# Inputs, from the Kit:
#   LIVE_PROOF_ACCOUNT   file of KEY=value lines (LIVE_PROOF_ENV):
#       ACCEPTANCE_USER_UPN, ACCEPTANCE_USER_PASSWORD,
#       ACCEPTANCE_USER_TOTP_SECRET   the acceptance user
#       IOS_DEVICE_KEY_B64            the iOS device's fixed private key (the
#                                     PEM `simdevice identity init` wrote,
#                                     base64 on one line); its certificate is
#                                     live-proof-device.crt beside this script
#   LIVE_PROOF_RESOLVED  file of KEY=value lines from live-proof-resolve.sh
#   LIVE_PROOF_EVIDENCE  folder the Kit uploads: screenshots and summary.md only
#   LIVE_PROOF_SHA, LIVE_PROOF_PR   the commit, and its pull request (optional)
# The acceptance user is read from the account file only: an
# ACCEPTANCE_USER_* variable in the environment is ignored.
#
#   1. checks its inputs, naming every missing key (exit 2);
#   2. writes the device's identity (key from the account, certificate from
#      the repository) into a temporary state dir, key mode 0600;
#   3. installs the npm dependencies (the leak check and the Device driver),
#      builds simdevice and registers the device with DPS (its own TLS
#      identity, no Azure login);
#   4. runs run-live-proof.sh, its raw output to a temporary file; prints at
#      once only its PASS/FAIL/SKIP, METRIC and runner lines;
#   5. runs the leak check over that output; only when it is clean, prints
#      the whole output (in a collapsed group), exports
#      the proof's named screenshots (never the xcresult) and writes
#      summary.md, both into $LIVE_PROOF_EVIDENCE. summary.md carries the
#      PASS/FAIL lines and, #992, whether the sign-in needed its retry
#      (`METRIC ios-sign-in-retries`): the Kit's job cannot comment on issues.
#
# Exits 2 for a missing or bad input (a key, the certificate, a key that is
# not a base64 PEM); 1 when the DPS registration failed or the leak check did
# not pass; a setup command's own status when it failed (npm ci, the
# simdevice build). Otherwise run-live-proof.sh's status, turned to 1 when
# it passed but the screenshots could not be exported or lack the
# pushed-reading one.
#
# Optional, for its tests: LIVE_PROOF_SIMDEVICE_BIN (a built simdevice: skip
# npm ci and the build), LIVE_PROOF_RUNNER (run-live-proof.sh),
# LIVE_PROOF_DEVICE_CERT (the certificate), LIVE_PROOF_LEAK_CHECK (a command
# run with the log's path in place of the leak check, which loads otplib from
# the npm ci the tests skip).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/../../.." && pwd)"
# shellcheck source=live-proof-env.sh
. "$HERE/live-proof-env.sh"

note() { printf 'live-proof-prove: %s\n' "$*"; }
usage_fail() {
  printf 'live-proof-prove: %s\n' "$*" >&2
  exit 2
}

# --- 1. inputs ------------------------------------------------------------------
# Never from the environment: only the account file.
unset ACCEPTANCE_USER_UPN ACCEPTANCE_USER_PASSWORD ACCEPTANCE_USER_TOTP_SECRET

for name in LIVE_PROOF_ACCOUNT LIVE_PROOF_RESOLVED LIVE_PROOF_EVIDENCE; do
  [ -n "${!name:-}" ] || usage_fail "$name is not set"
done
[ -f "$LIVE_PROOF_ACCOUNT" ] || usage_fail "LIVE_PROOF_ACCOUNT is not a file"
[ -f "$LIVE_PROOF_RESOLVED" ] || usage_fail "LIVE_PROOF_RESOLVED is not a file"
mkdir -p "$LIVE_PROOF_EVIDENCE"

ACCOUNT_KEYS=(ACCEPTANCE_USER_UPN ACCEPTANCE_USER_PASSWORD ACCEPTANCE_USER_TOTP_SECRET IOS_DEVICE_KEY_B64)
RESOLVED_KEYS=(IOS_DEVICE_ID DPS_ID_SCOPE)
missing="$(kv_missing "$LIVE_PROOF_ACCOUNT" "${ACCOUNT_KEYS[@]}")"
[ -z "$missing" ] || usage_fail "the account file (LIVE_PROOF_ENV) lacks: $missing (see \"Live iOS proof\" in docs/development/live-acceptance.md)"
missing="$(kv_missing "$LIVE_PROOF_RESOLVED" "${RESOLVED_KEYS[@]}")"
[ -z "$missing" ] || usage_fail "the resolved file lacks: $missing (live-proof-resolve.sh prints them)"
CERT="${LIVE_PROOF_DEVICE_CERT:-$HERE/live-proof-device.crt}"
[ -f "$CERT" ] || usage_fail "no device certificate at apps/ios/scripts/live-proof-device.crt (an owner step: see \"Live iOS proof\" in docs/development/live-acceptance.md)"

ACCEPTANCE_USER_UPN="$(kv_get "$LIVE_PROOF_ACCOUNT" ACCEPTANCE_USER_UPN)"
ACCEPTANCE_USER_PASSWORD="$(kv_get "$LIVE_PROOF_ACCOUNT" ACCEPTANCE_USER_PASSWORD)"
ACCEPTANCE_USER_TOTP_SECRET="$(kv_get "$LIVE_PROOF_ACCOUNT" ACCEPTANCE_USER_TOTP_SECRET)"
ACCEPTANCE_IOS_DEVICE_ID="$(kv_get "$LIVE_PROOF_RESOLVED" IOS_DEVICE_ID)"
ACCEPTANCE_DPS_ID_SCOPE="$(kv_get "$LIVE_PROOF_RESOLVED" DPS_ID_SCOPE)"
export ACCEPTANCE_USER_UPN ACCEPTANCE_USER_PASSWORD ACCEPTANCE_USER_TOTP_SECRET \
  ACCEPTANCE_IOS_DEVICE_ID ACCEPTANCE_DPS_ID_SCOPE
# GitHub masks a multi-line secret (LIVE_PROOF_ENV) line by line, so a whole
# `KEY=value` line, never the value alone: mask each secret value before any
# command (simdevice, npm, the proof) can print it.
if [ -n "${GITHUB_ACTIONS:-}" ]; then
  for secret in "$ACCEPTANCE_USER_PASSWORD" "$ACCEPTANCE_USER_TOTP_SECRET" \
    "$(kv_get "$LIVE_PROOF_ACCOUNT" IOS_DEVICE_KEY_B64)"; do
    printf '::add-mask::%s\n' "$secret"
  done
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# --- 2. the device's identity ---------------------------------------------------
ACCEPTANCE_IOS_STATE_DIR="$work/devices/$ACCEPTANCE_IOS_DEVICE_ID"
mkdir -p "$ACCEPTANCE_IOS_STATE_DIR/identity"
chmod 700 "$ACCEPTANCE_IOS_STATE_DIR/identity"
(
  umask 077
  kv_get "$LIVE_PROOF_ACCOUNT" IOS_DEVICE_KEY_B64 | /usr/bin/base64 -d >"$ACCEPTANCE_IOS_STATE_DIR/identity/device.key" 2>/dev/null
) || usage_fail "IOS_DEVICE_KEY_B64 is not base64"
grep -q 'PRIVATE KEY-----' "$ACCEPTANCE_IOS_STATE_DIR/identity/device.key" ||
  usage_fail "IOS_DEVICE_KEY_B64 is not a base64 PEM private key"
cp "$CERT" "$ACCEPTANCE_IOS_STATE_DIR/identity/device.crt"
export ACCEPTANCE_IOS_STATE_DIR

# --- 3. dependencies, simdevice, the device's registration ----------------------
cd "$REPO_ROOT"
if [ -n "${LIVE_PROOF_SIMDEVICE_BIN:-}" ]; then
  ACCEPTANCE_SIMDEVICE_BIN="$LIVE_PROOF_SIMDEVICE_BIN"
else
  # As ios.yml's build job: Xcode 26.6 when the runner has it.
  if [ -z "${DEVELOPER_DIR:-}" ] && [ -d /Applications/Xcode_26.6.app ]; then
    export DEVELOPER_DIR=/Applications/Xcode_26.6.app/Contents/Developer
  fi
  export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
  corepack npm ci
  .github/scripts/build-simdevice.sh
  ACCEPTANCE_SIMDEVICE_BIN="$REPO_ROOT/apps/data-pusher/dist/simdevice"
fi
export ACCEPTANCE_SIMDEVICE_BIN

if MEATGEEK_DEVICE_ID="$ACCEPTANCE_IOS_DEVICE_ID" MEATGEEK_STATE_DIR="$ACCEPTANCE_IOS_STATE_DIR" \
  MEATGEEK_DPS_ID_SCOPE="$ACCEPTANCE_DPS_ID_SCOPE" \
  "$ACCEPTANCE_SIMDEVICE_BIN" --twin --count 0 --timeout 6m >/dev/null 2>"$work/register.log"; then
  note "registered $ACCEPTANCE_IOS_DEVICE_ID"
  # #925: how long DPS took to assign.
  grep -o 'enrolment: [^"]* assigned after [0-9]* s' "$work/register.log" || true
else
  printf 'live-proof-prove: simdevice could not register device %s with DPS:\n' "$ACCEPTANCE_IOS_DEVICE_ID" >&2
  cat "$work/register.log" >&2
  exit 1
fi

# --- 4. the proof -----------------------------------------------------------------
export ACCEPTANCE_RUN_ID="${GITHUB_RUN_ID:-${LIVE_PROOF_SHA:-}}"
export IOS_LIVE_RESULT_BUNDLE="$work/ios-acceptance.xcresult"
export IOS_LIVE_DERIVED_DATA="${RUNNER_TEMP:-$work}/DerivedData"
LOG="$work/ios-acceptance.log"
rc=0
"${LIVE_PROOF_RUNNER:-$HERE/run-live-proof.sh}" >"$LOG" 2>&1 || rc=$?
grep -E '^(PASS|FAIL|SKIP) |^METRIC |^run-live-proof: |^ *Executed [0-9]+ tests?' "$LOG" || true

# --- 5. leak check, then evidence ---------------------------------------------------
# The HAR-44-style leak check over the raw output: no password, TOTP secret or
# code, claim code, PEM private key block. Exit 0 clean, 1 a finding, 2 it
# could not finish. Nothing reaches the evidence folder unless it is clean.
leak=0
if [ -n "${LIVE_PROOF_LEAK_CHECK:-}" ]; then
  "$LIVE_PROOF_LEAK_CHECK" "$LOG" || leak=$?
else
  node .github/scripts/web-acceptance-leak-check.cjs "$LOG" || leak=$?
fi
if [ "$leak" -ne 0 ]; then
  printf 'live-proof-prove: the leak check did not pass (exit %s): no evidence is written\n' "$leak" >&2
  exit 1
fi
# As the old workflow's "Print the proof's full output": only once the leak
# check found nothing in it.
echo "::group::The proof's full output (the leak check found nothing in it)"
cat "$LOG"
echo "::endgroup::"

if [ -d "$IOS_LIVE_RESULT_BUNDLE" ]; then
  all="$work/attachments"
  mkdir -p "$all"
  # Only the screenshots the proof itself takes, by name. XCTest's text dumps
  # of the screen can hold a field's value: never copied. An export that
  # fails fails the run, but never before summary.md is written: the summary
  # (and its #992 retry line) is what a red run is read from.
  if ! xcrun xcresulttool export attachments --path "$IOS_LIVE_RESULT_BUNDLE" --output-path "$all" >/dev/null ||
    ! /usr/bin/python3 -I - "$all" "$LIVE_PROOF_EVIDENCE" <<'PY'
import json, os, re, shutil, sys
src, out = sys.argv[1], sys.argv[2]
names = ("1-devices-tab", "2-cook-pushed-reading", "2b-chart-caught-up", "2c-panel-left-live", "3-cook-ended", "failure")
for test in json.load(open(os.path.join(src, "manifest.json"))):
    for a in test.get("attachments", []):
        name = re.sub(r"_\d+_[0-9A-F-]{36}\.png$", "", a.get("suggestedHumanReadableName", ""))
        if name in names and a["exportedFileName"].endswith(".png"):
            shutil.copyfile(os.path.join(src, a["exportedFileName"]), os.path.join(out, name + ".png"))
            print(f"screenshot: {name}.png")
PY
  then
    printf 'live-proof-prove: could not export the screenshots from the result bundle\n' >&2
    [ "$rc" -ne 0 ] || rc=1
  fi
fi
# A proof that reached testing and passed has its pushed-reading screenshot.
if [ "$rc" -eq 0 ] && [ -d "$IOS_LIVE_RESULT_BUNDLE" ] && [ ! -f "$LIVE_PROOF_EVIDENCE/2-cook-pushed-reading.png" ]; then
  printf 'live-proof-prove: the proof passed but its pushed-reading screenshot is not in the result bundle\n' >&2
  rc=1
fi

retries="$(sed -n 's/^METRIC ios-sign-in-retries \([01]\)$/\1/p' "$LOG" | tail -n 1)"
{
  echo "## Live iOS proof: the app in the simulator, against dev"
  echo
  echo "Commit \`${LIVE_PROOF_SHA:-unknown}\`${LIVE_PROOF_PR:+, pull request #$LIVE_PROOF_PR}"
  echo
  if [ "${retries:-0}" = 1 ]; then
    echo "**Sign-in retry (#992):** step 1 failed on Microsoft's side and the proof ran once more."
  else
    echo "Sign-in retry (#992): not needed."
  fi
  echo
  echo '```'
  grep -E '^(PASS|FAIL|SKIP) |^METRIC ' "$LOG" || echo "The proof printed no step lines; see the job log."
  echo '```'
} >"$LIVE_PROOF_EVIDENCE/summary.md"
[ -z "${GITHUB_STEP_SUMMARY:-}" ] || cat "$LIVE_PROOF_EVIDENCE/summary.md" >>"$GITHUB_STEP_SUMMARY"

exit "$rc"
