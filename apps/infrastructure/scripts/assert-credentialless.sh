#!/usr/bin/env sh
#
# assert-credentialless.sh: proves at runtime that this job cannot reach Azure.
#
# Pull requests validate infrastructure with no Azure identity
# (docs/adr/0015-ci-applies-dev-infrastructure-after-merge.md). That holds only
# while a few lines of YAML stay absent, so this turns the absence into a check.
# It inspects what the process inherited, not what the YAML says, so a
# credential arriving through an action or a runner login is caught too. Run it
# before any terraform step.
#
# Asserts:
#   1. No ARM_* or AZURE_* credential variable is set and non-empty.
#   2. ACTIONS_ID_TOKEN_REQUEST_URL and ..._TOKEN are not set at all. GitHub
#      injects them only into jobs with `id-token: write`, so their absence
#      proves the job cannot mint an OIDC token. The most important check: do
#      not weaken it to a non-empty test.
#   3. No cached `az login` (azureProfile.json with subscriptions).
#   4. At least one *.tftest.hcl exists (found relative to this script), so the
#      credential-less run tests something (CODING_STANDARDS.md "Every check can
#      fail").
#
# Portability: plain POSIX sh.
#
# Usage: apps/infrastructure/scripts/assert-credentialless.sh
set -u

PROG="assert-credentialless"

die() { echo "${PROG}: FATAL: $*" >&2; exit 1; }   # fail-closed

failures=0
fail() {
  echo "${PROG}: FAIL: $*" >&2
  failures=$((failures + 1))
}

# --- 0. Tools this gate needs ------------------------------------------------
command -v find >/dev/null 2>&1 || die "find is required but not on PATH"

# --- 1. No Azure credential material in the environment ----------------------
# ARM_* is what the azurerm provider reads; AZURE_* is what azure/login and the
# CLI set.
CRED_VARS="ARM_CLIENT_ID ARM_CLIENT_SECRET ARM_CLIENT_CERTIFICATE_PATH \
ARM_TENANT_ID ARM_SUBSCRIPTION_ID ARM_OIDC_TOKEN ARM_OIDC_REQUEST_URL \
AZURE_CLIENT_ID AZURE_CLIENT_SECRET AZURE_TENANT_ID AZURE_SUBSCRIPTION_ID \
AZURE_CREDENTIALS AZURE_FEDERATED_TOKEN_FILE"

for _v in ${CRED_VARS}; do
  # Indirect expansion over the fixed list above; no caller input.
  eval "_val=\${${_v}:-}"
  if [ -n "${_val}" ]; then
    fail "Azure credential material present in the environment: ${_v} is set and non-empty."
  fi
done

# --- 2. No OIDC minting capability (see the header — most load-bearing) ------
# `${VAR+x}` tests set-ness, not emptiness: presence alone is the signal.
for _v in ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN; do
  eval "_set=\${${_v}+x}"
  if [ -n "${_set:-}" ]; then
    fail "OIDC minting capability detected: ${_v} is set. GitHub injects this ONLY into a job holding 'id-token: write' — this job must not hold it."
  fi
done

# --- 3. No cached `az login` on the runner -----------------------------------
# Only a profile with subscriptions counts; the CLI writes an empty skeleton on
# first use.
_az_cfg_dir="${AZURE_CONFIG_DIR:-${HOME:-}/.azure}"
_az_profile="${_az_cfg_dir}/azureProfile.json"
if [ -f "${_az_profile}" ]; then
  # jq is only required on the path where the file actually exists.
  command -v jq >/dev/null 2>&1 || \
    die "found ${_az_profile} but jq is not on PATH to inspect it — refusing to assume it is empty"
  _subs="$(jq -r '(.subscriptions // []) | length' "${_az_profile}" 2>/dev/null || echo "error")"
  if [ "${_subs}" = "error" ]; then
    die "could not parse ${_az_profile} — refusing to report credentialless on an unreadable CLI profile"
  fi
  if [ "${_subs}" != "0" ]; then
    fail "cached Azure CLI login detected: ${_az_profile} carries ${_subs} subscription(s)."
  fi
fi

# --- 4. Non-vacuity: the credentialless sequence must have tests to run ------
_script_dir="$(cd "$(dirname "$0")" && pwd)" || die "cannot resolve script directory"
_infra_root="$(cd "${_script_dir}/.." && pwd)" || die "cannot resolve infrastructure root"

# .nx and node_modules carry unrelated fixtures; .terraform holds module copies.
_tests="$(find "${_infra_root}" \
  \( -name .nx -o -name .terraform -o -name node_modules -o -name .git \) -prune \
  -o -name '*.tftest.hcl' -print 2>/dev/null || true)"

if [ -z "${_tests}" ]; then
  _test_count=0
else
  _test_count="$(printf '%s\n' "${_tests}" | wc -l | tr -d ' ')"
fi

if [ "${_test_count}" -eq 0 ]; then
  fail "zero discovered *.tftest.hcl files under ${_infra_root} — a credentialless gate that certifies an EMPTY test set is fail-open."
else
  echo "${PROG}: discovered ${_test_count} terraform test file(s) under ${_infra_root}"
fi

# --- Verdict -----------------------------------------------------------------
if [ "${failures}" -ne 0 ]; then
  echo "${PROG}: REFUSING TO PROCEED — ${failures} check(s) failed. This job must hold no Azure identity." >&2
  exit 1
fi

echo "${PROG}: OK — no Azure credential material, no OIDC minting capability, no cached CLI login, ${_test_count} terraform test file(s) discoverable."
exit 0
