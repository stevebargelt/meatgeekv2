#!/usr/bin/env bash
# Proof of owner check 433.16 (#682): the Terraform output
# browser_rum_connection_string carries the browser RUM resource's own key.
#
#   tools/proofs/rum-output-key.sh            # the whole proof, under a minute
#   tools/proofs/rum-output-key.sh --dry-run  # the preflight only
#   tools/proofs/rum-output-key.sh --restore  # nothing to put back: says so
#
# Read-only: it changes nothing on dev, so its restore has nothing to do. Needs az
# signed in to the dev subscription, as the owner (az login) or as the dev-proof
# identity in .github/workflows/proof.yml, which reads dev state through Storage
# Blob Data Reader on the tfstate-dev container (ADR 0023). What it does:
#   1. Preflight: the subscription, the state account (scripts/state-account-name.sh),
#      the container and key from environments/backend-dev.hcl, and the RUM
#      resource meatgeek-v2-dev-web-rum with its instrumentation key.
#   2. Downloads the dev state blob (what `terraform output` reads) to a private
#      temporary file and reads outputs.browser_rum_connection_string from it.
#   3. Passes when its one InstrumentationKey= is the resource's key.
# The last stdout line is "PASS 433.16 ..." or "FAIL 433.16 ...".
set -euo pipefail

PROOFS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$PROOFS_DIR/../.." && pwd)"
INFRA="$REPO_ROOT/apps/infrastructure"
# shellcheck source=tools/proofs/lib.sh
. "$PROOFS_DIR/lib.sh"

RG="meatgeek-v2-dev-rg"
RUM="meatgeek-v2-dev-web-rum"
OUTPUT="browser_rum_connection_string"
CALL_LIMIT=120
GUID='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

MODE=proof
case "${1:-}" in
  --dry-run) MODE=dry-run ;;
  --restore) MODE=restore ;;
  "") ;;
  *) echo "usage: $0 [--dry-run | --restore]" >&2; exit 2 ;;
esac

proof_begin 433.16 "browser_rum_connection_string carries the RUM resource's own key"

if [ "$MODE" = restore ]; then
  proof__result PASS "nothing to put back: this proof only reads"
  exit 0
fi

WORK="$(mktemp -d)"
cleanup_work() { rm -rf "$WORK"; }
proof_on_cleanup cleanup_work

az_tsv() { proof_call "$CALL_LIMIT" az "$@" -o tsv; }

# A value of environments/backend-dev.hcl: `name = "value"`.
backend_value() {
  sed -nE "s/^${1}[[:space:]]*=[[:space:]]*\"([^\"]*)\".*/\\1/p" "$INFRA/environments/backend-dev.hcl"
}

# --- 1. preflight (read-only) -------------------------------------------------------

proof_step preflight
for tool in az jq sed grep tr; do
  command -v "$tool" >/dev/null 2>&1 || proof_fail "${tool} is not installed"
done

SUB="$(az_tsv account show --query id)" || proof_fail "az account show failed: sign in with az login"
proof_require "the subscription id" "$SUB" '^[0-9a-f-]{36}$'

STATE_RG="$(backend_value resource_group_name)"
proof_require "resource_group_name in backend-dev.hcl" "$STATE_RG" '^meatgeek-v2-[a-z0-9-]+$'
CONTAINER="$(backend_value container_name)"
proof_require "container_name in backend-dev.hcl" "$CONTAINER" '^tfstate-dev$'
KEY="$(backend_value key)"
proof_require "key in backend-dev.hcl" "$KEY" '^[A-Za-z0-9._/-]+\.tfstate$'
ACCOUNT="$("$INFRA/scripts/state-account-name.sh" "$SUB")" || proof_fail "deriving the state account name failed"
proof_require "the state account name" "$ACCOUNT" '^meatgeekv2tf[0-9a-f]{12}$'

RESOURCE_KEY="$(az_tsv resource show -g "$RG" -n "$RUM" --resource-type Microsoft.Insights/components \
  --query properties.InstrumentationKey)" \
  || proof_fail "reading ${RUM} in ${RG} failed: if it is ResourceNotFound, dev has not been applied with browser_rum_enabled"
proof_require "${RUM}'s instrumentation key" "$RESOURCE_KEY" "$GUID"
proof_log "ok: ${RUM} has instrumentation key ${RESOURCE_KEY}; dev state is ${ACCOUNT}/${CONTAINER}/${KEY}"

if [ "$MODE" = dry-run ]; then
  proof__result PASS "dry run: preflight passed, nothing changed (${RUM}, state ${ACCOUNT}/${CONTAINER})"
  exit 0
fi

# --- 2. the output, from dev state -------------------------------------------------

proof_step state
# The whole state holds other values too: keep it private to this user, and the
# cleanup removes it on every exit.
STATE_FILE="$WORK/dev.tfstate"
( umask 077; : > "$STATE_FILE" )
proof_call "$CALL_LIMIT" az storage blob download --auth-mode login --account-name "$ACCOUNT" \
  --container-name "$CONTAINER" --name "$KEY" --file "$STATE_FILE" -o none \
  || proof_fail "downloading ${KEY} from ${ACCOUNT}/${CONTAINER} failed: does this caller hold Storage Blob Data Reader on ${CONTAINER} (ADR 0023)?"
CONN="$(jq -r --arg o "$OUTPUT" '.outputs[$o].value // empty' "$STATE_FILE")" \
  || proof_fail "dev state is not JSON"
rm -f "$STATE_FILE"
[ -n "$CONN" ] || proof_fail "dev state has no ${OUTPUT} output (null or absent): is browser_rum_enabled true in dev.tfvars, and has dev been applied?"
proof_require "${OUTPUT}" "$CONN" '^[^;]+(;[^;]*)*$'
OUTPUT_KEY="$(printf '%s' "$CONN" | tr ';' '\n' | sed -nE 's/^InstrumentationKey=(.*)$/\1/p')"
proof_require "the InstrumentationKey in ${OUTPUT}" "$OUTPUT_KEY" "$GUID"

# --- 3. compare --------------------------------------------------------------------

proof_step compare
LOWER_OUTPUT="$(printf '%s' "$OUTPUT_KEY" | tr '[:upper:]' '[:lower:]')"
LOWER_RESOURCE="$(printf '%s' "$RESOURCE_KEY" | tr '[:upper:]' '[:lower:]')"
[ "$LOWER_OUTPUT" = "$LOWER_RESOURCE" ] \
  || proof_fail "${OUTPUT} carries InstrumentationKey=${OUTPUT_KEY}, but ${RUM}'s key is ${RESOURCE_KEY}"

proof_pass "${OUTPUT} in dev state (${ACCOUNT}/${CONTAINER}/${KEY}) carries InstrumentationKey=${OUTPUT_KEY}, and ${RUM}'s own key is ${RESOURCE_KEY}"
