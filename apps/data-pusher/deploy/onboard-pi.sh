#!/usr/bin/env bash
#
# onboard-pi.sh — from the owner's laptop, take a fresh Raspberry Pi to a
# running, enrolled MeatGeek device and print its claim code (HAR-144).
#
#   preflight  (laptop and Pi, read only) go, az, the azure-iot extension, one
#              DPS and one hub, the device-telemetry app and the OTLP
#              ingestion endpoints, ssh, an aarch64 Pi with SPI on
#   build      the controller and the pusher for linux/arm64, CGO off, and the
#              collector: the release's arm64 binary, checked against its
#              SHA256SUMS (or --collector)
#   install    (Pi, sudo) remote-install.sh install: user, binaries, udev
#              rule, I2C, units, the device identity, the collector and the
#              Device's RSA telemetry key; starts the controller
#   enrol      (laptop) enrol-device.sh with the certificate the Pi printed,
#              then the telemetry certificate added to the device-telemetry
#              app, named by the device id (#584)
#   start      (Pi, sudo) remote-install.sh start: the collector's env file
#              and the collector, the pusher's env file, the pusher, and its
#              claim code once it has registered
#
# Safe to run again: a second run changes nothing on a set-up Pi except
# restarting the collector and the pusher, and prints the same device id and
# a valid code. On a Pi enrolled before #584 it turns telemetry on.
# See docs/devices/runbook.md.

set -euo pipefail

# shellcheck disable=SC2034  # read by device-common.sh, sourced below
PROG=onboard-pi.sh
DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=device-common.sh
. "$DIR/device-common.sh"

REPO=$(cd "$DIR/../../.." && pwd)
WEB_ORIGIN="https://meatgeekv2-web.vercel.app"
REMOTE_DIR=/tmp/meatgeek-onboard
readonly CLAIM_BEGIN=MEATGEEK-CLAIM-BEGIN
readonly CLAIM_END=MEATGEEK-CLAIM-END
readonly EXIT_REBOOT=4
readonly EXIT_TIMEOUT=5
readonly RELEASES=https://github.com/stevebargelt/meatgeekv2/releases/download
COLLECTOR=""

usage() {
  cat <<'EOF'
usage: onboard-pi.sh <user@host> [options]

Takes a fresh Raspberry Pi (64-bit Debian, SPI on, key-based ssh) to a
running, enrolled MeatGeek device and prints its claim code. Run it from a
checkout of the repository on your laptop. ssh asks for the Pi's sudo
password twice: once to install, once to start the pusher.

  --device-id <id>         default: meatgeek- and the last 8 hex digits of the
                           Pi's serial number
  --resource-group <name>  default meatgeek-v2-dev-rg
  --web-origin <url>       default https://meatgeekv2-web.vercel.app
  --dps <name>             default: the only DPS in the resource group
  --hub <name>             default: the only IoT hub in the resource group
  --auth-type key|login    passed to enrol-device.sh; default key
  --collector <path>       the collector binary to install (linux/arm64, e.g.
                           from apps/collector/build.sh arm64); default: the
                           collector-v<version> release, checked against its
                           SHA256SUMS

The collector signs in to Azure Monitor as the <prefix>-device-telemetry app
(bootstrap creates it; <prefix> is the resource group without -rg) with an RSA
certificate the Pi makes; this script adds that certificate to the app, so
the Azure CLI's account needs to be an owner of the app.

REINSTATE=1 passes through to enrol-device.sh, to bring back a revoked device.

Exit codes: 0 done (the claim code, or "already claimed", is printed),
2 usage, 4 the Pi must reboot (I2C was just turned on) or the device is
revoked, 5 the pusher did not register with DPS in time, 1 anything else
(a failed preflight check prints the command that fixes it).
EOF
}

HOST=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --web-origin)
      [[ $# -ge 2 && -n "$2" ]] || usage_error "--web-origin needs a value"
      WEB_ORIGIN=${2%/}
      shift 2
      ;;
    --collector)
      [[ $# -ge 2 && -n "$2" ]] || usage_error "--collector needs a value"
      COLLECTOR=$2
      shift 2
      ;;
    --*)
      parse_common_option "$1" "${2:-}" || usage_error "unknown option $1"
      shift 2
      ;;
    -*) usage_error "unknown option $1" ;;
    *)
      [[ -z "$HOST" ]] || usage_error "unexpected argument $1"
      HOST=$1
      shift
      ;;
  esac
done

[[ -n "$HOST" ]] || usage_error "the Pi's <user@host> is required"
[[ "$HOST" =~ ^[A-Za-z0-9._@:%-]+$ && "$HOST" != -* ]] || usage_error "'$HOST' is not a user@host"
case "$AUTH_TYPE" in
  key | login) ;;
  *) usage_error "--auth-type must be 'key' or 'login', not '$AUTH_TYPE'" ;;
esac
for value in "$DPS_NAME" "$HUB_NAME"; do
  ! is_host_name "$value" || usage_error "pass --dps and --hub as resource names, not host names: the ID scope is read from the DPS resource"
done
valid_id() { [[ "$1" =~ ^[A-Za-z0-9._:-]{1,128}$ ]]; }
if [[ -n "$DEVICE_ID" ]] && ! valid_id "$DEVICE_ID"; then
  usage_error "device id '$DEVICE_ID' is not valid: use 1 to 128 letters, digits, '-', '.', '_' or ':'"
fi
[[ -z "$COLLECTOR" || -f "$COLLECTOR" ]] || usage_error "--collector $COLLECTOR is not a file"
# meatgeek-v2-dev-rg holds meatgeek-v2-dev-otlp-dce and the rest; the
# device-telemetry app is meatgeek-v2-dev-device-telemetry.
PREFIX=${RESOURCE_GROUP%-rg}
[[ "$PREFIX" != "$RESOURCE_GROUP" && -n "$PREFIX" ]] ||
  usage_error "--resource-group '$RESOURCE_GROUP' does not end in -rg, so the telemetry resources' names are unknown"

say() { printf '==> %s\n' "$*" >&2; }
# fail <fix> <message>: a failed check, and the one command that fixes it.
fail() {
  log "$2"
  printf '  fix: %s\n' "$1" >&2
  exit 1
}

SSH=(ssh -o BatchMode=yes)
remote() { "${SSH[@]}" "$HOST" "$@"; }

# --- preflight: changes nothing ------------------------------------------------

say "preflight"

# version_lt a b: dotted version a is older than b.
version_lt() {
  [[ "$1" != "$2" ]] &&
    [[ "$(printf '%s\n%s\n' "$1" "$2" | sort -t. -k1,1n -k2,2n -k3,3n | head -n 1)" == "$1" ]]
}

command -v go >/dev/null 2>&1 || fail "brew install go" "Go is not installed"
# The newer `go` directive of the two modules.
need_go=0
for mod in "$REPO/apps/device-controller/go.mod" "$REPO/apps/data-pusher/go.mod"; do
  v=$(sed -n 's/^go[[:space:]]\{1,\}\([0-9][0-9.]*\).*/\1/p' "$mod" | head -n 1)
  [[ -n "$v" ]] || die 1 "cannot read the go version in $mod"
  if version_lt "$need_go" "$v"; then need_go=$v; fi
done
have_go=$(go env GOVERSION 2>/dev/null) || have_go=""
have_go=${have_go#go}
have_go=${have_go%%[!0-9.]*}
if [[ -z "$have_go" ]] || version_lt "$have_go" "$need_go"; then
  fail "brew upgrade go" "Go ${have_go:-(unknown version)} is older than $need_go, which go.mod needs"
fi

command -v az >/dev/null 2>&1 || fail "brew install azure-cli" "the Azure CLI (az) is not installed"
az account show --output none >/dev/null 2>&1 || fail "az login" "the Azure CLI is not signed in"
az extension show --name azure-iot --output none >/dev/null 2>&1 ||
  fail "az extension add --name azure-iot" "the azure-iot extension for the Azure CLI is not installed"
resolve_dps
resolve_hub
az_call "iot dps show (ID scope)" iot dps show --name "$DPS_NAME" --resource-group "$RESOURCE_GROUP" \
  --query properties.idScope --output tsv
[[ $AZ_RC -eq 0 ]] || az_fail
ID_SCOPE=$(tr -d '[:space:]' <<<"$AZ_OUT")
[[ "$ID_SCOPE" =~ ^[A-Za-z0-9]{1,64}$ ]] || die 1 "DPS $DPS_NAME returned no usable ID scope ('$ID_SCOPE')"

# Telemetry (#584): where the collector signs in, and where it sends.
readonly UUID_RE='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
az_write "account show (tenant)" account show --query tenantId --output tsv
TENANT_ID=$(tr -d '[:space:]' <<<"$AZ_OUT")
[[ "$TENANT_ID" =~ $UUID_RE ]] || die 1 "the Azure CLI's account has no usable tenant id ('$TENANT_ID')"
TELEMETRY_APP=$PREFIX-device-telemetry
az_write "ad app list ($TELEMETRY_APP)" ad app list --display-name "$TELEMETRY_APP" \
  --query "[?displayName=='$TELEMETRY_APP'].appId" --output tsv
TELEMETRY_APP_ID=$(tr -d '[:space:]' <<<"$AZ_OUT")
[[ -n "$TELEMETRY_APP_ID" ]] ||
  fail "bash apps/infrastructure/bootstrap/bootstrap.sh" "there is no Entra app named $TELEMETRY_APP"
[[ "$TELEMETRY_APP_ID" =~ $UUID_RE ]] ||
  die 1 "more than one Entra app is named $TELEMETRY_APP, or its appId is not a UUID ('$TELEMETRY_APP_ID')"

# resource_property <type> <name> <query>: one property of a resource in the
# group, or a failure that names the Terraform setting that creates it.
resource_property() {
  local type=$1 name=$2 query=$3 value
  az_call "resource show ($name)" resource show --resource-group "$RESOURCE_GROUP" --name "$name" \
    --resource-type "$type" --query "$query" --output tsv
  if [[ $AZ_RC -ne 0 ]] && az_not_found; then
    die 1 "$name is not in $RESOURCE_GROUP: the environment's Terraform has not turned on Device telemetry (enable_native_otlp, device_metrics_enabled)"
  fi
  [[ $AZ_RC -eq 0 ]] || az_fail
  # One value, trimmed; az prints a null as None.
  value=$(sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' <<<"$AZ_OUT")
  [[ "$value" =~ ^[A-Za-z0-9:/._-]+$ && "$value" != None && "$value" != null ]] ||
    die 1 "$name returned no usable $query ('$value')"
  printf '%s' "${value%/}"
}
DCE=Microsoft.Insights/dataCollectionEndpoints
DCR=Microsoft.Insights/dataCollectionRules
# The same URLs as the Terraform outputs otlp_traces_endpoint,
# otlp_logs_endpoint and device_metrics_otlp_endpoint.
otlp_host=$(resource_property "$DCE" "$PREFIX-otlp-dce" properties.logsIngestion.endpoint)
otlp_dcr=$(resource_property "$DCR" "$PREFIX-otlp-dcr" properties.immutableId)
metrics_host=$(resource_property "$DCE" "$PREFIX-otlp-metrics-dce" properties.metricsIngestion.endpoint)
metrics_dcr=$(resource_property "$DCR" "$PREFIX-otlp-metrics-dcr" properties.immutableId)
TRACES_ENDPOINT=$otlp_host/dataCollectionRules/$otlp_dcr/streams/Microsoft-OTLP-Traces/otlp/v1/traces
LOGS_ENDPOINT=$otlp_host/dataCollectionRules/$otlp_dcr/streams/Microsoft-OTLP-Logs/otlp/v1/logs
METRICS_ENDPOINT=$metrics_host/datacollectionRules/$metrics_dcr/streams/Custom-Metrics-Otel/otlp/v1/metrics

COLLECTOR_VERSION=$(sed -n 's/^BUILDER_VERSION=\([0-9][0-9.]*\)$/\1/p' "$REPO/apps/collector/build.sh" | head -n 1)
[[ -n "$COLLECTOR_VERSION" ]] || die 1 "cannot read BUILDER_VERSION in apps/collector/build.sh"
if [[ -z "$COLLECTOR" ]]; then
  command -v curl >/dev/null 2>&1 || fail "brew install curl" "curl is not installed (or pass --collector <path>)"
fi
command -v openssl >/dev/null 2>&1 || fail "brew install openssl" "openssl is not installed"

remote true </dev/null >/dev/null 2>&1 ||
  fail "ssh-copy-id $HOST" "cannot ssh to $HOST with a key (ssh -o BatchMode=yes $HOST true failed)"
arch=$(remote uname -m </dev/null 2>/dev/null | tr -d '[:space:]') || arch=""
[[ "$arch" == aarch64 ]] ||
  fail "flash a 64-bit (arm64) Debian image on the Pi" "$HOST is '${arch:-unknown}', not aarch64"
remote test -e /dev/spidev0.0 </dev/null >/dev/null 2>&1 ||
  fail "add dtparam=spi=on to /boot/firmware/config.txt on the Pi, then sudo reboot" "$HOST has no /dev/spidev0.0: SPI is off"

# --- the device id -------------------------------------------------------------

# serial_suffix <serial>: the last 8 hex digits, lower-case, or nothing.
serial_suffix() {
  local s
  s=$(tr -d '[:space:]' <<<"$1" | tr '[:upper:]' '[:lower:]')
  [[ "$s" =~ ^[0-9a-f]{8,}$ ]] || return 1
  printf '%s' "${s:$((${#s} - 8))}"
}

if [[ -z "$DEVICE_ID" ]]; then
  suffix=""
  if serial=$(remote cat /proc/device-tree/serial-number </dev/null 2>/dev/null | tr -d '\000'); then
    suffix=$(serial_suffix "$serial") || suffix=""
  fi
  if [[ -z "$suffix" ]] && cpuinfo=$(remote cat /proc/cpuinfo </dev/null 2>/dev/null); then
    serial=$(sed -n 's/^Serial[[:space:]]*:[[:space:]]*//p' <<<"$cpuinfo" | head -n 1)
    suffix=$(serial_suffix "$serial") || suffix=""
  fi
  [[ -n "$suffix" ]] ||
    usage_error "cannot read the Pi's serial number (/proc/device-tree/serial-number or Serial in /proc/cpuinfo); pass --device-id <id>"
  DEVICE_ID="meatgeek-$suffix"
fi
valid_id "$DEVICE_ID" || usage_error "device id '$DEVICE_ID' is not valid"
say "device id $DEVICE_ID, DPS $DPS_NAME (ID scope $ID_SCOPE), hub $HUB_NAME"

# --- build ---------------------------------------------------------------------

WORK=$(mktemp -d "${TMPDIR:-/tmp}/meatgeek-onboard.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
BUNDLE=$WORK/bundle
mkdir "$BUNDLE"

version=$(git -C "$REPO" describe --tags --always --dirty 2>/dev/null) || version=dev
say "building the controller and the pusher for linux/arm64 ($version)"
(cd "$REPO/apps/device-controller" &&
  GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -o "$BUNDLE/meatgeek-controller" .)
(cd "$REPO/apps/data-pusher" &&
  GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags "-X main.Version=$version" \
    -o "$BUNDLE/meatgeek-pusher" ./cmd)
asset=meatgeek-otelcol_${COLLECTOR_VERSION}_linux_arm64
if [[ -n "$COLLECTOR" ]]; then
  say "using the collector $COLLECTOR"
  cp "$COLLECTOR" "$BUNDLE/meatgeek-otelcol"
else
  say "downloading the collector $COLLECTOR_VERSION (release collector-v$COLLECTOR_VERSION)"
  url=$RELEASES/collector-v$COLLECTOR_VERSION
  curl -fsSL --retry 3 -o "$WORK/SHA256SUMS" "$url/SHA256SUMS" ||
    die 1 "could not download $url/SHA256SUMS"
  curl -fsSL --retry 3 -o "$BUNDLE/meatgeek-otelcol" "$url/$asset" ||
    die 1 "could not download $url/$asset"
  want_sum=$(sed -n "s/^\([0-9a-f]\{64\}\) [ *]$asset\$/\1/p" "$WORK/SHA256SUMS" | head -n 1)
  [[ -n "$want_sum" ]] || die 1 "SHA256SUMS of collector-v$COLLECTOR_VERSION has no $asset"
  # "(stdin)= <hex>" or "SHA2-256(stdin)= <hex>", by openssl or LibreSSL.
  have_sum=$(openssl dgst -sha256 <"$BUNDLE/meatgeek-otelcol" | sed 's/.* //')
  [[ "$have_sum" == "$want_sum" ]] ||
    die 1 "the downloaded $asset does not match SHA256SUMS (sha256 $have_sum, want $want_sum)"
fi
cp "$REPO/apps/collector/config.sample.yaml" "$BUNDLE/meatgeek-otelcol.yaml"
SUPPORT_FILES=(meatgeek-controller.service meatgeek-pusher.service 99-meatgeek.rules remote-install.sh
  meatgeek-wifi-watchdog.sh meatgeek-wifi-watchdog.service meatgeek-wifi-watchdog.timer meatgeek-otelcol.service)
for f in "${SUPPORT_FILES[@]}"; do
  cp "$DIR/$f" "$BUNDLE/$f"
done

say "copying the bundle to $HOST:$REMOTE_DIR"
remote "rm -rf $REMOTE_DIR && mkdir -m 0700 $REMOTE_DIR" </dev/null
scp -q -o BatchMode=yes "$BUNDLE/meatgeek-controller" "$BUNDLE/meatgeek-pusher" \
  "$BUNDLE/meatgeek-otelcol" "$BUNDLE/meatgeek-otelcol.yaml" \
  "${SUPPORT_FILES[@]/#/$BUNDLE/}" "$HOST:$REMOTE_DIR/"

# --- install (sudo) --------------------------------------------------------------

say "installing on $HOST (sudo asks for the Pi's password)"
rc=0
# stdout is kept for the result; the remote's output (through the pty) is progress.
"${SSH[@]}" -t "$HOST" sudo bash "$REMOTE_DIR/remote-install.sh" install --device-id "$DEVICE_ID" >&2 || rc=$?
if [[ $rc -eq $EXIT_REBOOT ]]; then
  log "I2C was off and is now on. Reboot the Pi (ssh $HOST sudo reboot), then run the same command again."
  exit "$EXIT_REBOOT"
fi
[[ $rc -eq 0 ]] || die 1 "the install on $HOST failed (exit $rc)"

# --- enrol (laptop) --------------------------------------------------------------

scp -q -o BatchMode=yes "$HOST:$REMOTE_DIR/device.crt" "$WORK/device.crt"
scp -q -o BatchMode=yes "$HOST:$REMOTE_DIR/telemetry.crt" "$WORK/telemetry.crt"
say "enrolling $DEVICE_ID in DPS"
rc=0
"$DIR/enrol-device.sh" --device-id "$DEVICE_ID" --certificate "$WORK/device.crt" \
  --resource-group "$RESOURCE_GROUP" --dps "$DPS_NAME" --hub "$HUB_NAME" --auth-type "$AUTH_TYPE" >&2 || rc=$?
if [[ $rc -eq $EXIT_REVOKED ]]; then
  log "this device was revoked; re-run with REINSTATE=1 if you mean to bring it back"
  exit "$EXIT_REVOKED"
fi
[[ $rc -eq 0 ]] || die 1 "enrol-device.sh failed (exit $rc)"

# --- the telemetry certificate (laptop) ---------------------------------------------

# Adds the certificate the Pi made to the device-telemetry app, named by the
# device id, unless the app already holds it. A credential with this name and
# another certificate (the Pi was set up again from scratch) is removed once
# the new one is in. Entra reports a certificate's SHA-1 thumbprint as its
# customKeyIdentifier, in hex or as base64 of the bytes.
#
# Order and retry: the add comes first, so the app always holds a certificate
# the Pi has. A failure after the add leaves the new one and any stale one;
# a re-run finds the new one (unchanged) and removes the stale ones. The list
# is the app object's keyCredentials, one object, not a paged list.
register_telemetry_certificate() {
  local crt=$WORK/telemetry.crt thumb thumb_b64 key_id ident text
  # Read whole, then matched: grep -q on a pipe can stop openssl with SIGPIPE,
  # which pipefail would report as a failed match.
  text=$(openssl x509 -in "$crt" -noout -text 2>/dev/null) || text=""
  [[ "$text" == *'Public Key Algorithm: rsaEncryption'* ]] ||
    die 1 "the Pi's telemetry certificate is not an RSA certificate; Entra refuses it"
  thumb=$(openssl x509 -in "$crt" -noout -fingerprint -sha1 | sed 's/^[^=]*=//')
  thumb=$(normalise_thumbprint "$thumb")
  thumb_b64=$(openssl x509 -in "$crt" -outform DER | openssl dgst -sha1 -binary | openssl base64)
  az_write "ad app credential list" ad app credential list --id "$TELEMETRY_APP_ID" --cert \
    --query "[?displayName=='$DEVICE_ID'].[keyId, customKeyIdentifier]" --output tsv
  local held=0 stale=()
  while IFS=$'\t' read -r key_id ident; do
    [[ -n "$key_id" ]] || continue
    if [[ "$(normalise_thumbprint "$ident")" == "$thumb" || "$ident" == "$thumb_b64" ]]; then
      held=1
    else
      stale+=("$key_id")
    fi
  done <<<"$AZ_OUT"
  if [[ $held -eq 1 ]]; then
    log "telemetry certificate unchanged $DEVICE_ID on $TELEMETRY_APP"
  else
    az_write "ad app credential reset" ad app credential reset --id "$TELEMETRY_APP_ID" \
      --cert "@$crt" --append --display-name "$DEVICE_ID" --output none
    log "telemetry certificate added $DEVICE_ID on $TELEMETRY_APP"
  fi
  for key_id in ${stale[@]+"${stale[@]}"}; do
    az_write "ad app credential delete" ad app credential delete --id "$TELEMETRY_APP_ID" \
      --key-id "$key_id" --cert
    log "removed $DEVICE_ID's earlier telemetry certificate (keyId $key_id) from $TELEMETRY_APP"
  done
}

say "adding $DEVICE_ID's telemetry certificate to $TELEMETRY_APP"
register_telemetry_certificate

# --- start (sudo) ----------------------------------------------------------------

say "starting the pusher on $HOST (sudo asks for the Pi's password again)"
# The remote output is shown as it arrives (tee), so sudo's prompt is seen; it
# is kept in a variable for the claim line, never in a file.
set +e
out=$("${SSH[@]}" -t "$HOST" sudo bash "$REMOTE_DIR/remote-install.sh" start \
  --device-id "$DEVICE_ID" --id-scope "$ID_SCOPE" \
  --tenant-id "$TENANT_ID" --client-id "$TELEMETRY_APP_ID" \
  --traces-endpoint "$TRACES_ENDPOINT" --logs-endpoint "$LOGS_ENDPOINT" \
  --metrics-endpoint "$METRICS_ENDPOINT" | tee /dev/stderr)
rc=$?
set -e
if [[ $rc -eq $EXIT_TIMEOUT ]]; then
  die "$EXIT_TIMEOUT" "the pusher on $HOST did not register with DPS in time; see its log above (journalctl -u meatgeek-pusher)"
fi
[[ $rc -eq 0 ]] || die 1 "starting the pusher on $HOST failed (exit $rc)"

# A pty ends lines with \r\n.
line=$(tr -d '\r' <<<"$out" | sed -n "/^$CLAIM_BEGIN\$/,/^$CLAIM_END\$/p" | sed '1d;$d' | head -n 1)
field() {
  local re="\"$1\":\"([^\"]*)\""
  [[ "$line" =~ $re ]] && printf '%s' "${BASH_REMATCH[1]}"
}
state=$(field state) || state=""
reported_id=$(field deviceId) || reported_id=""
[[ "$reported_id" == "$DEVICE_ID" ]] ||
  die 1 "the Pi reported device id '${reported_id}', not $DEVICE_ID"

case "$state" in
  unclaimed)
    code=$(field claimCode) || die 1 "the Pi reported no claim code"
    expires=$(field expiresAt) || expires="(unknown)"
    printf '\nDevice id:   %s\n' "$DEVICE_ID"
    printf 'Claim code:  %s\n' "$code"
    printf 'Expires:     %s\n' "$expires"
    printf 'Claim it at: %s/devices/claim?deviceId=%s\n' "$WEB_ORIGIN" "$DEVICE_ID"
    ;;
  claimed)
    printf '\nDevice id:   %s\n' "$DEVICE_ID"
    printf 'already claimed: release it in the web app to claim it again\n'
    ;;
  *) die 1 "the Pi reported claim state '${state}'" ;;
esac
