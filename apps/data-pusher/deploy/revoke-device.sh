#!/usr/bin/env bash
#
# revoke-device.sh — revoke a lost device, so IoT Hub accepts nothing more
# from it (HAR-135).
#
# It disables the device's DPS enrollment (the device cannot register again)
# and its IoT Hub device identity (a disabled identity is refused at connect,
# and IoT Hub drops its open connections), and removes the Device's telemetry
# certificate from the device-telemetry app (#585), so the Pi's collector can
# no longer sign in to Azure Monitor. It deletes nothing in IoT Hub or DPS,
# and it does not touch the API's ownership record: release the device in the
# web app. Release, in turn, leaves the certificate in place.
#
# See README.md in this directory for options, examples and exit codes.

set -euo pipefail

# shellcheck disable=SC2034  # read by device-common.sh, sourced below
PROG=revoke-device.sh
# shellcheck source=device-common.sh
. "$(dirname "${BASH_SOURCE[0]}")/device-common.sh"

usage() {
  cat <<'EOF'
usage: revoke-device.sh --device-id <id> [options]

Disables the device's DPS enrollment and its IoT Hub device identity
(status disabled, reason "revoked"), and removes the certificates named by the
device id from the <prefix>-device-telemetry Entra app (<prefix> is the
resource group without -rg). Running it again changes nothing.

  --device-id <id>         the device id (= DPS enrollment id)
  --resource-group <name>  default meatgeek-v2-dev-rg
  --dps <name|host>        default: the only DPS in the resource group
  --hub <name|host>        default: the only IoT hub in the resource group.
                           A host name (with a dot) for --dps or --hub is
                           used as given, with no ARM lookup and no
                           --resource-group; it needs --auth-type login.
                           With one, pass --resource-group (it names the
                           device-telemetry app) or --skip-telemetry
  --auth-type key|login    passed to az iot; default key
  --skip-telemetry         leave the device-telemetry app alone (for an
                           identity with no Microsoft Graph access, such as
                           CI's, whose devices have no telemetry certificate)

Result (stdout, one line): "revoked <id>" or "already revoked <id>", with
"(no DPS enrollment)" or "(no IoT hub device identity)" when one is missing.

Exit codes: 0 success, 2 usage, 3 no such device (neither exists),
1 anything else.
EOF
}

SKIP_TELEMETRY=0
RESOURCE_GROUP_GIVEN=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --skip-telemetry)
      SKIP_TELEMETRY=1
      shift
      ;;
    --resource-group)
      RESOURCE_GROUP_GIVEN=1
      parse_common_option "$1" "${2:-}"
      shift 2
      ;;
    --*)
      parse_common_option "$1" "${2:-}" || usage_error "unknown option $1"
      shift 2
      ;;
    *) usage_error "unexpected argument $1" ;;
  esac
done

validate_common_options
if [[ $SKIP_TELEMETRY -eq 0 ]]; then
  # A host name says nothing about the environment, so the default resource
  # group (dev) would name the wrong app for any other one.
  if [[ $RESOURCE_GROUP_GIVEN -eq 0 ]] && { is_host_name "$DPS_NAME" || is_host_name "$HUB_NAME"; }; then
    usage_error "with a host name for --dps or --hub, pass --resource-group to name the device-telemetry app's environment, or --skip-telemetry to leave it alone"
  fi
  telemetry_app_name ||
    usage_error "--resource-group '$RESOURCE_GROUP' does not end in -rg, so the device-telemetry app's name is unknown; pass --skip-telemetry to leave it alone"
fi
require_az
resolve_dps
resolve_hub
read_enrollment
read_identity

if [[ "$ENROLLMENT_STATE" == "missing" && "$IDENTITY_STATE" == "missing" ]]; then
  die "$EXIT_NOT_FOUND" "no such device $DEVICE_ID: no DPS enrollment in $DPS_NAME and no device identity in $HUB_NAME"
fi

# Everything is read before anything changes. The Device's telemetry
# certificates are those named by its device id (onboard-pi.sh adds them so);
# the list is the app object's keyCredentials, one object, not a paged list.
TELEMETRY_KEYS=()
if [[ $SKIP_TELEMETRY -eq 0 ]]; then
  find_telemetry_app
  [[ -n "$TELEMETRY_APP_ID" ]] ||
    die 1 "there is no Entra app named $TELEMETRY_APP; pass --skip-telemetry if this environment has none"
  az_write "ad app credential list" ad app credential list --id "$TELEMETRY_APP_ID" --cert \
    --query "[?displayName=='$DEVICE_ID'].keyId" --output tsv
  while IFS= read -r key_id; do
    key_id=$(tr -d '[:space:]' <<<"$key_id")
    [[ -n "$key_id" ]] && TELEMETRY_KEYS+=("$key_id")
  done <<<"$AZ_OUT"
fi

changed=0

# The enrollment first: once it is disabled the device cannot register again,
# even if the hub update below fails.
if [[ "$ENROLLMENT_STATE" == "enabled" ]]; then
  az_write "iot dps enrollment update" iot dps enrollment update \
    "${DPS_ARGS[@]}" \
    --enrollment-id "$DEVICE_ID" --auth-type "$AUTH_TYPE" \
    --provisioning-status disabled --output none
  log "disabled the DPS enrollment $DEVICE_ID in $DPS_NAME"
  changed=1
fi

if [[ "$IDENTITY_STATE" == "enabled" ]]; then
  set_identity_status disabled revoked
  log "disabled the device identity $DEVICE_ID in $HUB_NAME"
  changed=1
fi

# The certificates last: the hub and DPS refusing the device matter most. A
# failure here leaves the device disabled, and a re-run removes the rest.
for key_id in ${TELEMETRY_KEYS[@]+"${TELEMETRY_KEYS[@]}"}; do
  az_write "ad app credential delete" ad app credential delete --id "$TELEMETRY_APP_ID" \
    --key-id "$key_id" --cert
  log "removed $DEVICE_ID's telemetry certificate (keyId $key_id) from $TELEMETRY_APP"
  changed=1
done
if [[ $SKIP_TELEMETRY -eq 0 && ${#TELEMETRY_KEYS[@]} -eq 0 ]]; then
  log "no telemetry certificate for $DEVICE_ID on $TELEMETRY_APP"
fi

note=""
if [[ "$ENROLLMENT_STATE" == "missing" ]]; then
  log "there is no DPS enrollment $DEVICE_ID in $DPS_NAME"
  note=" (no DPS enrollment)"
elif [[ "$IDENTITY_STATE" == "missing" ]]; then
  log "there is no device identity $DEVICE_ID in $HUB_NAME"
  note=" (no IoT hub device identity)"
fi

if [[ $changed -eq 1 ]]; then
  echo "revoked $DEVICE_ID$note"
else
  echo "already revoked $DEVICE_ID$note"
fi
