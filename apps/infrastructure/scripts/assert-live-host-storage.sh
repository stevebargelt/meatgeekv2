#!/usr/bin/env bash
#
# assert-live-host-storage.sh: fail-closed check that the DEPLOYED Function
# App's host storage is identity-based and not shadowed.
#
# The Functions host reads a scalar `AzureWebJobsStorage` setting before the
# identity form `AzureWebJobsStorage__accountName`; with shared keys off, host
# storage then fails. The scalar key used to be injected by the azurerm provider
# without ever appearing in HCL, plan or state, so only the live settings show
# it. azapi has owned the site since HAR-15 (docs/adr/0004), so this is a
# regression fence. Desired state owns the identity form's presence; this gate
# owns the scalar form's absence.
#
# Asserts, against an `az functionapp config appsettings list` document:
#   1. `AzureWebJobsStorage` is absent, in any capitalisation.
#   2. `AzureWebJobsStorage__accountName` is present once and equals
#      --account-name (which the caller reads from `terraform output`).
#   3. Prints every setting NAME, for diagnosis.
#
# Keys match whole-key, never by prefix (or the two forms would be confused),
# and case-insensitively, because App Service setting names are: a site
# carrying `AZUREWEBJOBSSTORAGE` has the forbidden setting. The lowercased forms
# still differ. The account-name VALUE is compared exactly.
#
# Prints names, fixed reasons and caller-supplied values only, never a value
# read from the document; a mismatched value is [REDACTED]. The job log is
# retained and widely read.
#
# Portability: plain POSIX sh, identical under macOS bash 3.2, bash 5 and dash.
#
# Exit codes (the calling workflow depends on them):
#   0  scalar key absent and the account-name form present and equal.
#   3  the scalar key is present: remediable by deleting that one key. Also
#      announced as `SCALAR_KEY_PRESENT=AzureWebJobsStorage` on stdout. Never a
#      success.
#   1  anything else: another violation, or any reason the check could not run
#      (CODING_STANDARDS.md "Every check can fail").
#
# Usage:
#   assert-live-host-storage.sh --account-name <name> [--names-out <file>] <settings.json>
#   az functionapp config appsettings list -g RG -n APP -o json \
#     | assert-live-host-storage.sh --account-name <name>
#   assert-live-host-storage.sh --account-name <name> -      # explicit stdin
#
# Pipe the az output straight in. Never tee, save, echo or upload it: it
# carries values.
set -u
# pipefail only where the shell has it (dash does not); every pipeline starts
# with printf, so correctness does not depend on it.
if (set -o pipefail) 2>/dev/null; then set -o pipefail; fi

PROG="assert-live-host-storage"

# The two keys, compared with jq `==` everywhere below.
SCALAR_KEY="AzureWebJobsStorage"
IDENTITY_KEY="AzureWebJobsStorage__accountName"

die() { echo "${PROG}: FATAL: $*" >&2; exit 1; }   # fail-closed

usage() {
  echo "usage: ${PROG}.sh --account-name <storage-account-name> [--names-out <file>] [<appsettings.json>|-]" >&2
  echo "       az functionapp config appsettings list -g RG -n APP -o json | ${PROG}.sh --account-name <name>" >&2
}

command -v jq >/dev/null 2>&1 || die "jq is required but not on PATH"

# --- 1. Arguments -----------------------------------------------------------
# --account-name is required: without it there is nothing to compare against.
ACCOUNT_NAME=""
INPUT=""
NAMES_OUT=""
have_input=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --account-name)
      [ "$#" -ge 2 ] || { usage; die "--account-name requires a value"; }
      ACCOUNT_NAME="$2"
      shift 2
      ;;
    --account-name=*)
      # POSIX parameter expansion; no bash-only string ops.
      ACCOUNT_NAME="${1#--account-name=}"
      shift
      ;;
    --names-out)
      [ "$#" -ge 2 ] || { usage; die "--names-out requires a value"; }
      NAMES_OUT="$2"
      shift 2
      ;;
    --names-out=*)
      NAMES_OUT="${1#--names-out=}"
      shift
      ;;
    -h|--help)
      usage
      exit 1   # fail-closed: help is not a passing assertion
      ;;
    -)
      have_input=1
      INPUT=""
      shift
      ;;
    -*)
      usage
      die "unknown option: $1"
      ;;
    *)
      [ "${have_input}" -eq 0 ] || { usage; die "more than one input document given"; }
      have_input=1
      INPUT="$1"
      shift
      ;;
  esac
done

[ -n "${ACCOUNT_NAME}" ] || { usage; die "--account-name is required and must be non-empty — refusing to assert host storage with no expected account name to compare against"; }

# --- 2. Load the live settings document -------------------------------------
SRC=""
JSON=""
if [ -n "${INPUT}" ]; then
  SRC="${INPUT}"
  [ -f "${INPUT}" ] || die "input not found: ${INPUT}"
  [ -r "${INPUT}" ] || die "input not readable: ${INPUT}"
  JSON="$(cat "${INPUT}")" || die "could not read input: ${INPUT}"
else
  SRC="stdin"
  JSON="$(cat)" || die "could not read the settings document from stdin"
fi

# An empty read is a failed `az` call, not "no findings".
[ -n "${JSON}" ] || die "no input (empty ${SRC}) — an unreadable live settings document is NOT an absent scalar key; refusing to report PASS on an assertion that never ran"

printf '%s\n' "${JSON}" | jq -e . >/dev/null 2>&1 || \
  die "input is not valid JSON (${SRC}) — refusing to report PASS on a document that could not be parsed. (The document is NOT echoed here: it carries app setting values.)"

# --- 2b. Fail-closed STRUCTURAL validation ----------------------------------
# Valid JSON is not enough: require an array of objects with a string "name",
# which is what `az functionapp config appsettings list` emits.
top_type="$(printf '%s\n' "${JSON}" | jq -r 'type' 2>/dev/null || echo "__PROBE_ERROR__")"
[ "${top_type}" = "__PROBE_ERROR__" ] && \
  die "the top-level type probe itself failed on ${SRC} — refusing to report PASS on a document whose structure could not be validated"
[ "${top_type}" = "array" ] || \
  die "unexpected document shape (${SRC}): top-level is '${top_type}', expected the JSON 'array' that 'az functionapp config appsettings list' emits. An object/string/number here is not a settings document; refusing to inspect it"

# An empty array is fatal: a live Function App always has settings, so `[]` means
# the query missed the app.
entry_count="$(printf '%s\n' "${JSON}" | jq -r 'length' 2>/dev/null || echo "__PROBE_ERROR__")"
case "${entry_count}" in
  ''|*[!0-9]*) die "the entry-count probe returned a non-numeric result on ${SRC} — refusing to report PASS on a document that could not be counted" ;;
esac
[ "${entry_count}" -gt 0 ] || \
  die "the settings document (${SRC}) is an EMPTY array — a live Function App always carries settings, so this is a query that did not reach the intended app (wrong app/resource-group, or an error swallowed upstream), NOT a clean site. Fail-closed"

# Every entry must be an object with a string "name".
malformed="$(printf '%s\n' "${JSON}" | jq -r '
  [ .[]
    | if type != "object" then 1
      elif (has("name") | not) then 1
      elif ((.name | type) != "string") then 1
      else empty end
  ] | length
' 2>/dev/null || echo "__PROBE_ERROR__")"
case "${malformed}" in
  ''|*[!0-9]*) die "the entry-shape probe itself failed on ${SRC} — refusing to report PASS on a document whose entries could not be validated" ;;
esac
[ "${malformed}" -eq 0 ] || \
  die "${malformed} of ${entry_count} entries in ${SRC} are not objects with a string 'name' — a malformed settings document cannot be asserted against, since the key comparisons ARE the assertion. Fail-closed"

# --- 3. Diagnosis: the full list of setting NAMES ---------------------------
# NAMES only, never values.
names="$(printf '%s\n' "${JSON}" | jq -r '.[].name' 2>/dev/null || echo "__PROBE_ERROR__")"
[ "${names}" = "__PROBE_ERROR__" ] && \
  die "failed to collect the setting NAME list from ${SRC} — refusing to report PASS on an assertion whose inputs could not be enumerated"

echo "${PROG}: asserting live host storage on ${SRC} (${entry_count} settings; expected account name: ${ACCOUNT_NAME})"
echo "${PROG}: live setting NAMES (values deliberately NOT shown):"
printf '%s\n' "${names}" | sed 's/^/      /'
echo

# --- 3b. Optional NAME-SET export -------------------------------------------
# `--names-out <file>` writes the NAME list, one per line, unsorted. The apply
# job compares the set before its one-key delete with the set after. The gate
# writes it so the settings document reaches only this script's stdin; a caller
# capturing names itself would need a second `az ... list`. A file that cannot
# be written is fatal, or the comparison would run against an empty set.
if [ -n "${NAMES_OUT}" ]; then
  printf '%s\n' "${names}" > "${NAMES_OUT}" 2>/dev/null || \
    die "could not write the setting NAME list to --names-out path '${NAMES_OUT}' — refusing to continue, because a caller relying on this file for collateral-loss detection would compare against nothing and conclude nothing was lost"
fi

# --- 4. The two comparisons -------------------------------------------------
# Whole-key equality on the lowercased key (jq ascii_downcase, not ${v,,}).
scalar_count="$(printf '%s\n' "${JSON}" | jq -r --arg k "${SCALAR_KEY}" '
  ($k | ascii_downcase) as $want
  | [ .[] | select((.name | ascii_downcase) == $want) ] | length
' 2>/dev/null || echo "__PROBE_ERROR__")"
case "${scalar_count}" in
  ''|*[!0-9]*) die "the scalar-key probe itself failed on ${SRC} (key ${SCALAR_KEY}) — refusing to report PASS on a comparison that did not provably run" ;;
esac

# The spelling the site actually carries, for the log. The delete does not need
# it: the management plane folds case on setting names.
scalar_names="$(printf '%s\n' "${JSON}" | jq -r --arg k "${SCALAR_KEY}" '
  ($k | ascii_downcase) as $want
  | .[].name | select((. | ascii_downcase) == $want)
' 2>/dev/null || echo "__PROBE_ERROR__")"
[ "${scalar_names}" = "__PROBE_ERROR__" ] && \
  die "the scalar-key spelling probe itself failed on ${SRC} — refusing to report PASS on a partially-run comparison"

# A named state, so "disagreed" cannot be confused with "did not run". Anything
# but the five recognized states is fatal.
acct_state="$(printf '%s\n' "${JSON}" | jq -r --arg k "${IDENTITY_KEY}" --arg want "${ACCOUNT_NAME}" '
  ($k | ascii_downcase) as $wantkey
  | [ .[] | select((.name | ascii_downcase) == $wantkey) ] as $m
  | if   ($m | length) == 0            then "MISSING"
    elif ($m | length) > 1             then "DUPLICATE"
    elif (($m[0].value | type) != "string") then "NONSTRING"
    elif ($m[0].value == $want)        then "MATCH"
    else "MISMATCH" end
' 2>/dev/null || echo "__PROBE_ERROR__")"

violations=0
scalar_present=0

# report <setting-name> <reason>  — a NAME and a fixed reason. Never a value.
report() {
  echo "  ✗ VIOLATION [${1}]" >&2
  echo "        reason: ${2}" >&2
  violations=$((violations + 1))
}

if [ "${scalar_count}" -gt 0 ]; then
  scalar_present=1
  # Machine-readable marker for the workflow's one-key delete (a name, not a
  # value).
  echo "SCALAR_KEY_PRESENT=${SCALAR_KEY}"
  # Always the canonical spelling (the management plane folds case); a differing
  # observed spelling is reported separately.
  if [ "${scalar_names}" != "${SCALAR_KEY}" ]; then
    echo "  NOTE: the live site spells this key differently from the canonical form. App Service app-setting names are CASE-INSENSITIVE, so this IS the forbidden scalar setting and the host resolves it exactly as it would the canonical spelling. Observed:"
    printf '%s\n' "${scalar_names}" | sed 's/^/          /'
  fi
  report "${SCALAR_KEY}" "the credential-carrying scalar host-storage connection string is PRESENT on the live site. The Functions host resolves this form BEFORE ${IDENTITY_KEY}, so it authenticates with the empty AccountKey this value carries against an account with allowSharedKeyAccess=false, and host storage is dead (no host lock lease, no timer schedule status, 'Process reporting unhealthy' every ~30s). CAUSE: hashicorp/azurerm v4.81.0 composes and writes this key on every Function App create AND Update, and hides it on read by routing it into storage_access_key — it is NOT drift and NOT a human edit, and it is absent from HCL, from the plan and from state by construction. FIX: delete exactly this one setting on this one app, then restart the host. See docs/adr/0004-azapi-is-the-only-writer-of-the-function-app.md and docs/infrastructure/mg58-host-storage-verification.md"
fi

case "${acct_state}" in
  MATCH)
    echo "  · ${IDENTITY_KEY} present and equal to the expected account name (${ACCOUNT_NAME}) — identity-based host storage is configured"
    ;;
  MISSING)
    report "${IDENTITY_KEY}" "the identity-based host-storage setting is ABSENT from the live site. Without it the host has no way to reach its own required storage by managed identity. It is declared in apps/infrastructure/modules/functions/main.tf and asserted by the module's terraform tests, so its absence live means the apply did not reach this app (or something removed it out of band)"
    ;;
  DUPLICATE)
    report "${IDENTITY_KEY}" "the live site carries MORE THAN ONE entry for this setting. Which one the host resolves is not determinable from here, so the identity configuration cannot be asserted. Fail-closed"
    ;;
  NONSTRING)
    report "${IDENTITY_KEY}" "the live setting exists but its value is not a JSON string (null or a non-string type), so it cannot equal the expected account name. Fail-closed"
    ;;
  MISMATCH)
    # The observed value is withheld; the expected one came from the caller.
    report "${IDENTITY_KEY}" "the live value does NOT equal the expected storage account name. expected='${ACCOUNT_NAME}' observed=[REDACTED] — the host would authenticate against the wrong account, or against nothing. Inspect the live setting directly rather than in this log"
    ;;
  __PROBE_ERROR__)
    die "the ${IDENTITY_KEY} comparison itself failed on ${SRC} — refusing to report PASS on a comparison that did not provably run"
    ;;
  *)
    die "the ${IDENTITY_KEY} comparison returned an unrecognized verdict — refusing to interpret it. This is a bug in this gate, and it fails closed by design"
    ;;
esac

# --- 5. Non-fatal operator NOTES --------------------------------------------
# Reported, never enforced: names worth a look that are not this gate's
# contract. Case-folded like the comparisons, so a variant of either key is not
# reported twice.
other_hoststorage="$(printf '%s\n' "${JSON}" | jq -r --arg s "${SCALAR_KEY}" --arg i "${IDENTITY_KEY}" '
  ($s | ascii_downcase) as $sl
  | ($i | ascii_downcase) as $il
  | .[].name
  | select((. | ascii_downcase) | startswith($sl) and . != $sl and . != $il)
' 2>/dev/null || echo "__PROBE_ERROR__")"
[ "${other_hoststorage}" = "__PROBE_ERROR__" ] && \
  die "the host-storage variant probe itself failed on ${SRC} — refusing to report PASS on a partially-run inspection"
if [ -n "${other_hoststorage}" ]; then
  echo "  NOTE: additional ${SCALAR_KEY}* setting NAMES are present on the live site (the account-name and *ServiceUri forms are ALTERNATIVES, not complements — see modules/functions/main.tf):"
  printf '%s\n' "${other_hoststorage}" | sed 's/^/          /'
fi

deploy_connstr="$(printf '%s\n' "${JSON}" | jq -r '
  .[].name | select(test("DEPLOYMENT_STORAGE_CONNECTION_STRING"; "i"))
' 2>/dev/null || echo "__PROBE_ERROR__")"
[ "${deploy_connstr}" = "__PROBE_ERROR__" ] && \
  die "the deployment-storage probe itself failed on ${SRC} — refusing to report PASS on a partially-run inspection"
if [ -n "${deploy_connstr}" ]; then
  echo "  NOTE: a deployment-storage connection-string setting NAME is present. The module declares no such setting; the azurerm provider's Function App UPDATE path injects it, so its presence is forensic evidence that an UPDATE (not a create, and not 'func azure functionapp publish') was the injector here too:"
  printf '%s\n' "${deploy_connstr}" | sed 's/^/          /'
fi

# --- 6. Verdict -------------------------------------------------------------
# PASS is re-derived from the two comparisons (scalar count exactly 0, verdict
# exactly MATCH), not from the violation counter.
echo
if [ "${violations}" -ne 0 ] || [ "${scalar_count}" -ne 0 ] || [ "${acct_state}" != "MATCH" ]; then
  if [ "${scalar_present}" -eq 1 ]; then
    echo "${PROG}: FAILED — the scalar ${SCALAR_KEY} setting is on the live site and SHADOWS ${IDENTITY_KEY}. Delete that ONE setting on that ONE app and re-run this gate. Do NOT restore shared keys, and do NOT remove the account-name setting (that rollback is strictly worse than the defect)." >&2
    exit 3
  fi
  echo "${PROG}: FAILED — ${violations} live host-storage violation(s)." >&2
  exit 1
fi
echo "${PROG}: PASS — the scalar ${SCALAR_KEY} setting is ABSENT from the live site and ${IDENTITY_KEY} equals ${ACCOUNT_NAME}."
exit 0
