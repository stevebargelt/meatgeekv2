#!/usr/bin/env bash
# #1079: the live iOS proof's resolve step, for the Kit's called workflow
# ios-live-proof.yml (LIVE_PROOF_RESOLVE). The Kit runs it from main, never
# the pull request's code, in the trusted environment, with az signed in as
# the dev app-publish identity over OIDC (and ARM_* set, when the job sets
# them). The prove job, which runs the pull request's code, holds no Azure
# identity: everything Azure the proof needs before it starts is here.
#
#   1. reads dev's Terraform outputs (as Deploy Dev App's deploy job does):
#      the IoT hub's host name, the simulated device id, the DPS name and ID
#      scope, and the device metrics query endpoint;
#   2. keeps the iOS device, <simulated_device_id>-ios, enrolled: a hub
#      identity left from the SAS days is deleted (DPS recreates it), then
#      enrol-device.sh enrols the fixed device certificate,
#      live-proof-device.crt beside this script (`unchanged` on every run
#      after the first). Its key is the owner's: only LIVE_PROOF_ENV holds it
#      (IOS_DEVICE_KEY_B64), and only the prove job reads it;
#   3. prints the outputs on stdout as KEY=value lines, which the Kit hands
#      the prove and verify jobs as $LIVE_PROOF_RESOLVED:
#        IOT_HUB_HOSTNAME, SIMULATED_DEVICE_ID, DPS_NAME, DPS_ID_SCOPE,
#        DPS_HOST, DEVICE_METRICS_QUERY_ENDPOINT, IOS_DEVICE_ID
#      None is a secret. Everything else (Terraform, az, enrol-device.sh)
#      goes to stderr.
#
# Exits 0 with every line printed; 1 when an output is empty or could not be
# read, or the hub identity could not be read; 2 when the device certificate
# is missing (an owner step: see "Live iOS proof" in
# docs/development/live-acceptance.md). A command that fails otherwise (az,
# terraform init, enrol-device.sh) ends it with that command's own status.
#
# Optional, for its tests: LIVE_PROOF_DEVICE_CERT (the certificate, default
# beside this script), LIVE_PROOF_ENROL (enrol-device.sh),
# LIVE_PROOF_SKIP_EXTENSION=1 (skip `az extension add`).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
CERT="${LIVE_PROOF_DEVICE_CERT:-$REPO_ROOT/apps/ios/scripts/live-proof-device.crt}"
ENROL="${LIVE_PROOF_ENROL:-$REPO_ROOT/apps/data-pusher/deploy/enrol-device.sh}"

# stdout is the KEY=value lines alone: fd 3 is it, and every command's own
# stdout goes to stderr.
exec 3>&1 1>&2

note() { printf 'live-proof-resolve: %s\n' "$*" >&2; }
die() {
  local code=$1
  shift
  note "$*"
  exit "$code"
}

[ -f "$CERT" ] || die 2 "no device certificate at ${CERT#"$REPO_ROOT"/}: the owner makes the iOS device's fixed identity once (see \"Live iOS proof\" in docs/development/live-acceptance.md)"

# --- 1. dev's Terraform outputs --------------------------------------------
if [ -z "${ARM_SUBSCRIPTION_ID:-}" ]; then
  ARM_SUBSCRIPTION_ID="$(az account show --query id -o tsv)"
  export ARM_SUBSCRIPTION_ID
fi
export TF_IN_AUTOMATION=true TF_INPUT=0

(
  cd "$REPO_ROOT/apps/infrastructure"
  STATE_ACCOUNT="$(scripts/state-account-name.sh "$ARM_SUBSCRIPTION_ID")"
  terraform init -input=false -reconfigure -lockfile=readonly \
    -backend-config=environments/backend-dev.hcl \
    -backend-config="storage_account_name=$STATE_ACCOUNT"
)
# tf_output NAME: prints dev's Terraform output NAME; dies when it is empty
# or spans more than one line.
tf_output() {
  local value
  value="$(terraform -chdir="$REPO_ROOT/apps/infrastructure" output -raw "$1")"
  [ -n "$value" ] || die 1 "Terraform output $1 is empty or could not be read"
  case "$value" in *$'\n'* | *$'\r'*) die 1 "Terraform output $1 spans more than one line" ;; esac
  note "$1: $value"
  printf '%s' "$value"
}
HUB="$(tf_output iot_hub_hostname)"
SIMULATED_DEVICE_ID="$(tf_output simulated_device_id)"
DPS_NAME="$(tf_output dps_name)"
DPS_ID_SCOPE="$(tf_output dps_id_scope)"
METRICS_ENDPOINT="$(tf_output device_metrics_query_endpoint)"
DEVICE="$SIMULATED_DEVICE_ID-ios"
DPS_HOST="$DPS_NAME.azure-devices-provisioning.net"

# --- 2. the iOS device's enrolment -----------------------------------------
# Pinned, never latest: `az iot hub device-identity` and `az iot dps
# enrollment`, which enrol-device.sh calls.
[ "${LIVE_PROOF_SKIP_EXTENSION:-}" = 1 ] || az extension add --name azure-iot --version 1.0.0 --yes

err="$(mktemp)"
trap 'rm -f "$err"' EXIT
rc=0
auth="$(az iot hub device-identity show --hub-name "$HUB" --device-id "$DEVICE" \
  --auth-type login --query authentication.type -o tsv 2>"$err")" || rc=$?
if [ "$rc" -eq 0 ] && [ "$auth" = "sas" ]; then
  az iot hub device-identity delete --hub-name "$HUB" --device-id "$DEVICE" --auth-type login -o none
  note "migrated $DEVICE (deleted its SAS identity)"
elif [ "$rc" -eq 0 ] || [ "$rc" -eq 3 ] || grep -q 'DeviceNotFound' "$err"; then
  note "hub identity ok: $DEVICE"
else
  cat "$err" >&2
  die 1 "az iot hub device-identity show for $DEVICE failed (exit $rc), and not because the device is missing"
fi
"$ENROL" --device-id "$DEVICE" --certificate "$CERT" --auth-type login --dps "$DPS_HOST" --hub "$HUB"

# --- 3. the outputs ----------------------------------------------------------
{
  printf 'IOT_HUB_HOSTNAME=%s\n' "$HUB"
  printf 'SIMULATED_DEVICE_ID=%s\n' "$SIMULATED_DEVICE_ID"
  printf 'DPS_NAME=%s\n' "$DPS_NAME"
  printf 'DPS_ID_SCOPE=%s\n' "$DPS_ID_SCOPE"
  printf 'DPS_HOST=%s\n' "$DPS_HOST"
  printf 'DEVICE_METRICS_QUERY_ENDPOINT=%s\n' "$METRICS_ENDPOINT"
  printf 'IOS_DEVICE_ID=%s\n' "$DEVICE"
} >&3
