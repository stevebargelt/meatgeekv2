#!/usr/bin/env bash
#
# tf-plan-secret-inspection.sh: the fail-closed plan/state secret gate.
#
# The authoritative pre-apply gate (tf-static-checks.sh's HCL scan is best
# effort). Run it on the plan before apply and on the state after apply: values
# unknown until apply are concrete only in state.
#
# What it does:
#   1. Loads a `terraform show -json` plan or state (file, plan binary, or stdin)
#      and refuses anything that is not one, or has a key of the wrong type.
#   2. Walks every resource in every module, from planned_values, values and
#      resource_changes[].change.after, plus every output.
#   3. Inspects VALUES, never setting names, in the sinks a credential could
#      reach: app settings (azurerm maps and the azapi site's appSettings),
#      site_config and deployment-storage fields, and outputs.
#   4. A value carrying a credential marker (CRED_MARKER_RE) is a violation,
#      except the full App Insights connection string in a Function App
#      telemetry sink, accepted only while every API App Insights resource has
#      local auth off and its InstrumentationKey is one of theirs
#      (docs/adr/0005). As an output it is a violation, with one exception: the
#      browser RUM resource's own connection string as the
#      browser_rum_connection_string output, for the web build.
#   5. Data-service resources keep their own keys in state; that residual is
#      accepted only when local/key auth is off on the resource. IoT Hub and the
#      browser RUM App Insights resource (root azurerm_application_insights.
#      browser_rum, and only it) are the documented exceptions (docs/adr/0005).
#
# Exit codes: 0 when the inspection ran to the end and found nothing; 1 on any
# violation and on anything that stops it running (no jq or mktemp, bad input,
# an inconclusive ikey comparison). A gate that cannot run never passes
# (CODING_STANDARDS.md "Every check can fail").
#
# Portability: plain POSIX sh features only, so it behaves the same under macOS
# bash 3.2, bash 5 and dash: no ${v,,}, no arrays, no here-strings, no process
# substitution. A construct that errors on one shell while the gate still
# reaches PASS is fail-open.
#
# Usage:
#   tf-plan-secret-inspection.sh <plan.json>     # a `terraform show -json` doc
#   tf-plan-secret-inspection.sh <tfplan>        # a plan binary (needs terraform)
#   terraform show -json tfplan | tf-plan-secret-inspection.sh   # via stdin
#   tf-plan-secret-inspection.sh --json <file>   # force JSON interpretation
set -u
# pipefail only where the shell has it (dash does not). Every pipeline starts with
# echo or printf, so correctness does not depend on it.
if (set -o pipefail) 2>/dev/null; then set -o pipefail; fi

TAB="$(printf '\t')"

die() { echo "tf-plan-secret-inspection: FATAL: $*" >&2; exit 1; }   # fail-closed

command -v jq >/dev/null 2>&1 || die "jq is required but not on PATH"
# Rows are staged in temp files and read back with `< file` (a pipe would run the
# loops in a subshell). Without mktemp the gate would read zero rows and pass.
command -v mktemp >/dev/null 2>&1 || die "mktemp is required but not on PATH"

# Portable lowercase.
lc() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

# --- 1. Load the plan JSON --------------------------------------------------
SRC=""            # human label for messages
JSON=""
force_json=0
if [ "${1:-}" = "--json" ]; then
  force_json=1
  shift
fi

read_input() {
  local arg
  arg="${1:-}"
  if [ -z "${arg}" ] || [ "${arg}" = "-" ]; then
    SRC="stdin"
    cat
    return
  fi
  [ -f "${arg}" ] || die "input not found: ${arg}"
  SRC="${arg}"
  # A JSON file (or --json) is used as is; anything else is rendered by terraform.
  if [ "${force_json}" -eq 1 ] || jq -e . "${arg}" >/dev/null 2>&1; then
    cat "${arg}"
    return
  fi
  command -v terraform >/dev/null 2>&1 || \
    die "input '${arg}' is not JSON and terraform is not on PATH to render it"
  terraform show -json "${arg}" 2>/dev/null || \
    die "terraform show -json failed on plan binary: ${arg}"
}

# read_input's die() exits its subshell; stop here with one fatal.
if [ -z "${1:-}" ] || [ "${1:-}" = "-" ]; then SRC="stdin"; else SRC="${1}"; fi
if ! JSON="$(read_input "${1:-}")"; then
  exit 1
fi
[ -n "${JSON}" ] || die "no plan input (empty ${SRC:-input})"
printf '%s\n' "${JSON}" | jq -e . >/dev/null 2>&1 || die "input is not valid JSON (${SRC})"

# --- 1b. Fail-closed STRUCTURAL validation ----------------------------------
# Valid JSON is not enough: `{}` would walk nothing and pass. Require a top-level
# object with format_version and a plan or state resource container.
top_type="$(printf '%s\n' "${JSON}" | jq -r 'type' 2>/dev/null || true)"
[ "${top_type}" = "object" ] || \
  die "cannot inspect: unrecognized/empty terraform JSON (${SRC}) — top-level is '${top_type:-unknown}', expected a 'terraform show -json' object"
# And the right types: the collectors below use jq's error-suppressing `?` and
# `// empty`, so `"resource_changes": "nope"` would walk nothing and pass. null
# counts as absent (a state document omits resource_changes); an empty array is
# a valid no-op plan.
shape_type_errors="$(printf '%s\n' "${JSON}" | jq -r '
  def wrong($path; $v; $want):
    if ($v | type) == "null" then empty
    elif ($v | type) != $want then $path + " must be " + $want + ", got " + ($v | type)
    else empty end;
  [
    wrong("resource_changes"; .resource_changes; "array"),
    wrong("planned_values";   .planned_values;   "object"),
    wrong("values";           .values;           "object"),
    wrong("output_changes";   .output_changes;   "object"),
    (if (.planned_values | type) == "object"
       then wrong("planned_values.root_module"; .planned_values.root_module; "object")
       else empty end),
    (if (.values | type) == "object"
       then wrong("values.root_module"; .values.root_module; "object")
       else empty end),
    (if (.planned_values | type) == "object"
       then wrong("planned_values.outputs"; .planned_values.outputs; "object")
       else empty end),
    (if (.values | type) == "object"
       then wrong("values.outputs"; .values.outputs; "object")
       else empty end)
  ] | join("; ")
' 2>/dev/null || echo "__PROBE_ERROR__")"
[ "${shape_type_errors}" = "__PROBE_ERROR__" ] && \
  die "cannot inspect: the schema TYPE probe itself failed on ${SRC} — refusing to report PASS on a document whose structure could not be validated"
[ -z "${shape_type_errors}" ] || \
  die "cannot inspect: ${SRC} carries a recognized terraform key with an UNEXPECTED TYPE — ${shape_type_errors}. A key of the wrong type is silently skipped by the error-suppressing collectors below, which would walk nothing and report a vacuous PASS; refusing to inspect a malformed document"

has_shape="$(printf '%s\n' "${JSON}" | jq -r '
  (has("format_version"))
  and (
    (.planned_values.root_module? != null)
    or (.values.root_module? != null)
    or (.resource_changes? != null)
  )
' 2>/dev/null || echo "error")"
[ "${has_shape}" = "true" ] || \
  die "cannot inspect: unrecognized/empty terraform JSON (${SRC}) — missing format_version and/or planned_values.root_module / values.root_module / resource_changes; refusing to report PASS on a document that is not a recognizable terraform plan or state"

# --- 2. Normalize the resource + output universe ----------------------------
# Union of planned_values, values and resource_changes[].change.after: a plan's
# computed values can first appear in change.after, a state's are under values.
# after_unknown values cannot be read before apply, hence the post-apply run.
# A collection error dies rather than walking an empty set.
RESOURCES="$(printf '%s\n' "${JSON}" | jq -c '
  def modtree: recurse(.child_modules[]?) | .resources[]?;
  [
    (.planned_values.root_module // empty | modtree),
    (.values.root_module // empty | modtree),
    (.resource_changes[]? | {type: .type, address: .address, values: (.change.after // {})})
  ]
' 2>/dev/null)" || die "cannot inspect: failed to collect the resource universe from ${SRC}"

# The browser RUM resource (docs/adr/0005, #592): the one App Insights resource
# allowed local auth on, because the browser's JavaScript SDK cannot use Entra.
# Matched by its root-module address, so the same name in a module, or any
# other App Insights resource, gets no allowance. Its connection string may
# leave only as RUM_OUTPUT_PATH, for the web build. The fixture runner checks
# both names against main.tf and outputs.tf.
RUM_AI_ADDRESS_RE='^azurerm_application_insights[.]browser_rum(\[0\])?$'
RUM_OUTPUT_PATH="output.browser_rum_connection_string"

# Local auth must be off on every API App Insights resource (all but the
# browser RUM one), and there must be at least one (`all` over an empty set is
# true). select(. != null) keeps a real false.
ai_count="$(printf '%s\n' "${RESOURCES}" | jq --arg rum "${RUM_AI_ADDRESS_RE}" '[.[] | select(.type=="azurerm_application_insights" and ((.address // "") | test($rum) | not))] | length' 2>/dev/null)" || die "cannot inspect: failed to collect App Insights count from ${SRC}"
ai_local_auth_disabled="$(printf '%s\n' "${RESOURCES}" | jq --arg rum "${RUM_AI_ADDRESS_RE}" '[.[] | select(.type=="azurerm_application_insights" and ((.address // "") | test($rum) | not)) | .values.local_authentication_enabled | select(. != null)] | (length > 0) and all(. == false)' 2>/dev/null)" || die "cannot inspect: failed to collect App Insights local-auth-disabled from ${SRC}"

# ikeys, so a connection string can be tied to its resource and a bare ikey
# copied into a sink is caught. ai_ikeys: the API resources', the only ones a
# Function App may carry. rum_ikeys: the browser RUM resource's, the only ones
# its output may carry. all_ai_ikeys: both, for the bare-ikey check. The
# resources' own keys in state are handled in 2b like any data service. Empty
# before apply when the ikey is still unknown; a jq failure dies.
ai_ikeys="$(printf '%s\n' "${RESOURCES}" | jq -r --arg rum "${RUM_AI_ADDRESS_RE}" '[.[] | select(.type=="azurerm_application_insights" and ((.address // "") | test($rum) | not)) | .values.instrumentation_key] | map(select(. != null and . != "")) | .[]' 2>/dev/null)" || die "cannot inspect: failed to collect App Insights instrumentation keys from ${SRC}"
ai_ikeys="$(printf '%s\n' "${ai_ikeys}" | sort -u)"
rum_ikeys="$(printf '%s\n' "${RESOURCES}" | jq -r --arg rum "${RUM_AI_ADDRESS_RE}" '[.[] | select(.type=="azurerm_application_insights" and ((.address // "") | test($rum))) | .values.instrumentation_key] | map(select(. != null and . != "")) | .[]' 2>/dev/null)" || die "cannot inspect: failed to collect the browser RUM instrumentation keys from ${SRC}"
rum_ikeys="$(printf '%s\n' "${rum_ikeys}" | sort -u)"
all_ai_ikeys="$(printf '%s\n%s\n' "${ai_ikeys}" "${rum_ikeys}" | grep -v '^$' | sort -u || true)"

# --- 2b. Collect the INHERENT-KEY data-service resources ---------------------
# These resources keep their own keys in state; the residual is accepted only
# when local/key auth is off (docs/adr/0005). The flag per type:
#     azurerm_cosmosdb_account     -> local_authentication_enabled  == false
#     azurerm_storage_account      -> shared_access_key_enabled     == false
#     azurerm_signalr_service      -> local_auth_enabled            == false
#     azurerm_eventhub_namespace   -> local_authentication_enabled  == false
#     azurerm_application_insights -> local_authentication_enabled  == false
# IoT Hub keeps SAS on for Devices and is accepted with a note; so is the
# browser RUM resource, whose row type is "browser_rum". One row per address
# (<type> TAB <address> TAB <disabled>); a flag known in either source proves
# it, and an unknown flag is a violation.
data_service_rows="$(printf '%s\n' "${RESOURCES}" | jq -r --arg rum "${RUM_AI_ADDRESS_RE}" '
  [ .[]
    | select(.type=="azurerm_cosmosdb_account"
          or .type=="azurerm_storage_account"
          or .type=="azurerm_signalr_service"
          or .type=="azurerm_eventhub_namespace"
          or .type=="azurerm_application_insights"
          or .type=="azurerm_iothub")
    | { type: (if .type=="azurerm_application_insights" and ((.address // "") | test($rum))
               then "browser_rum" else .type end),
        address: .address,
        disabled: (
          if   .type=="azurerm_cosmosdb_account"     then (.values.local_authentication_enabled == false)
          elif .type=="azurerm_storage_account"      then (.values.shared_access_key_enabled == false)
          elif .type=="azurerm_signalr_service"      then (.values.local_auth_enabled == false)
          elif .type=="azurerm_eventhub_namespace"   then (.values.local_authentication_enabled == false)
          elif .type=="azurerm_application_insights" then (.values.local_authentication_enabled == false)
          else false end)
      }
  ]
  | group_by(.address)
  | map({ type: (.[0].type), address: (.[0].address), disabled: (map(.disabled) | any) })
  | .[]
  | [ .type, .address, (.disabled | tostring) ]
  | @tsv
' 2>/dev/null)" || die "cannot inspect: failed to collect the data-service resource universe from ${SRC}"

# --- 2c. The azapi Functions storage account -------------------------------
# It is an azapi Microsoft.Storage/storageAccounts resource (docs/adr/0004), so
# "shared key off" is body.properties.allowSharedKeyAccess == false; anything
# else is a violation. A JSON-string body (azapi 1.x) is decoded too.
azapi_storage_rows="$(printf '%s\n' "${RESOURCES}" | jq -r '
  [ .[]
    | select(.type=="azapi_resource")
    | . as $r
    | ($r.values.type // "") as $azt
    | select($azt | test("^Microsoft.Storage/storageAccounts@"))
    | ($r.values.body
       | if type=="string" then (try fromjson catch {}) else . end) as $body
    | { address: $r.address,
        disabled: ($body.properties.allowSharedKeyAccess == false) }
  ]
  | .[]
  | [ "azapi_storage", .address, (.disabled | tostring) ]
  | @tsv
' 2>/dev/null)" || die "cannot inspect: failed to collect azapi Microsoft.Storage/storageAccounts resources from ${SRC}"

# --- 3. Collect the sink VALUES (app_settings + outputs) as TSV --------------
# One row per value: <sink-kind> TAB <path> TAB <value>. A jq failure dies; an
# empty result is fine.
app_setting_rows="$(printf '%s\n' "${RESOURCES}" | jq -r '
  .[]
  | select(.type | test("function_app|web_app|app_service"))
  | . as $r
  | ($r.values.app_settings // {})
  | to_entries[]
  | ["app_setting", ($r.address + " :: app_settings[\"" + .key + "\"]"), (.value | tostring)]
  | @tsv
' 2>/dev/null)" || die "cannot inspect: failed to collect Function App / Web App / App Service app_settings sink values from ${SRC}"
app_setting_rows="$(printf '%s\n' "${app_setting_rows}" | sort -u)"

# Outputs from all three places, same rules.
output_rows="$(printf '%s\n' "${JSON}" | jq -r '
  (
    ((.planned_values.outputs // {}) | to_entries[] | {k: .key, v: .value.value}),
    ((.values.outputs // {})         | to_entries[] | {k: .key, v: .value.value}),
    ((.output_changes // {})         | to_entries[] | {k: .key, v: .value.after})
  )
  | ["output", ("output." + .k), (.v | tostring)]
  | @tsv
' 2>/dev/null)" || die "cannot inspect: failed to collect root/output sink values from ${SRC}"
output_rows="$(printf '%s\n' "${output_rows}" | sort -u)"

# azurerm Flex sinks: site_config strings, the deployment endpoint (no SAS), and
# storage_access_key, which is rejected on presence (a raw key has no marker).
# Nothing declares this resource since the azapi move; it goes with the
# custody-transfer blocks in main.tf.
flex_sink_rows="$(printf '%s\n' "${RESOURCES}" | jq -r '
  .[]
  | select(.type == "azurerm_function_app_flex_consumption")
  | . as $r
  | (
      # Every string leaf anywhere under the site_config block.
      ( ($r.values.site_config // empty) | [.. | strings] | .[]
        | ["site_config", ($r.address + " :: site_config"), .] ),
      # The deployment blob-container endpoint — must be a plain URL, no SAS.
      ( ($r.values.storage_container_endpoint // empty)
        | ["site_config", ($r.address + " :: storage_container_endpoint"), .] ),
      # storage_access_key must be ABSENT under MI auth. A raw key has no lexical
      # marker, so route it through the dedicated unconditionally-rejected kind
      # rather than the marker classifier (which would let a bare base64 key pass).
      ( ($r.values.storage_access_key // empty) | select(. != "")
        | ["deploy_storage_key", ($r.address + " :: storage_access_key"), .] )
    )
  | @tsv
' 2>/dev/null)" || die "cannot inspect: failed to collect Flex Consumption site_config / deployment-storage sink values from ${SRC}"
flex_sink_rows="$(printf '%s\n' "${flex_sink_rows}" | sort -u)"

# The azapi site (docs/adr/0004): every appSettings entry is an "app_setting";
# every other string under body.properties is "site_config"; deployment storage
# that authenticates by connection string is "deploy_storage_auth", rejected on
# presence. A JSON-string body is decoded too.
azapi_site_rows="$(printf '%s\n' "${RESOURCES}" | jq -r '
  .[]
  | select(.type == "azapi_resource")
  | . as $r
  | (($r.values.type // "") | tostring) as $azt
  | select($azt | test("^Microsoft[.]Web/sites@"; "i"))
  | ($r.values.body
     | if type == "string" then (try fromjson catch {}) else . end) as $body
  | (if ($body | type) == "object" then ($body.properties // {}) else {} end) as $p
  | (
      ( ($p.siteConfig.appSettings // []) | .[]?
        | ["app_setting",
           ($r.address + " :: body.properties.siteConfig.appSettings[\"" + ((.name // "") | tostring) + "\"]"),
           ((.value // "") | tostring)] ),
      ( ($p | del(.siteConfig.appSettings)) | [.. | strings] | .[]
        | ["site_config", ($r.address + " :: body.properties"), .] ),
      ( ($p.functionAppConfig.deployment.storage.authentication // {}) as $a
        | select(((($a.type // "") | tostring | ascii_downcase) == "storageaccountconnectionstring")
                 or ((($a.storageAccountConnectionStringName // "") | tostring) != ""))
        | ["deploy_storage_auth",
           ($r.address + " :: body.properties.functionAppConfig.deployment.storage.authentication"),
           "-"] )
    )
  | @tsv
' 2>/dev/null)" || die "cannot inspect: failed to collect azapi Microsoft.Web/sites (Function App) sink values from ${SRC}"
azapi_site_rows="$(printf '%s\n' "${azapi_site_rows}" | sort -u)"

# --- 4. Classify every collected VALUE --------------------------------------
# Markers that appear INSIDE a credential value, matched case-insensitively and
# tolerant of spaces before '=', plus SAS (`sig=`, SharedAccessSignature=).
# Endpoint values without a key do not match, so identity-based `__serviceUri`
# style settings pass. A best-effort guard against known credential shapes; the
# real defence is identity-based design and plan review.
CRED_MARKER_RE='(InstrumentationKey|AccountKey|SharedAccessKeyName|SharedAccessKey|SharedAccessSignature|AccessKey|Password|PrimaryKey|SecondaryKey|primary_key|secondary_key|primaryKey|secondaryKey)[[:space:]]*=|[?&][[:space:]]*sig[[:space:]]*='
# The App Insights connection string has both InstrumentationKey and
# IngestionEndpoint.
AI_CONNSTR_RE='InstrumentationKey=.*IngestionEndpoint=|IngestionEndpoint=.*InstrumentationKey='

violations=0
# report <sink-kind> <path> <reason>
# Prints identifiers only, never a value: this log is retained and widely read,
# and a gate that prints the secret it rejects leaks it. $1 is a fixed kind, $2
# an address and attribute NAME, $3 prose and non-secret scalars; write
# [REDACTED] where a value would go. The
# secret-gate-foreign-ikey-sentinel.json fixture drives every reject path and
# fails if its sentinel is printed; a new reject path goes into that fixture.
report() {
  echo "  ✗ VIOLATION [$1] $2" >&2
  echo "        reason: $3" >&2
  violations=$((violations + 1))
}

# Is <ikey> in the newline-separated <list>? Case-insensitive. An empty needle
# or an empty list is "no", so the caller reports a violation. The loop splits
# on newlines in this shell (no here-string).
ikey_in_list() {
  local needle list ik oldifs
  needle="$(lc "${1:-}")"
  list="${2:-}"
  [ -z "${needle}" ] && return 1
  [ -z "${list}" ] && return 1
  oldifs="${IFS}"
  IFS='
'
  set -f
  for ik in ${list}; do
    [ -z "${ik}" ] && continue
    if [ "${needle}" = "$(lc "${ik}")" ]; then
      IFS="${oldifs}"; set +f; return 0
    fi
  done
  IFS="${oldifs}"; set +f
  return 1
}

# Is <ikey> one of the API App Insights resources' ikeys?
ikey_is_managed() { ikey_in_list "${1:-}" "${ai_ikeys}"; }

# Does <value> carry an API App Insights ikey anywhere, under any keyword or
# none? Case-insensitive. The browser RUM output may hold only the RUM key, so
# `InstrumentationKey=<rum>;X=<api ikey>` must not pass as one marker.
value_contains_api_ikey() {
  local v ik oldifs
  v="$(lc "${1:-}")"
  [ -z "${ai_ikeys}" ] && return 1
  oldifs="${IFS}"
  IFS='
'
  set -f
  for ik in ${ai_ikeys}; do
    [ -z "${ik}" ] && continue
    case "${v}" in
      *"$(lc "${ik}")"*) IFS="${oldifs}"; set +f; return 0 ;;
    esac
  done
  IFS="${oldifs}"; set +f
  return 1
}

# A sink value equal to any App Insights ikey, the browser RUM one included:
# prohibited whatever the local-auth state.
value_is_bare_ikey() {
  local v ik oldifs
  v="$1"
  [ -z "${all_ai_ikeys}" ] && return 1
  oldifs="${IFS}"
  IFS='
'
  set -f
  for ik in ${all_ai_ikeys}; do
    [ -z "${ik}" ] && continue
    if [ "${v}" = "${ik}" ]; then
      IFS="${oldifs}"; set +f; return 0
    fi
  done
  IFS="${oldifs}"; set +f
  return 1
}

inspect_rows() {
  # Rows on stdin: kind TAB path TAB value. Called with `< file`, so the violation
  # counter survives.
  local kind path value embedded_ikey ikey_state ikey_count rest
  while IFS="${TAB}" read -r kind path value; do
    [ -z "${kind}" ] && continue

    # Deployment storage that authenticates by connection string, or a Flex
    # storage_access_key: rejected on presence, before any marker test (a raw key
    # has no marker). Neither row prints a value.
    if [ "${kind}" = "deploy_storage_auth" ]; then
      report "${kind}" "${path}" "Flex deployment storage on the azapi Function App site authenticates by connection string (authentication.type StorageAccountConnectionString or a storageAccountConnectionStringName) — that path keeps a shared-key connection string in an app setting; deployment storage must authenticate as SystemAssignedIdentity (MG-24, HAR-15)"
      continue
    fi

    if [ "${kind}" = "deploy_storage_key" ]; then
      report "${kind}" "${path}" "raw deployment-storage account key VALUE on the Flex Consumption Function App — the deployment container must use storage_authentication_type=SystemAssignedIdentity (no shared key); a key persisted in state is a LIVE credential (MG-24: shared_access_key stays disabled)"
      continue
    fi

    # A bare ikey in a sink is prohibited whatever the local-auth state.
    if value_is_bare_ikey "${value}"; then
      report "${kind}" "${path}" "bare App Insights instrumentation key copied into a ${kind} value (permitted only embedded in the full conn string under local-auth-disabled)"
      continue
    fi

    # Credential at all? Case-insensitive, because Azure reads connection-string
    # keywords in any case. The value goes to grep through a here-document, not
    # `printf | grep -q`, whose SIGPIPE under pipefail would read as "no marker".
    if ! grep -qiE "${CRED_MARKER_RE}" <<EOF
${value}
EOF
    then
      continue   # non-secret value (endpoint / URI / plain string) — fine
    fi

    # The only accepted credential: the full App Insights connection string in an
    # app_setting or site_config sink, with local auth off. Any other kind (an
    # output) is an export surface.
    if grep -qiE "${AI_CONNSTR_RE}" <<EOF
${value}
EOF
    then
      # The browser RUM exception (docs/adr/0005, #592): its own connection
      # string, carrying one of its ikeys and no other credential marker, as
      # the one output the web build reads. Anything else falls through.
      if [ "${kind}" = "output" ] && [ "${path}" = "${RUM_OUTPUT_PATH}" ]; then
        embedded_ikey="$(printf '%s' "${value}" | grep -oiE 'InstrumentationKey=[^;"]+' | head -n1 | cut -d= -f2)"
        ikey_count="$(printf '%s' "${value}" | grep -oiE 'InstrumentationKey[[:space:]]*=' | wc -l | tr -d ' ')"
        rest="$(printf '%s' "${value}" | sed 's/[Ii][Nn][Ss][Tt][Rr][Uu][Mm][Ee][Nn][Tt][Aa][Tt][Ii][Oo][Nn][Kk][Ee][Yy][[:space:]]*=//g')"
        if [ "${ikey_count}" = "1" ] && [ -n "${embedded_ikey}" ] && ikey_in_list "${embedded_ikey}" "${rum_ikeys}" \
           && ! value_contains_api_ikey "${value}" \
           && ! grep -qiE "${CRED_MARKER_RE}" <<EOF
${rest}
EOF
        then
          echo "  · accepted browser RUM connection string as ${path} (its key is public by design and can only write to that resource; docs/adr/0005, #592)"
          continue
        fi
      fi
      if { [ "${kind}" = "app_setting" ] || [ "${kind}" = "site_config" ]; } && [ "${ai_local_auth_disabled}" = "true" ]; then
        # Bound to the managed resource: the embedded ikey must be non-empty and one of
        # this document's own. A lookalike with a foreign or missing ikey is a violation.
        embedded_ikey="$(printf '%s' "${value}" | grep -oiE 'InstrumentationKey=[^;"]+' | head -n1 | cut -d= -f2)"
        if [ -n "${embedded_ikey}" ] && ikey_is_managed "${embedded_ikey}"; then
          echo "  · accepted App Insights residual (managed ikey non-authenticating; local_authentication_enabled=false): ${path}"
          continue
        fi
        # Report presence, never the value: the address in ${path} is where to look.
        if [ -n "${embedded_ikey}" ]; then
          ikey_state="an InstrumentationKey [REDACTED] that is NOT one of"
        else
          ikey_state="NO extractable InstrumentationKey, so it cannot be matched against"
        fi
        report "${kind}" "${path}" "App Insights connection string carries ${ikey_state} the plan/state's managed azurerm_application_insights instrumentation_key values — a foreign/lookalike connection string is not the accepted residual (ai_count=${ai_count}). The offending VALUE is withheld from this log on purpose; inspect it in the plan at the address above"
        continue
      fi
      if [ "${kind}" != "app_setting" ] && [ "${kind}" != "site_config" ]; then
        report "${kind}" "${path}" "App Insights connection string exported as an ${kind} (export surface — never accepted, even under local-auth-disabled; the one exception is the browser RUM resource's own connection string, alone, as ${RUM_OUTPUT_PATH})"
        continue
      fi
      # app_setting or site_config with local auth on.
      report "${kind}" "${path}" "full App Insights connection string (InstrumentationKey present) in ${kind} WITHOUT local_authentication_enabled=false on azurerm_application_insights — the embedded ikey could authenticate ingestion (MG-24 item 2 invariant violated; ai_count=${ai_count})"
      continue
    fi

    # Any other credential.
    report "${kind}" "${path}" "prohibited credential VALUE (connection string / SAS / access|account|primary key) reached a ${kind}"
  done
}

inspect_data_services() {
  # Rows on stdin: type TAB address TAB disabled. Called with `< file`, so the
  # violation counter survives.
  local rtype raddr rdisabled
  while IFS="${TAB}" read -r rtype raddr rdisabled; do
    [ -z "${rtype}" ] && continue
    rdisabled="$(lc "${rdisabled}")"
    if [ "${rtype}" = "azurerm_iothub" ]; then
      echo "  · accepted IoT Hub key residual (DOCUMENTED EXCEPTION: devices/data-pusher/device-controller authenticate with SAS keys, so key auth is intentionally kept enabled; mitigated by restricted, container-scoped state access — MG-24 ADR): ${raddr}"
      continue
    fi
    if [ "${rtype}" = "browser_rum" ]; then
      echo "  · accepted browser RUM App Insights key residual (DOCUMENTED EXCEPTION: the browser's JavaScript SDK cannot use Entra, so this one resource keeps local auth on; its key ships in the web bundle and can write telemetry to it, never read — docs/adr/0005, #592; local auth disabled=${rdisabled}): ${raddr}"
      continue
    fi
    if [ "${rdisabled}" = "true" ]; then
      echo "  · accepted inherent key residual (local/key auth disabled — the in-state key of ${rtype} is non-authenticating): ${raddr}"
      continue
    fi
    report "resource" "${raddr}" "TF-managed ${rtype} persists its inherent key/connection-string/instrumentation-key attributes in state, but local/key auth is NOT disabled on it — that in-state key is a LIVE credential. Set local_authentication_enabled=false (Cosmos / App Insights / Event Hubs namespace) / shared_access_key_enabled=false (Storage) / local_auth_enabled=false (SignalR) to make the residual non-authenticating (MG-24 gate)"
  done
}

inspect_azapi_storage() {
  # Rows on stdin: type TAB address TAB disabled. allowSharedKeyAccess must be
  # exactly false.
  local rtype raddr rdisabled
  while IFS="${TAB}" read -r rtype raddr rdisabled; do
    [ -z "${rtype}" ] && continue
    rdisabled="$(lc "${rdisabled}")"
    if [ "${rdisabled}" = "true" ]; then
      echo "  · accepted azapi storage account (Microsoft.Storage/storageAccounts body sets allowSharedKeyAccess=false — no shared key can authenticate or leak; created over the ARM control plane so no data-plane op at apply): ${raddr}"
      continue
    fi
    report "resource" "${raddr}" "azapi Microsoft.Storage/storageAccounts body does NOT set allowSharedKeyAccess=false — a shared-key-enabled account mints a LIVE account key into state. Set body.properties.allowSharedKeyAccess=false (MG-24 gate: the functions storage account is created over the ARM control plane and keeps shared key disabled)"
  done
}

echo "tf-plan-secret-inspection: inspecting ${SRC} (API App Insights resources: ${ai_count}, local-auth-disabled(all)=${ai_local_auth_disabled})"

# Rows are staged in temp files and read with `< file`, so the loops run in this
# shell (no pipe or process substitution: dash). mktemp must succeed with a
# non-empty path, or every redirect goes to "" and the gate passes having read
# nothing. All three paths exist and are trapped before the first mktemp.
rows_file=""
ds_file=""
azapi_ds_file=""
cleanup_tempfiles() {
  for _tmpf in "${rows_file}" "${ds_file}" "${azapi_ds_file}"; do
    [ -n "${_tmpf}" ] && rm -f "${_tmpf}"
  done
  return 0
}
trap cleanup_tempfiles EXIT

rows_file="$(mktemp)" || die "cannot create a temp file to stage the sink rows (mktemp failed; TMPDIR=${TMPDIR:-/tmp}) — refusing to report PASS on an inspection that cannot run"
[ -n "${rows_file}" ] || die "mktemp returned an EMPTY path for the sink rows (TMPDIR=${TMPDIR:-/tmp}) — refusing to report PASS on an inspection that cannot run"
{ printf '%s\n' "${app_setting_rows}"; printf '%s\n' "${flex_sink_rows}"; printf '%s\n' "${azapi_site_rows}"; printf '%s\n' "${output_rows}"; } \
  | grep -v '^[[:space:]]*$' > "${rows_file}" || true
inspect_rows < "${rows_file}"

# The data-service and azapi storage rows, the same way.
ds_file="$(mktemp)" || die "cannot create a temp file to stage the data-service rows (mktemp failed; TMPDIR=${TMPDIR:-/tmp}) — refusing to report PASS on an inspection that cannot run"
[ -n "${ds_file}" ] || die "mktemp returned an EMPTY path for the data-service rows (TMPDIR=${TMPDIR:-/tmp}) — refusing to report PASS on an inspection that cannot run"
azapi_ds_file="$(mktemp)" || die "cannot create a temp file to stage the azapi storage rows (mktemp failed; TMPDIR=${TMPDIR:-/tmp}) — refusing to report PASS on an inspection that cannot run"
[ -n "${azapi_ds_file}" ] || die "mktemp returned an EMPTY path for the azapi storage rows (TMPDIR=${TMPDIR:-/tmp}) — refusing to report PASS on an inspection that cannot run"
printf '%s\n' "${data_service_rows}" | grep -v '^[[:space:]]*$' > "${ds_file}" || true
inspect_data_services < "${ds_file}"

printf '%s\n' "${azapi_storage_rows}" | grep -v '^[[:space:]]*$' > "${azapi_ds_file}" || true
inspect_azapi_storage < "${azapi_ds_file}"

echo
if [ "${violations}" -ne 0 ]; then
  echo "tf-plan-secret-inspection: FAILED — ${violations} prohibited credential VALUE(s) in plan/state. DO NOT APPLY." >&2
  exit 1
fi
echo "tf-plan-secret-inspection: PASS — no prohibited credential VALUE reached app_settings or outputs."
exit 0
