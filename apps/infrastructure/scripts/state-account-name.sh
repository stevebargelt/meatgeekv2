#!/usr/bin/env bash
#
# state-account-name.sh: derives the Terraform remote-state storage account name
# from the subscription id.
#
# Storage account names are globally unique (3-24 lowercase alphanumerics), so a
# fixed literal can be taken elsewhere. This is the one derivation: bootstrap.sh
# sources it to create the account, and the workflows and runbook use it to set
# `storage_account_name` at `terraform init`.
#
# Format: "meatgeekv2tf" + the first 12 hex chars of sha1(subscription id), 24
# chars, stable across runs, and passes assert_v2_name. Not a secret.
#
# Usage:
#   state-account-name.sh <subscription-id>   # explicit (CI / tests / runbook)
#   state-account-name.sh                      # falls back to ARM_SUBSCRIPTION_ID,
#                                              #   then `az account show`
#   source state-account-name.sh && state_account_name <sub-id>

# A fixed constant, deliberately not overridable from the environment: two
# callers with different prefixes would derive different accounts.
STATE_ACCOUNT_PREFIX="meatgeekv2tf"

# Prints the name for a subscription id; non-zero with a message if none is
# available.
state_account_name() {
  local sub_id="${1:-}"
  if [ -z "$sub_id" ]; then
    sub_id="${ARM_SUBSCRIPTION_ID:-}"
  fi
  if [ -z "$sub_id" ]; then
    # Last resort: the currently-selected az subscription. Never fabricate one.
    sub_id="$(az account show --query id -o tsv 2>/dev/null || true)"
  fi
  if [ -z "$sub_id" ]; then
    echo "state-account-name: no subscription id — pass it as an argument, set ARM_SUBSCRIPTION_ID, or 'az login'." >&2
    return 1
  fi

  local suffix name
  # sha1sum output is lowercase hex (0-9a-f) => already storage-account-safe.
  suffix="$(printf '%s' "$sub_id" | sha1sum | cut -c1-12)"
  name="${STATE_ACCOUNT_PREFIX}${suffix}"

  # Never emit a name Azure would reject. Here-string, not `printf | grep -q`:
  # under a caller's pipefail, SIGPIPE would read a valid name as invalid.
  if ! grep -Eq '^[a-z0-9]{3,24}$' <<<"$name"; then
    echo "state-account-name: derived name '${name}' is not a valid storage-account name (<=24 lowercase alnum)." >&2
    return 1
  fi
  printf '%s\n' "$name"
}

# Run directly (not sourced): strict mode + emit the name for the given sub id.
if [ "${BASH_SOURCE[0]}" = "${0}" ]; then
  set -euo pipefail
  state_account_name "$@"
fi
