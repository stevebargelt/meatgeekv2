#!/usr/bin/env bash
#
# tf-static-checks.sh: the credential-less static gate for the Terraform stack.
#
# Runs in CI (validate-infrastructure) and locally, with no Azure access and no
# state. Each check prints pass or FAIL. Any FAIL exits 1; a missing INFRA_DIR
# exits 2. A check that finds nothing to inspect fails (CODING_STANDARDS.md
# "Every check can fail").
#
#    1. No hardcoded subscription id, and never the legacy V1 id.
#    2. No timestamp() anywhere; budget windows use a time_static anchor.
#    3. No existing_cosmos_* (V1 shared-Cosmos adoption).
#    4. Remote-state keys for dev and prod are declared.
#    5. No *.tfstate on disk, git-ignored included.
#    6. The meatgeek-v2- naming prefix is present.
#    7. No secret output, direct or through an obfuscated index. Best effort;
#       the AUTHORITATIVE gate is tf-plan-secret-inspection.sh on the
#       `terraform show -json` plan and state.
#    8. No wildcard CORS.
#    9. Function App: managed identity, identity-based blob deployment storage,
#       shared key off, default-deny Easy Auth, no secret value in app settings.
#   9b. azapi is the only writer of the site and its config (docs/adr/0004).
#   9c. The site's identity declares identity_ids = [] so principal_id stays known.
#   9d. The Easy Auth config ignores only the tags ARM echoes.
#   10. The Functions storage account name derives from the subscription.
#   11. The IoT Hub Event Hubs endpoint authenticates by identity, not SAS.
#   12. The README documents tf-plan-secret-inspection.sh as a required
#       pre-apply gate, and no always-green `grep ... || echo` form.
#   13. Every role in the graph is in bootstrap/tf-managed-role-allowlist.tsv,
#       and every allowlisted role is in the graph (names only; bootstrap.sh
#       checks GUIDs live).
#   14. No role assignment scoped to a subscription or another resource group
#       (docs/adr/0017).
#   15. Terraform tests use mock providers and never apply.
#   16. Every module CI tests pins its providers and commits its lock file
#       (docs/adr/0013).
#   17. Every IoT Hub route triggers replacement on its endpoint's `.id`.
#   18. Every child that reaches a parent by `.name` triggers on the parent's
#       `.id`, and no replace_triggered_by names a bare resource (docs/adr/0014).
#   19. The cross-module Cosmos link: terraform_data.cosmos_target_ready and the
#       Cosmos endpoint's trigger on it, checked by address.
#   20. Cosmos routing partitions by the authenticated Device id
#       (docs/adr/0007).
#   21. DPS links to the IoT Hub by identity, never by key.
#   22. Every Prometheus alert rule's for is at least PT1M: Azure refuses less,
#       but only at apply (#753).
#
# OPERATOR-ACCEPTED RESIDUAL (docs/adr/0005): the App Insights resource's own
# key is in state, and its full connection string may sit in app settings only
# while local_authentication_enabled = false on it (the coupled invariant). Not
# a blanket App Insights exemption: checks 7 and 9 still fail it as an output,
# and fail every other secret value.
#
# Usage: tf-static-checks.sh [INFRA_DIR]   (default: apps/infrastructure)
#
# Shell rules for this file:
#   - Never pipe a variable into an early-exiting reader (`printf | grep -q`):
#     under pipefail, printf can die of SIGPIPE after grep matched, and the
#     check reports a violation that is not there. Use a here-string.
#   - Keep `case` and quoted patterns out of `$( )`: put them in a top-level
#     function. macOS bash 3.2 mis-parses them, and `set -u` then aborts the
#     script. tools/shell-checks/portability.sh parses this file under 3.2.
#   - awk programs are POSIX (CI runs mawk: no 3-argument match()).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="${1:-$(cd "${SCRIPT_DIR}/.." && pwd)}"

if [[ ! -d "${INFRA_DIR}" ]]; then
  echo "tf-static-checks: FATAL: infra dir not found: ${INFRA_DIR}" >&2
  exit 2
fi

# Terraform source files only. These content scans deliberately exclude *.sh
# (including this script) so the patterns spelled out above never self-match.
TF_INCLUDES=(--include='*.tf' --include='*.tfvars' --include='*.hcl')

# The known legacy V1 subscription id, assembled from parts so this script does
# not itself contain the literal as a single grep-able token.
V1_SUB_ID="c7e800cb-0ee6-4175-9605-a6b97c6f419f"
UUID_RE='[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'

fail=0
check() {
  # check <human-name> <matched-lines>
  local name="$1" hits="$2"
  if [[ -n "${hits}" ]]; then
    echo "✗ FAIL: ${name}" >&2
    echo "${hits}" | sed 's/^/    /' >&2
    fail=1
  else
    echo "✓ pass: ${name}"
  fi
}

# --- 1. Hardcoded subscription id -------------------------------------------
# a) a subscription_id assigned a UUID; b) the V1 id anywhere.
sub_hits="$(grep -rEn "subscription_id[[:space:]]*=[[:space:]]*\"${UUID_RE}\"" "${TF_INCLUDES[@]}" "${INFRA_DIR}" 2>/dev/null || true)"
v1_hits="$(grep -rEn "${V1_SUB_ID}" "${TF_INCLUDES[@]}" "${INFRA_DIR}" 2>/dev/null || true)"
check "no hardcoded subscription id" "$(printf '%s\n%s' "${sub_hits}" "${v1_hits}" | grep -v '^$' || true)"

# --- 2. Tag / budget-window drift via timestamp() ---------------------------
# Forbidden everywhere, formatdate()-wrapped included: formatdate(..., timestamp())
# moves the budget start date every month. Use a time_static anchor. Comment lines
# are skipped.
ts_hits="$(grep -rEn 'timestamp\(' "${TF_INCLUDES[@]}" "${INFRA_DIR}" 2>/dev/null | grep -vE '^[^:]+:[0-9]+:[[:space:]]*#' || true)"
check "no timestamp() drift (formatdate-wrapped included)" "${ts_hits}"

# --- 3. No V1 shared-Cosmos adoption ----------------------------------------
cosmos_hits="$(grep -rEn 'existing_cosmos_' "${TF_INCLUDES[@]}" "${INFRA_DIR}" 2>/dev/null || true)"
check "no existing_cosmos_* adoption" "${cosmos_hits}"

# --- 4. Per-environment remote-state keys present ---------------------------
missing_keys=""
for env in dev prod; do
  if ! grep -rqE "meatgeek-v2/${env}\.tfstate" "${TF_INCLUDES[@]}" "${INFRA_DIR}" 2>/dev/null; then
    missing_keys+="missing state key: meatgeek-v2/${env}.tfstate"$'\n'
  fi
done
check "per-env remote-state keys present" "${missing_keys%$'\n'}"

# --- 5. No local tfstate on disk (architect #1 V1-safety guard) -------------
# Any *.tfstate on disk fails, tracked, untracked or git-ignored: local state
# means Terraform runs against something other than the remote backend.
# .terraform/, node_modules and .nx are skipped.
state_hits="$(find "${INFRA_DIR}" -type d \( -name '.terraform' -o -name 'node_modules' -o -name '.nx' \) -prune -o \
  -type f \( -name '*.tfstate' -o -name '*.tfstate.*' \) -print 2>/dev/null || true)"
check "no local *.tfstate on disk (remote backend only)" "${state_hits}"

# --- 6. V2 naming prefix present --------------------------------------------
if grep -rqE 'meatgeek-v2-' "${TF_INCLUDES[@]}" "${INFRA_DIR}" 2>/dev/null; then
  check "V2 naming prefix (meatgeek-v2-) present" ""
else
  check "V2 naming prefix (meatgeek-v2-) present" "meatgeek-v2- prefix not found in any Terraform source"
fi

# --- 7. No secret OUTPUTS — BEST-EFFORT static guard (MG-24 S1) --------------
# Best effort: a grep cannot evaluate Terraform expressions, so it catches
# literal secret attributes and the common obfuscations (an index built with
# format/join/lookup/... or a string literal spelling a secret). The plan/state
# gate (tf-plan-secret-inspection.sh, check 12) is authoritative. Comment lines
# are skipped.
DIRECT_SECRET_RE='connection_string|primary_key|secondary_key|primary_access_key|secondary_access_key|access_key|[A-Za-z0-9_]*_access_key|instrumentation_key|primary_connection_string|secondary_connection_string|shared_access_policy|InstrumentationKey=|AccountKey=|SharedAccessKey='
# A resource/module/data reference indexed by a built key or a secret-spelling
# string literal. Numeric indexing (`.identity[0]`) does not match.
INDIRECT_SECRET_RE='(azurerm_|module\.|data\.)[A-Za-z0-9_.]+\[[[:space:]]*(format|join|lookup|element|coalesce|try)\(|(azurerm_|module\.|data\.)[A-Za-z0-9_.]+\[[[:space:]]*"[^"]*(connection|string|primary_key|secondary_key|access_key|instrumentation|password|secret|shared_access)[^"]*"[[:space:]]*\]'
# One exception (docs/adr/0005, #592): in the root outputs.tf, inside the
# `output "browser_rum_connection_string"` block only (header to its closing
# `}` at column 0), the output's name and the reference to that resource's own
# connection string are removed before the scan. The same reference under any
# other output name, and any other secret in that block, still fail. The
# plan/state gate checks the value carries that resource's key.
ROOT_OUTPUTS="${INFRA_DIR}/outputs.tf"
secret_output_hits=""
while IFS= read -r out_file; do
  out_text="$(cat "${out_file}" 2>/dev/null || true)"
  if [[ "${out_file}" -ef "${ROOT_OUTPUTS}" ]]; then
    out_text="$(awk '
      /^output[[:space:]]+"browser_rum_connection_string"[[:space:]]*[{]/ { rum = 1; sub(/"browser_rum_connection_string"/, "") }
      rum { gsub(/azurerm_application_insights[.]browser_rum[[][*][]][.]connection_string/, "") }
      { print }
      rum && /^[}]/ { rum = 0 }
    ' <<< "${out_text}")"
  fi
  direct="$(grep -nE "${DIRECT_SECRET_RE}" <<< "${out_text}" | grep -vE '^[0-9]+:[[:space:]]*#' || true)"
  indirect="$(grep -nE "${INDIRECT_SECRET_RE}" <<< "${out_text}" | grep -vE '^[0-9]+:[[:space:]]*#' || true)"
  hits="$(printf '%s\n%s' "${direct}" "${indirect}" | grep -v '^$' || true)"
  if [[ -n "${hits}" ]]; then
    secret_output_hits+="${out_file}:"$'\n'"${hits}"$'\n'
  fi
done < <(find "${INFRA_DIR}" -type d \( -name '.terraform' -o -name 'node_modules' -o -name '.nx' \) -prune -o -type f -name 'outputs.tf' -print 2>/dev/null)
check "no secret outputs — best-effort scan (direct + obfuscated index refs)" "${secret_output_hits%$'\n'}"

# --- 8. No wildcard CORS (MG-24 S2) -----------------------------------------
# allowed_origins must be explicit per-environment; a literal "*" is forbidden.
cors_hits="$(grep -rEn 'allowed_origins[[:space:]]*=[[:space:]]*\[[^]]*"\*"' "${TF_INCLUDES[@]}" "${INFRA_DIR}" 2>/dev/null || true)"
check "no wildcard CORS (allowed_origins = [\"*\"])" "${cors_hits}"

# --- 9. Function App identity + default-deny auth (MG-24 S1/S2) --------------
FUNC_MAIN="${INFRA_DIR}/modules/functions/main.tf"
func_posture=""
if [[ -f "${FUNC_MAIN}" ]]; then
  if ! grep -qE 'identity[[:space:]]*\{' "${FUNC_MAIN}" || ! grep -qE 'type[[:space:]]*=[[:space:]]*"SystemAssigned"' "${FUNC_MAIN}"; then
    func_posture+="Function App missing SystemAssigned managed identity"$'\n'
  fi
  # Since HAR-15 the site is an azapi Microsoft.Web/sites resource: deployment
  # storage is a blob container authenticated by the app's identity, and the
  # storage account keeps shared key off, so no account key reaches state.
  if ! grep -qE '^[[:space:]]*type[[:space:]]*=[[:space:]]*"SystemAssignedIdentity"' "${FUNC_MAIN}"; then
    func_posture+="Function App Flex deployment storage is not identity-based (functionAppConfig deployment storage authentication type = \"SystemAssignedIdentity\" absent)"$'\n'
  fi
  if ! grep -qE '^[[:space:]]*type[[:space:]]*=[[:space:]]*"blobContainer"' "${FUNC_MAIN}"; then
    func_posture+="Function App Flex deployment storage is not a blob container (functionAppConfig deployment storage type = \"blobContainer\" absent)"$'\n'
  fi
  if ! grep -qE 'allowSharedKeyAccess[[:space:]]*=[[:space:]]*false' "${FUNC_MAIN}"; then
    func_posture+="Functions storage account no longer disables shared key (azapi body allowSharedKeyAccess = false absent — a re-enabled key would mint an account key into state)"$'\n'
  fi
  # No secret VALUE in app settings, for any service: a sensitive attribute
  # reference, a *connection_string / *instrumentation_key var, a literal key
  # marker, a storage access key, or connection-string deployment auth.
  # One exception (docs/adr/0005): var.application_insights_connection_string,
  # only while the root main.tf sets local_authentication_enabled = false on the
  # App Insights resource, and only on a line carrying no other secret.
  APPSETTING_SECRET_RE='\.connection_string|\.instrumentation_key|\.primary_key|\.primary_access_key|\.primary_connection_string|\.secondary_[a-z_]*key|var\.[a-z_]*connection_string|var\.[a-z_]*instrumentation_key|InstrumentationKey=|AccountKey=|SharedAccessKey=|storage_account_access_key|storage_access_key[[:space:]]*=|StorageAccountConnectionString|COSMOSDB_CONNECTION_STRING|IOTHUB_CONNECTION_STRING|SIGNALR_CONNECTION_STRING|(azurerm_|module\.|data\.|local\.)[A-Za-z0-9_.]+\[[[:space:]]*(format|join|lookup|element|coalesce|try)\(|\[[[:space:]]*"[^"]*(connection|instrumentation|primary_key|secondary_key|access_key|shared_access|password)[^"]*"[[:space:]]*\]'

  # The exception is unlocked only by the flag inside the API's App Insights
  # resource block itself (azurerm_application_insights.main; the browser RUM
  # resource keeps local auth on and never feeds the Function App).
  ROOT_MAIN="${INFRA_DIR}/main.tf"
  ai_local_auth_disabled=0
  ALLOWED_AI_VAR='var\.application_insights_connection_string'
  if [[ -f "${ROOT_MAIN}" ]]; then
    ai_block="$(awk '/resource[[:space:]]+"azurerm_application_insights"[[:space:]]+"main"/{f=1} f{print} f&&/^}/{f=0}' "${ROOT_MAIN}" 2>/dev/null || true)"
    if grep -qE 'local_authentication_enabled[[:space:]]*=[[:space:]]*false' <<< "${ai_block}"; then
      ai_local_auth_disabled=1
    fi
  fi

  cs_settings="$(grep -nE "${APPSETTING_SECRET_RE}" "${FUNC_MAIN}" 2>/dev/null | grep -vE '^[0-9]+:[[:space:]]*#' || true)"
  # With local auth off, drop a line whose only secret is the allowed var.
  if [[ -n "${cs_settings}" && "${ai_local_auth_disabled}" -eq 1 ]]; then
    kept=""
    while IFS= read -r line; do
      [[ -z "${line}" ]] && continue
      stripped="${line//var.application_insights_connection_string/}"
      if grep -qE "${APPSETTING_SECRET_RE}" <<< "${stripped}"; then
        kept+="${line}"$'\n'   # a DIFFERENT secret is on this line — still a violation
      fi
    done <<< "${cs_settings}"
    cs_settings="${kept%$'\n'}"
  fi
  if [[ -n "${cs_settings}" ]]; then
    if [[ "${ai_local_auth_disabled}" -eq 0 ]] && grep -qE "${ALLOWED_AI_VAR}" <<< "${cs_settings}"; then
      func_posture+="full App Insights connection string in app_settings WITHOUT local_authentication_enabled=false on azurerm_application_insights (coupled-invariant violation — ikey could authenticate; MG-24 item 2):"$'\n'"${cs_settings}"$'\n'
    else
      func_posture+="connection-string / ingestion-key / access-key setting still present:"$'\n'"${cs_settings}"$'\n'
    fi
  fi
  # Default-deny Easy Auth: authsettingsV2 on THIS module's site, 401 for
  # unauthenticated callers.
  if ! grep -qE 'requireAuthentication[[:space:]]*=[[:space:]]*true' "${FUNC_MAIN}"; then
    func_posture+="Function App auth is not default-deny (requireAuthentication = true absent)"$'\n'
  fi
  if ! grep -qE 'unauthenticatedClientAction[[:space:]]*=[[:space:]]*"Return401"' "${FUNC_MAIN}"; then
    func_posture+="Function App auth does not reject unauthenticated callers (unauthenticatedClientAction = \"Return401\" absent)"$'\n'
  fi
  auth_block="$(awk '/resource[[:space:]]+"azapi_resource"[[:space:]]+"function_app_auth"/{f=1} f{print} f&&/^}/{f=0}' "${FUNC_MAIN}" 2>/dev/null || true)"
  if ! grep -qE 'name[[:space:]]*=[[:space:]]*"authsettingsV2"' <<< "${auth_block}" \
     || ! grep -qE 'parent_id[[:space:]]*=[[:space:]]*azapi_resource\.function_app\.id' <<< "${auth_block}"; then
    func_posture+="Function App Easy Auth is not the site's config/authsettingsV2 (azapi_resource.function_app_auth must set name = \"authsettingsV2\" and parent_id = azapi_resource.function_app.id)"$'\n'
  fi
else
  func_posture="modules/functions/main.tf not found"
fi
check "Function App: managed identity + default-deny auth + no secret settings" "${func_posture%$'\n'}"

# --- CHECK 9b. ONE writer for the Function App site and its settings (HAR-15) ------
# azapi_resource.function_app owns the site and PUTs its whole settings
# collection; azapi_resource.function_app_auth owns config/authsettingsV2
# (docs/adr/0004). That is safe only while nothing else writes the site, so this
# refuses:
#   a) any azurerm site-writing resource anywhere (function/web app, slots,
#      app_service; the `removed` block is not a declaration);
#   b) any other azapi writer of a Microsoft.Web/sites type;
#   c) a scalar AzureWebJobsStorage or DEPLOYMENT_STORAGE_CONNECTION_STRING in
#      modules/functions/main.tf (case-insensitive, comments stripped).
writer_hits=""
tf_files="$(find "${INFRA_DIR}" -type d \( -name '.terraform' -o -name 'node_modules' -o -name '.nx' -o -name '.git' \) -prune -o -type f -name '*.tf' -print 2>/dev/null | sort)"
if [[ -z "${tf_files}" ]]; then
  writer_hits+="no *.tf files found under ${INFRA_DIR} — this check must never pass by finding nothing"$'\n'
else
  while IFS= read -r tf_file; do
    [[ -n "${tf_file}" ]] || continue
    tf_code="$(sed -e 's|^[[:space:]]*#.*$||' -e 's|[[:space:]]#.*$||' -e 's|^[[:space:]]*//.*$||' "${tf_file}")"
    azurerm_site="$(grep -nE 'resource[[:space:]]+"azurerm_(function_app_flex_consumption|((linux|windows)_)?(function_app|web_app)(_slot)?|function_app(_slot)?|app_service(_slot)?)"' <<< "${tf_code}" || true)"
    [[ -n "${azurerm_site}" ]] && writer_hits+="${tf_file}: declares an azurerm resource that writes Microsoft.Web/sites — azapi_resource.function_app must be the site's only writer (HAR-15):"$'\n'"${azurerm_site}"$'\n'
    site_writers="$(grep -nE 'Microsoft\.Web/sites' <<< "${tf_code}" || true)"
    if [[ -n "${site_writers}" && "${tf_file}" != "${FUNC_MAIN}" ]]; then
      writer_hits+="${tf_file}: references a Microsoft.Web/sites type outside modules/functions/main.tf — a second writer of the site or its config children (HAR-15):"$'\n'"${site_writers}"$'\n'
    fi
    other_azapi="$(grep -nE 'resource[[:space:]]+"azapi_(update_resource|resource_action|data_plane_resource)"' <<< "${tf_code}" || true)"
    if [[ -n "${other_azapi}" ]] && grep -qE 'Microsoft\.Web/sites' <<< "${tf_code}"; then
      writer_hits+="${tf_file}: an azapi update/action resource sits beside a Microsoft.Web/sites type — the site must have exactly one writer (HAR-15):"$'\n'"${other_azapi}"$'\n'
    fi
  done <<< "${tf_files}"
fi
if [[ -f "${FUNC_MAIN}" ]]; then
  func_code="$(sed -e 's|^[[:space:]]*#.*$||' -e 's|[[:space:]]#.*$||' "${FUNC_MAIN}")"
  n_sites="$(grep -cE 'type[[:space:]]*=[[:space:]]*"Microsoft\.Web/sites@' <<< "${func_code}" || true)"
  n_configs="$(grep -cE 'type[[:space:]]*=[[:space:]]*"Microsoft\.Web/sites/' <<< "${func_code}" || true)"
  [[ "${n_sites}" == "1" ]] || writer_hits+="${FUNC_MAIN}: expected exactly ONE Microsoft.Web/sites@ azapi type (the site), found ${n_sites:-0}"$'\n'
  [[ "${n_configs}" == "1" ]] || writer_hits+="${FUNC_MAIN}: expected exactly ONE Microsoft.Web/sites/* azapi type (config/authsettingsV2), found ${n_configs:-0}"$'\n'
  scalar_hits="$(grep -niE '"azurewebjobsstorage"|deployment_storage_connection_string' <<< "${func_code}" || true)"
  [[ -n "${scalar_hits}" ]] && writer_hits+="${FUNC_MAIN}: declares the scalar AzureWebJobsStorage or DEPLOYMENT_STORAGE_CONNECTION_STRING setting (case-insensitive) — host and deployment storage authenticate by managed identity, and the scalar form shadows AzureWebJobsStorage__accountName (MG-58, HAR-15):"$'\n'"${scalar_hits}"$'\n'
  grep -qE '"AzureWebJobsStorage__accountName"[[:space:]]*=' <<< "${func_code}" \
    || writer_hits+="${FUNC_MAIN}: AzureWebJobsStorage__accountName is not declared — the host has no identity-based storage connection (MG-58)"$'\n'
else
  writer_hits+="modules/functions/main.tf not found"$'\n'
fi
check "Function App site has exactly one writer and no scalar host/deployment storage setting (HAR-15)" "${writer_hits%$'\n'}"

# --- CHECK 9c. The site's system identity declares identity_ids = [] (HAR-16) ------
# azapi copies the state identity (principal_id) into the plan only when the
# planned identity_ids equals state's; state holds [], an omitted attribute plans
# null, and principal_id then plans unknown, which replaces every role
# assignment granted to the app. So the identity block must say
# identity_ids = [] and SystemAssigned.
identity_hits=""
if [[ -f "${FUNC_MAIN}" ]]; then
  site_block="$(sed -e 's|^[[:space:]]*#.*$||' -e 's|[[:space:]]#.*$||' "${FUNC_MAIN}" \
    | awk '/^resource[[:space:]]+"azapi_resource"[[:space:]]+"function_app"[[:space:]]*\{/{f=1} f{print} f&&/^}/{f=0}')"
  if [[ -z "${site_block}" ]]; then
    identity_hits+="${FUNC_MAIN}: resource \"azapi_resource\" \"function_app\" not found"$'\n'
  else
    identity_block="$(awk '/^[[:space:]]*identity[[:space:]]*\{/{f=1} f{print} f&&/^[[:space:]]*}/{exit}' <<< "${site_block}")"
    if [[ -z "${identity_block}" ]]; then
      identity_hits+="${FUNC_MAIN}: azapi_resource.function_app has no identity block"$'\n'
    else
      grep -qE '^[[:space:]]*type[[:space:]]*=[[:space:]]*"SystemAssigned"[[:space:]]*$' <<< "${identity_block}" \
        || identity_hits+="${FUNC_MAIN}: azapi_resource.function_app identity is not type = \"SystemAssigned\""$'\n'
      grep -qE '^[[:space:]]*identity_ids[[:space:]]*=[[:space:]]*\[[[:space:]]*\][[:space:]]*$' <<< "${identity_block}" \
        || identity_hits+="${FUNC_MAIN}: azapi_resource.function_app identity lacks identity_ids = [] — without it azapi plans principal_id as unknown and REPLACES every role assignment granted to the app (HAR-16, run 44413716132)"$'\n'
    fi
  fi
else
  identity_hits+="modules/functions/main.tf not found"$'\n'
fi
check "Function App identity declares identity_ids = [] so principal_id stays known (HAR-16)" "${identity_hits%$'\n'}"

# --- CHECK 9d. Easy Auth config ignores ONLY the tags ARM echoes (HAR-17) ---------
# GET of config/authsettingsV2 returns the parent site's tags, and azapi plans
# an unset `tags` as null, so the drift plan never converges; the schema refuses
# `tags = var.tags`. So function_app_auth ignores tags, and nothing else.
auth_tags_hits=""
if [[ -f "${FUNC_MAIN}" ]]; then
  auth_code_block="$(sed -e 's|^[[:space:]]*#.*$||' -e 's|[[:space:]]#.*$||' "${FUNC_MAIN}" \
    | awk '/^resource[[:space:]]+"azapi_resource"[[:space:]]+"function_app_auth"[[:space:]]*\{/{f=1} f{print} f&&/^}/{f=0}')"
  if [[ -z "${auth_code_block}" ]]; then
    auth_tags_hits+="${FUNC_MAIN}: resource \"azapi_resource\" \"function_app_auth\" not found"$'\n'
  else
    n_tags_ignore="$(grep -cE '^[[:space:]]*ignore_changes[[:space:]]*=[[:space:]]*\[[[:space:]]*tags[[:space:]]*\][[:space:]]*$' <<< "${auth_code_block}" || true)"
    n_any_ignore="$(grep -cE '^[[:space:]]*ignore_changes[[:space:]]*=' <<< "${auth_code_block}" || true)"
    [[ "${n_tags_ignore}" == "1" ]] \
      || auth_tags_hits+="${FUNC_MAIN}: azapi_resource.function_app_auth lacks lifecycle { ignore_changes = [tags] } — ARM echoes the parent site's tags on config/authsettingsV2, azapi plans an unset tags as null, and the dev apply's final drift plan never converges (HAR-17, run 44418353799)"$'\n'
    [[ "${n_any_ignore}" == "${n_tags_ignore}" ]] \
      || auth_tags_hits+="${FUNC_MAIN}: azapi_resource.function_app_auth ignores more than tags — only the echoed tags may be ignored; body, identity and every other attribute stay managed (HAR-17):"$'\n'"$(grep -nE '^[[:space:]]*ignore_changes[[:space:]]*=' <<< "${auth_code_block}")"$'\n'
  fi
else
  auth_tags_hits+="modules/functions/main.tf not found"$'\n'
fi
check "Function App Easy Auth config ignores only the parent-echoed tags (HAR-17)" "${auth_tags_hits%$'\n'}"

# --- CHECK 10. Globally-unique Functions storage account name (MG-24 red-fix) ------
# Derived from the subscription, so a fresh apply cannot hit a taken global name.
if grep -qE 'functions_storage_account_name[[:space:]]*=.*sha1\(' "${INFRA_DIR}/main.tf" 2>/dev/null && \
   grep -qE 'functions_storage_account_name[[:space:]]*=.*subscription_id' "${INFRA_DIR}/main.tf" 2>/dev/null; then
  check "Functions storage name is subscription-derived-unique" ""
else
  check "Functions storage name is subscription-derived-unique" \
    "functions_storage_account_name must derive from sha1(subscription_id ...) in main.tf"
fi

# --- CHECK 11. IoT Hub Event Hubs routing endpoint is identity-based (MG-24 S1) ----
# The Event Hubs endpoint authenticates with the hub's managed identity: no
# connection_string and no azurerm_eventhub_authorization_rule in the module.
IOT_MAIN="${INFRA_DIR}/modules/iot-hub/main.tf"
iot_routing=""
if [[ -f "${IOT_MAIN}" ]]; then
  iot_live="$(grep -vE '^[[:space:]]*#' "${IOT_MAIN}")"
  if ! grep -qE 'authentication_type[[:space:]]*=[[:space:]]*"identityBased"' <<< "${iot_live}"; then
    iot_routing+="Event Hubs routing endpoint is not identity-based (authentication_type = \"identityBased\" absent)"$'\n'
  fi
  if grep -qE 'connection_string[[:space:]]*=' <<< "${iot_live}"; then
    iot_routing+="a connection_string is present in the IoT Hub module (SAS secret in state):"$'\n'"$(grep -nE 'connection_string[[:space:]]*=' <<< "${iot_live}")"$'\n'
  fi
  if grep -qE 'azurerm_eventhub_authorization_rule' <<< "${iot_live}"; then
    iot_routing+="an azurerm_eventhub_authorization_rule (SAS key source) still exists in the IoT Hub module"$'\n'
  fi
else
  iot_routing="modules/iot-hub/main.tf not found"
fi
check "IoT Hub routing endpoint: identity-based, no SAS connection string" "${iot_routing%$'\n'}"

# --- CHECK 12. Authoritative FAIL-CLOSED plan/state secret inspection is a REQUIRED --
# pre-apply gate in the README. Check 7 is best effort; the fail-closed
# tf-plan-secret-inspection.sh is the real gate, so the README must name it and
# mark it required, and must not present an always-green
# `... | grep ... || echo` form, which never blocks an apply.
README="${INFRA_DIR}/README.md"
runbook=""
if [[ -f "${README}" ]]; then
  readme_live="$(grep -vE '^[[:space:]]*#' "${README}" 2>/dev/null || true)"
  if ! grep -qE 'tf-plan-secret-inspection\.sh' <<< "${readme_live}"; then
    runbook+="README does not document the fail-closed scripts/tf-plan-secret-inspection.sh plan/state gate"$'\n'
  fi
  if ! grep -qiE 'REQUIRED.*pre-apply|pre-apply.*REQUIRED|required before the first apply|required pre-apply' <<< "${readme_live}"; then
    runbook+="README does not mark the plan/state secret inspection as a REQUIRED pre-apply gate"$'\n'
  fi
  # A `terraform show -json | grep ... || echo/true` line exits 0 whatever it
  # finds.
  green_shape="$(grep -nE '(terraform show -json|tf-plan-secret-inspection)[^|]*\|[^|]*grep' <<< "${readme_live}" 2>/dev/null | grep -E '\|\|[[:space:]]*(echo|true|:)' || true)"
  if [[ -n "${green_shape}" ]]; then
    runbook+="README documents an ALWAYS-GREEN inspection (grep ... || echo/true), which never blocks an apply — use the fail-closed tf-plan-secret-inspection.sh instead:"$'\n'"${green_shape}"$'\n'
  fi
else
  runbook="README.md not found"
fi
check "fail-closed plan/state secret inspection is a required pre-apply gate (README)" "${runbook%$'\n'}"

# --- CHECK 13. Terraform-managed role allowlist drift (MG-23 F9/F10) ---------------
# bootstrap/tf-managed-role-allowlist.tsv is the one source for the roles the
# apply identity's ABAC condition permits: bootstrap.sh builds the condition from
# it, and this diffs it against the graph. The graph side greps the .tf sources,
# count-disabled resources included, because a plan omits roles a later guard
# flip will need.
ALLOWLIST="${INFRA_DIR}/bootstrap/tf-managed-role-allowlist.tsv"
allowlist_drift=""
if [[ -f "${ALLOWLIST}" ]]; then
  graph_roles="$(grep -rhoE 'role_definition_name[[:space:]]*=[[:space:]]*"[^"]+"' \
      --include='*.tf' --exclude-dir='.terraform' --exclude-dir='node_modules' --exclude-dir='.nx' \
      "${INFRA_DIR}" 2>/dev/null \
    | sed -E 's/.*"([^"]+)"[[:space:]]*$/\1/' | sort -u)"
  allow_roles="$(awk -F'\t' '$0 !~ /^#/ && NF >= 2 && $1 != "" { print $1 }' "${ALLOWLIST}" | sort -u)"

  if [[ -z "${graph_roles}" ]]; then
    allowlist_drift+="no role_definition_name found anywhere in the Terraform graph — this check has stopped working (it must never pass by finding nothing)"$'\n'
  fi
  if [[ -z "${allow_roles}" ]]; then
    allowlist_drift+="the allowlist ${ALLOWLIST} parsed to ZERO roles (expected tab-separated '<role>\\t<guid|PENDING>' rows)"$'\n'
  fi

  missing_from_allowlist="$(comm -23 <(printf '%s\n' "${graph_roles}") <(printf '%s\n' "${allow_roles}") || true)"
  missing_from_graph="$(comm -13 <(printf '%s\n' "${graph_roles}") <(printf '%s\n' "${allow_roles}") || true)"
  if [[ -n "${missing_from_allowlist}" ]]; then
    allowlist_drift+="role(s) in the Terraform graph but NOT in ${ALLOWLIST} — the dev CI apply would be DENIED mid-run (AuthorizationFailed, partial state). Add them to the allowlist and RE-RUN apps/infrastructure/bootstrap/bootstrap.sh so the live ABAC condition is reconciled:"$'\n'"${missing_from_allowlist}"$'\n'
  fi
  if [[ -n "${missing_from_graph}" ]]; then
    allowlist_drift+="role(s) in ${ALLOWLIST} but NOT in the Terraform graph — the apply identity is permitted to grant a role nothing needs. Remove them and re-run bootstrap.sh:"$'\n'"${missing_from_graph}"$'\n'
  fi
else
  allowlist_drift="role allowlist not found: ${ALLOWLIST} (bootstrap.sh builds the apply identity's ABAC condition from it; without the file there is nothing to enforce)"
fi
check "Terraform-managed role allowlist matches the graph (names only — GUIDs are verified live by bootstrap.sh)" "${allowlist_drift%$'\n'}"

# --- CHECK 14. Role-assignment scope regression guard (MG-23 F14) ------------------
# The apply identity is Contributor on the workload RG only (docs/adr/0017), so
# an assignment outside it cannot be applied by CI, and widening the identity is
# not the fix.
ra_scope_lines="$(
  find "${INFRA_DIR}" -type d \( -name '.terraform' -o -name 'node_modules' -o -name '.nx' \) -prune -o \
    -type f -name '*.tf' -print 2>/dev/null |
  while IFS= read -r tf_file; do
    awk -v f="${tf_file}" '
      /^[[:space:]]*resource[[:space:]]+"azurerm_role_assignment"/ { inblk = 1 }
      inblk && /^[[:space:]]*scope[[:space:]]*=/ { printf "%s:%d:%s\n", f, NR, $0 }
      inblk && /^}/ { inblk = 0 }
    ' "${tf_file}"
  done
)"
ra_scope_hits=""
if [[ -z "${ra_scope_lines}" ]]; then
  ra_scope_hits+="no azurerm_role_assignment scope lines found — this check has stopped working (it must never pass by finding nothing)"$'\n'
fi
# a) A subscription scope: /subscriptions/... with no /resourceGroups/ segment,
#    or a bare data.azurerm_subscription reference.
sub_scoped="$(printf '%s\n' "${ra_scope_lines}" \
  | grep -E '/subscriptions/|data\.azurerm_subscription' | grep -vE '/resourceGroups/' || true)"
[[ -n "${sub_scoped}" ]] && ra_scope_hits+="SUBSCRIPTION-scoped role assignment (the CI apply identity has no subscription-level permission, by design — F18):"$'\n'"${sub_scoped}"$'\n'
# b) A literal resource-group scope other than the workload RG. An interpolated
#    name is the env-derived workload RG; the state RG is outside the boundary.
foreign_rg_literal="$(printf '%s\n' "${ra_scope_lines}" \
  | grep -E '/resourceGroups/' \
  | grep -vE '/resourceGroups/(\$\{|meatgeek-v2-(dev|prod)-rg)' || true)"
[[ -n "${foreign_rg_literal}" ]] && ra_scope_hits+="role assignment scoped to a resource group OTHER than the workload RG:"$'\n'"${foreign_rg_literal}"$'\n'
# c) A reference to a resource group other than azurerm_resource_group.main.
foreign_rg_ref="$(printf '%s\n' "${ra_scope_lines}" \
  | grep -E 'azurerm_resource_group\.[A-Za-z0-9_]+' \
  | grep -vE 'azurerm_resource_group\.main\b' || true)"
[[ -n "${foreign_rg_ref}" ]] && ra_scope_hits+="role assignment scoped to a resource group other than azurerm_resource_group.main:"$'\n'"${foreign_rg_ref}"$'\n'
check "no azurerm_role_assignment escapes the workload resource group (graph regression guard)" "${ra_scope_hits%$'\n'}"

# --- CHECK 15. Terraform tests are mock-provider / non-applying (MG-23) -------------
# The PR gate is credential-less, and `terraform test` is the one thing it runs
# that could reach Azure: a real provider block authenticates, `command = apply`
# provisions. assert-credentialless.sh proves the job has no credential; this
# proves the tests would not use one.
tftest_files="$(
  find "${INFRA_DIR}" -type d \( -name '.terraform' -o -name 'node_modules' -o -name '.nx' -o -name '.git' \) -prune -o \
    -type f -name '*.tftest.hcl' -print 2>/dev/null | sort
)"
tftest_hits=""
if [[ -z "${tftest_files}" ]]; then
  tftest_hits+="no *.tftest.hcl files found under ${INFRA_DIR} — the credentialless PR gate would certify an EMPTY test set (this check must never pass by finding nothing)"$'\n'
else
  while IFS= read -r tf_test; do
    [[ -n "${tf_test}" ]] || continue
    # Comments are stripped first: test files discuss `command = apply` in prose. A
    # `#` inside a string is over-stripped, which can only hide a violation in
    # prose, never invent one.
    code="$(sed -e 's|^[[:space:]]*#.*$||' -e 's|[[:space:]]#.*$||' \
                -e 's|^[[:space:]]*//.*$||' -e 's|[[:space:]]//.*$||' "${tf_test}")"

    # a) A real top-level provider block (mock_provider and `providers = {` do not
    #    match).
    real_provider="$(printf '%s\n' "${code}" | grep -nE '^[[:space:]]*provider[[:space:]]+"' || true)"
    [[ -n "${real_provider}" ]] && tftest_hits+="${tf_test}: declares a REAL provider block (tests must use mock_provider — a real provider authenticates to Azure):"$'\n'"${real_provider}"$'\n'

    # b) An APPLYING run block.
    applying="$(printf '%s\n' "${code}" | grep -nE 'command[[:space:]]*=[[:space:]]*apply' || true)"
    [[ -n "${applying}" ]] && tftest_hits+="${tf_test}: uses \`command = apply\` (tests must be non-applying — a PR must never provision):"$'\n'"${applying}"$'\n'

    # c) azurerm_/azapi_ resources referenced without the matching mock_provider.
    for prov in azurerm azapi; do
      if grep -qE "\b${prov}_[a-z0-9_]+" <<< "${code}" ; then
        if ! grep -qE "^[[:space:]]*mock_provider[[:space:]]+\"${prov}\"" <<< "${code}" ; then
          tftest_hits+="${tf_test}: references ${prov}_* resources but declares no \`mock_provider \"${prov}\"\` — the test would use a REAL ${prov} provider"$'\n'
        fi
      fi
    done
  done <<< "${tftest_files}"
fi
check "terraform tests are mock-provider and non-applying (credentialless PR gate)" "${tftest_hits%$'\n'}"

# --- CHECK 16. CI-invoked modules pin their providers (MG-39) ----------------------
# CI inits every module that has a *.tftest.hcl on a fresh runner. That init is
# reproducible only with both an explicit version constraint and a committed
# .terraform.lock.hcl (docs/adr/0013). The module list comes from the same
# *.tftest.hcl find ci.yml uses, so a module that gains tests is covered.
tftest_module_dir() {
  case "$1" in
    */tests) printf '%s\n' "${1%/tests}" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

tftest_modules="$(
  printf '%s\n' "${tftest_files}" | grep -v '^$' | while IFS= read -r f; do
    tftest_module_dir "$(dirname "${f}")"
  done | sort -u
)"

# Providers a module uses: the prefix of every resource/data type. The
# `terraform` builtin takes no version constraint.
module_providers_used() {
  grep -hoE '^[[:space:]]*(resource|data)[[:space:]]+"[a-z0-9]+_' "$1"/*.tf 2>/dev/null \
    | sed -E 's/.*"([a-z0-9]+)_$/\1/' | sort -u | grep -v '^terraform$' || true
}

# Providers with a `version =` in required_providers. A depth-free state machine
# is enough because the HCL is fmt-checked.
module_providers_constrained() {
  cat "$1"/*.tf 2>/dev/null | awk '
    function trim(s) { sub(/^[[:space:]]+/, "", s); sub(/[[:space:]]+$/, "", s); return s }
    { line = $0; sub(/#.*$/, "", line) }
    inrp == 0 { if (line ~ /required_providers[[:space:]]*\{/) inrp = 1; next }
    inentry == 0 {
      if (line ~ /^[[:space:]]*[A-Za-z0-9_-]+[[:space:]]*=[[:space:]]*\{/) {
        name = line; sub(/[[:space:]]*=.*$/, "", name); name = trim(name)
        inentry = 1; hasver = 0; next
      }
      if (line ~ /\}/) inrp = 0
      next
    }
    {
      if (line ~ /version[[:space:]]*=/) hasver = 1
      if (line ~ /^[[:space:]]*\}/) { if (hasver) print name; inentry = 0 }
    }
  ' | sort -u
}

# `git ls-files` tells a committed lock from one a local init left in an ignored
# path. Skipped outside a work tree (fixtures).
git_tracked=0
if command -v git >/dev/null 2>&1 && git -C "${INFRA_DIR}" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git_tracked=1
fi

pin_hits=""
if [[ -z "${tftest_modules}" ]]; then
  pin_hits+="no test-bearing module directories derived from *.tftest.hcl — this check has stopped working (it must never pass by finding nothing)"$'\n'
else
  while IFS= read -r mod; do
    [[ -n "${mod}" ]] || continue
    lock="${mod}/.terraform.lock.hcl"
    if [[ ! -f "${lock}" ]]; then
      pin_hits+="${mod}: CI-invoked (has *.tftest.hcl) but has NO committed .terraform.lock.hcl — ci.yml's \`terraform init -lockfile=readonly\` will fail, and without the lock a fresh runner resolves whatever the registry serves. Generate it from ${mod}: terraform init -backend=false && terraform providers lock -platform=linux_amd64 -platform=linux_arm64 -platform=darwin_arm64 -platform=darwin_amd64"$'\n'
    elif [[ "${git_tracked}" -eq 1 ]] && ! git -C "${INFRA_DIR}" ls-files --error-unmatch -- "${lock}" >/dev/null 2>&1; then
      pin_hits+="${lock}: present on disk but NOT tracked by git — it will not exist in the CI checkout, so the module still floats. \`git add\` it, and check .gitignore is not re-ignoring apps/infrastructure/modules/*/.terraform.lock.hcl"$'\n'
    fi

    constrained="$(module_providers_constrained "${mod}")"
    while IFS= read -r prov; do
      [[ -n "${prov}" ]] || continue
      if ! grep -qx "${prov}" <<< "${constrained}"; then
        pin_hits+="${mod}: uses ${prov}_* resources but declares no explicit \`${prov}\` version constraint in a required_providers block — a standalone init resolves it UNCONSTRAINED (this is how azurerm v5.0.1 landed). Add ${prov} with a version to the module's required_providers."$'\n'
      fi
    done <<< "$(module_providers_used "${mod}")"
  done <<< "${tftest_modules}"
fi
check "CI-invoked modules pin their providers (explicit constraint + committed lock)" "${pin_hits%$'\n'}"

# --- SHARED: parsing a replace_triggered_by list (checks 17 and 18) ----------------
# Checks 17 and 18 must tell an attribute trigger (`<addr>.id`) from a bare
# whole-resource trigger (`<addr>`), which a plain grep cannot (docs/adr/0014).
# One space-separated record per list element:
#   attr  <address> <attribute>
#   bare  <address> -
#   other <element> -   (indexed reference, function call: neither bare nor a
#                        pairing, so a list of only these still fails)
rtb_entries() {
  printf '%s\n' "$1" | awk '
    function trim(s) { sub(/^[[:space:]]+/, "", s); sub(/[[:space:]]+$/, "", s); return s }
    {
      s = $0
      if (index(s, "[") == 0) next
      sub(/^[^[]*\[/, "", s)
      sub(/\].*$/, "", s)
      n = split(s, parts, ",")
      for (i = 1; i <= n; i++) {
        e = trim(parts[i])
        if (e == "") continue
        if (e ~ /^[a-z][a-z0-9_]*\.[A-Za-z0-9_]+\.[A-Za-z0-9_]+$/) {
          a = e; sub(/^[a-z][a-z0-9_]*\.[A-Za-z0-9_]+\./, "", a)
          addr = e; sub(/\.[A-Za-z0-9_]+$/, "", addr)
          printf "attr %s %s\n", addr, a
        } else if (e ~ /^[a-z][a-z0-9_]*\.[A-Za-z0-9_]+$/) {
          printf "bare %s -\n", e
        } else {
          gsub(/[[:space:]]+/, "", e)
          printf "other %s -\n", e
        }
      }
    }
  '
}

# Views of rtb_entries:
#   id       -> addresses named as `<address>.id` (the pairing)
#   attraddr -> addresses named through any attribute
#   bare     -> addresses named as a whole resource
#   any      -> every element as written, for messages
rtb_select() {
  local raw="$1" mode="$2"
  rtb_entries "${raw}" | while read -r e_kind e_addr e_attr; do
    [[ -n "${e_kind}" ]] || continue
    case "${mode}" in
      id) [[ "${e_kind}" == "attr" && "${e_attr}" == "id" ]] && printf '%s\n' "${e_addr}" ;;
      attraddr) [[ "${e_kind}" == "attr" ]] && printf '%s\n' "${e_addr}" ;;
      bare) [[ "${e_kind}" == "bare" ]] && printf '%s\n' "${e_addr}" ;;
      any)
        if [[ "${e_kind}" == "attr" ]]; then
          printf '%s.%s\n' "${e_addr}" "${e_attr}"
        else
          printf '%s\n' "${e_addr}"
        fi
        ;;
    esac
  done | sort -u
}

# The same list flattened onto one line for a message. Empty stays empty.
rtb_flatten() {
  local flat
  flat="$(rtb_select "$1" any | grep -v '^$' | tr '\n' ' ' || true)"
  printf '%s\n' "${flat% }"
}

# --- CHECK 17. IoT Hub routes replace with their endpoints (MG-48) -----------------
# One record per azurerm_iothub_route: file, line, label, raw endpoint_names,
# raw replace_triggered_by. Comments are stripped first (the routes discuss both
# in prose). Empty fields are "-", because `read` with IFS=tab collapses empty
# fields and would shift the next one into place.
iothub_route_blocks() {
  awk -v f="$1" '
    function trim(s) { sub(/^[[:space:]]+/, "", s); sub(/[[:space:]]+$/, "", s); return s }
    function dash(s) { s = trim(s); return (s == "" ? "-" : s) }
    function emit() {
      if (label != "") printf "%s\t%d\t%s\t%s\t%s\n", f, startline, label, dash(eps), dash(rtb)
      label = ""; eps = ""; rtb = ""; inroute = 0; ineps = 0; inrtb = 0
    }
    { line = $0; sub(/#.*$/, "", line) }
    line ~ /^[[:space:]]*resource[[:space:]]+"azurerm_iothub_route"[[:space:]]+"/ {
      emit()
      inroute = 1; startline = NR
      label = line
      sub(/^.*"azurerm_iothub_route"[[:space:]]+"/, "", label)
      sub(/".*$/, "", label)
      next
    }
    inroute == 0 { next }
    ineps == 1 { eps = eps " " line; if (line ~ /\]/) ineps = 0; next }
    inrtb == 1 { rtb = rtb " " line; if (line ~ /\]/) inrtb = 0; next }
    line ~ /endpoint_names[[:space:]]*=/ { eps = eps " " line; if (line !~ /\]/) ineps = 1; next }
    line ~ /replace_triggered_by[[:space:]]*=/ { rtb = rtb " " line; if (line !~ /\]/) inrtb = 1; next }
    line ~ /^\}/ { emit(); next }
    END { emit() }
  ' "$1"
}

# Endpoint resource addresses in a list, so endpoint_names (which reads `.name`)
# compares directly with the trigger list.
iothub_endpoint_refs() {
  printf '%s\n' "$1" | grep -oE 'azurerm_iothub_endpoint_[a-z0-9_]+\.[A-Za-z0-9_]+' | sort -u || true
}

route_records=""
while IFS= read -r tf_file; do
  [[ -n "${tf_file}" ]] || continue
  grep -q 'azurerm_iothub_route' "${tf_file}" 2>/dev/null || continue
  route_records+="$(iothub_route_blocks "${tf_file}")"$'\n'
done <<< "$(
  find "${INFRA_DIR}" -type d \( -name '.terraform' -o -name 'node_modules' -o -name '.nx' -o -name '.git' \) -prune -o \
    -type f -name '*.tf' -print 2>/dev/null | sort
)"
route_records="$(printf '%s' "${route_records}" | grep -v '^$' || true)"

route_replace_hits=""
if [[ -z "${route_records}" ]]; then
  route_replace_hits+="no azurerm_iothub_route resources found under ${INFRA_DIR} — this check has stopped working (it must never pass by finding nothing)"$'\n'
else
  while IFS=$'\t' read -r r_file r_line r_label r_eps r_rtb; do
    [[ -n "${r_label}" ]] || continue
    ep_refs="$(iothub_endpoint_refs "${r_eps}")"
    # Only `<endpoint>.id` satisfies the pairing; a bare entry is reported on its own,
    # because it also fires on an in-place update of the endpoint.
    rtb_ids="$(rtb_select "${r_rtb}" id)"
    rtb_bare="$(rtb_select "${r_rtb}" bare)"
    rtb_flat="$(rtb_flatten "${r_rtb}")"
    if [[ -z "${ep_refs}" ]]; then
      route_replace_hits+="${r_file}:${r_line}: azurerm_iothub_route.${r_label} names no azurerm_iothub_endpoint_* resource in endpoint_names, so its replace_triggered_by pairing cannot be verified — reference the endpoint resource, because Azure rejects deleting an endpoint a live route still points at (IH400111, the 2026-08-06 dev-apply outage)"$'\n'
      continue
    fi
    while IFS= read -r ep; do
      [[ -n "${ep}" ]] || continue
      if ! grep -qxF "${ep}" <<< "${rtb_ids}"; then
        if grep -qxF "${ep}" <<< "${rtb_bare}"; then
          route_replace_hits+="${r_file}:${r_line}: azurerm_iothub_route.${r_label} names ${ep} in replace_triggered_by as a BARE whole-resource reference instead of ${ep}.id — the bare form also fires when that endpoint is planned for an in-place UPDATE, so an ordinary edit to the endpoint would destroy and recreate this route and open a device-message routing gap for no reason. Write ${ep}.id: the id is unknown at plan time when the endpoint is REPLACED (so the pairing still fires, IH400111 still averted) and byte-identical across an in-place edit (so it stays quiet)"$'\n'
        elif [[ -z "${rtb_flat}" ]]; then
          route_replace_hits+="${r_file}:${r_line}: azurerm_iothub_route.${r_label} routes to ${ep} but declares no lifecycle { replace_triggered_by = [${ep}.id] } — replacing that endpoint would leave this route pointing at it and Azure rejects the endpoint delete with IH400111, the failure that broke the dev apply on 2026-08-06"$'\n'
        else
          route_replace_hits+="${r_file}:${r_line}: azurerm_iothub_route.${r_label} routes to ${ep} but its replace_triggered_by names ${rtb_flat} instead of ${ep}.id — the route it actually guards is the wrong one, so replacing ${ep} still leaves this route pointing at it and Azure rejects the endpoint delete with IH400111, the failure that broke the dev apply on 2026-08-06"$'\n'
        fi
      fi
    done <<< "${ep_refs}"
  done <<< "${route_records}"
fi
check "IoT Hub routes are replaced with their endpoints (replace_triggered_by pairing)" "${route_replace_hits%$'\n'}"

# --- CHECK 18. Name-referenced parents are replaced with their children (MG-48) ----
# The general form of check 17: one record per resource block that reaches a
# parent through the parent's configured `.name`, or that has a
# replace_triggered_by list at all (the bare-resource rule applies to every
# list). Fields: file, line, address, name-referenced parents, non-ForceNew id
# parents, raw replace_triggered_by; empty fields are "-".
# Discovery keys on the value, wherever it sits (an `entity_path`, an
# interpolated `endpoint_uri`), not on the argument's name. Excluded:
# data/var/local/module/each/self/count/path/terraform references (not allowed in
# replace_triggered_by) and the resource group (an RG replacement is blocked by
# tf-plan-destroy-guard.sh). Only `.name` is discovered: a grep cannot tell
# configured attributes from computed ones, and computed references already
# carry replacement. Links outside this shape are named in check 19.
# Comments are stripped first, because modules discuss these references in
# prose; `//` is not stripped, or `"sb://..."` would be cut.
name_ref_child_blocks() {
  awk -v f="$1" -v nfargs="${NON_FORCENEW_ID_ARGS}" '
    function trim(s) { sub(/^[[:space:]]+/, "", s); sub(/[[:space:]]+$/, "", s); return s }
    function dash(s) { s = trim(s); return (s == "" ? "-" : s) }
    # Collect every configured-name reference carried by a value, wherever it sits
    # in that value. This is the whole point of the check: the ARGUMENT name is
    # irrelevant (`entity_path` carries one) and the reference need not be bare
    # (`endpoint_uri = "sb://${...name}.servicebus.windows.net"` carries one inside
    # a string). Written for POSIX awk — CI runners ship mawk, which has no
    # 3-argument match() — so the scan walks the line with 2-argument match() plus
    # RSTART/RLENGTH and substr() rather than capturing groups.
    function scan_names(s,   tok, before, after, first, addr) {
      while (match(s, /[a-z][a-z0-9_]*\.[A-Za-z0-9_]+\.name/) > 0) {
        tok = substr(s, RSTART, RLENGTH)
        before = (RSTART > 1) ? substr(s, RSTART - 1, 1) : ""
        after = substr(s, RSTART + RLENGTH, 1)
        s = substr(s, RSTART + RLENGTH)
        # A match that starts mid-identifier is a fragment of a LONGER reference,
        # not a reference: without this, `data.azurerm_client_config.current.name`
        # would yield the bogus managed address `azurerm_client_config.current`,
        # because the regex simply restarts after the `data.` prefix it cannot
        # match. Likewise a match that runs INTO more identifier characters is a
        # different attribute (`.namespace_name`), not `.name`.
        if (before ~ /[A-Za-z0-9_.]/) continue
        if (after ~ /[A-Za-z0-9_]/) continue
        first = tok; sub(/\..*$/, "", first)
        # Not a managed resource in this module, so it cannot appear in
        # replace_triggered_by and there is no in-module fix to demand.
        if (first == "var" || first == "local" || first == "module" || first == "data" ||
            first == "each" || first == "self" || first == "count" || first == "path" ||
            first == "terraform") continue
        addr = tok; sub(/\.name$/, "", addr)
        # The resource group is excluded by VALUE, not by argument spelling — see
        # the exclusion boundary in the header. An RG replacement orphans the whole
        # stack and tf-plan-destroy-guard.sh blocks it on sight.
        if (first == "azurerm_resource_group") continue
        if (index(" " parents " ", " " addr " ") == 0) parents = parents " " addr
      }
    }
    # A block is recorded when it reaches a parent by name (the pairing question)
    # OR when it carries a replace_triggered_by list at all (the attribute-form
    # question, which applies to EVERY such list in the tree — a bare
    # whole-resource trigger is an update-fires hazard whether or not the resource
    # carrying it also has a name-referenced parent).
    # An id-form parent reference on an argument the pinned provider does not
    # ForceNew (see NON_FORCENEW_ID_ARGS): `<arg> = <type>.<label>.id`, bare, on a
    # resource whose type is listed with that argument. Each hit is recorded as
    # `<arg>=<parent address>`, so a failure names the argument that matched.
    function scan_nf_ids(s,   arg, addr) {
      if (s !~ /^[[:space:]]*[a-z][a-z0-9_]*[[:space:]]*=[[:space:]]*[a-z][a-z0-9_]*\.[A-Za-z0-9_]+\.id[[:space:]]*$/) return
      arg = s; sub(/^[[:space:]]+/, "", arg); sub(/[[:space:]]*=.*$/, "", arg)
      if (index(" " nfargs " ", " " rtype ":" arg " ") == 0) return
      addr = s; sub(/^[^=]*=[[:space:]]*/, "", addr); sub(/\.id[[:space:]]*$/, "", addr)
      if (index(" " nfparents " ", " " arg "=" addr " ") == 0) nfparents = nfparents " " arg "=" addr
    }
    function emit() {
      if (label != "" && (trim(parents) != "" || trim(nfparents) != "" || trim(rtb) != ""))
        printf "%s\t%d\t%s\t%s\t%s\t%s\n", f, startline, label, dash(parents), dash(nfparents), dash(rtb)
      label = ""; parents = ""; nfparents = ""; rtb = ""; inres = 0; inrtb = 0
    }
    { line = $0; sub(/#.*$/, "", line) }
    line ~ /^[[:space:]]*resource[[:space:]]+"[a-z][a-z0-9_]*"[[:space:]]+"/ {
      emit()
      inres = 1; startline = NR
      label = line
      sub(/^[[:space:]]*resource[[:space:]]+"/, "", label)
      sub(/"[[:space:]]+"/, ".", label)
      sub(/".*$/, "", label)
      rtype = label; sub(/\..*$/, "", rtype)
      next
    }
    inres == 0 { next }
    # The child s own replace_triggered_by list is captured, never scanned for
    # parents: it is the answer to this check, not another question.
    inrtb == 1 { rtb = rtb " " line; if (line ~ /\]/) inrtb = 0; next }
    line ~ /replace_triggered_by[[:space:]]*=/ { rtb = rtb " " line; if (line !~ /\]/) inrtb = 1; next }
    line ~ /^\}/ { emit(); next }
    # Every remaining line inside the block is a value-bearing line, including the
    # continuation lines of a multi-line list, so all of them are scanned.
    { scan_names(line); scan_nf_ids(line) }
    END { emit() }
  ' "$1"
}

# `<resource type>:<argument>` pairs whose id-form argument the pinned azurerm
# 4.x does not mark ForceNew (azurerm_eventhub namespace_id is Optional + Computed
# before v5). A child setting one to `<parent>.id` keeps its trigger. Re-read this
# on the v5 upgrade (docs/adr/0013).
NON_FORCENEW_ID_ARGS="azurerm_eventhub:namespace_id"

name_ref_records=""
while IFS= read -r tf_file; do
  [[ -n "${tf_file}" ]] || continue
  name_ref_records+="$(name_ref_child_blocks "${tf_file}")"$'\n'
done <<< "$(
  find "${INFRA_DIR}" -type d \( -name '.terraform' -o -name 'node_modules' -o -name '.nx' -o -name '.git' \) -prune -o \
    -type f -name '*.tf' -print 2>/dev/null | sort
)"
name_ref_records="$(printf '%s' "${name_ref_records}" | grep -v '^$' || true)"

# Name-referenced (child, parent) pairs in the committed tree. A count below the
# floor means the scan narrowed. The floor is a ratchet: raise it as the stack
# grows; lowering it is a reviewed decision, made only when a pair left the tree,
# and the commit message says which pair and why.
NAME_REF_PAIR_FLOOR=27

# Non-ForceNew id pairs in the committed tree (azurerm_eventhub.temperature_data
# -> azurerm_eventhub_namespace.main). Same ratchet.
NONFORCENEW_ID_PAIR_FLOOR=1

name_replace_hits=""
name_ref_pairs=0
name_ref_children=0
name_ref_lists=0
nf_id_pairs=0
# The fail-closed test is on the pair count, not the record list: a block can
# be recorded for its trigger list alone.
while IFS=$'\t' read -r n_file n_line n_child n_parents n_nfparents n_rtb; do
  [[ -n "${n_child}" ]] || continue
  # Only `<parent>.id` counts. A bare entry is reported below as its own defect:
  # it fires on the parent's in-place update too.
  rtb_ids="$(rtb_select "${n_rtb}" id)"
  rtb_attr_addrs="$(rtb_select "${n_rtb}" attraddr)"
  rtb_bare="$(rtb_select "${n_rtb}" bare)"
  rtb_flat="$(rtb_flatten "${n_rtb}")"
  if [[ "${n_rtb}" != "-" ]]; then
    name_ref_lists=$((name_ref_lists + 1))
  fi
  while IFS= read -r n_bare; do
    [[ -n "${n_bare}" ]] || continue
    name_replace_hits+="${n_file}:${n_line}: ${n_child}'s replace_triggered_by names the whole resource ${n_bare} instead of ${n_bare}.id — a BARE whole-resource trigger also fires when that parent is planned for an in-place UPDATE, so an ordinary tag / sku / policy edit on ${n_bare} would DESTROY AND RECREATE ${n_child} (on a Cosmos database or container that is every stored document; on an IoT Hub route or consumer group it is a routing gap and a trigger rebind). That is strictly worse than the orphaning replace_triggered_by is here to prevent. Name the parent's identity instead: ${n_bare}.id is unknown at plan time when ${n_bare} is REPLACED, so the trigger still fires, and byte-identical across an in-place edit, so it stays quiet (MG-48 F4)"$'\n'
  done <<< "${rtb_bare}"
  if [[ "${n_nfparents}" != "-" ]]; then
    for n_nfref in ${n_nfparents}; do
      # Each token is `<argument>=<parent address>` (see scan_nf_ids).
      n_nfarg="${n_nfref%%=*}"
      n_nfparent="${n_nfref#*=}"
      nf_id_pairs=$((nf_id_pairs + 1))
      if ! grep -qxF "${n_nfparent}" <<< "${rtb_ids}" && ! grep -qxF "${n_nfparent}" <<< "${rtb_bare}"; then
        name_replace_hits+="${n_file}:${n_line}: ${n_child} sets ${n_nfarg} = ${n_nfparent}.id but declares no lifecycle { replace_triggered_by = [${n_nfparent}.id] } — an id reference goes unknown when ${n_nfparent} is replaced, but the pinned azurerm 4.x does not mark that argument ForceNew, so Terraform plans an in-place UPDATE of a ${n_child} Azure has already destroyed with its parent rather than a replacement. Keep the trigger until the deliberate v5 upgrade makes the argument ForceNew (#227; see NON_FORCENEW_ID_ARGS)"$'\n'
      fi
    done
  fi
  [[ "${n_parents}" != "-" ]] || continue
  name_ref_children=$((name_ref_children + 1))
  for n_parent in ${n_parents}; do
    name_ref_pairs=$((name_ref_pairs + 1))
    if ! grep -qxF "${n_parent}" <<< "${rtb_ids}"; then
      if grep -qxF "${n_parent}" <<< "${rtb_bare}"; then
        # The right parent in the bare form, already reported above.
        continue
      fi
      if grep -qxF "${n_parent}" <<< "${rtb_attr_addrs}"; then
        # The right parent through the wrong attribute; only `.id` is its identity.
        name_replace_hits+="${n_file}:${n_line}: ${n_child} reaches ${n_parent} by that parent's configured name and its replace_triggered_by names ${n_parent} through the wrong attribute — the list reads ${rtb_flat}, not ${n_parent}.id. A trigger fires on the referenced ATTRIBUTE's value changing, and only \`.id\` is the parent's identity: it is unknown at plan time when ${n_parent} is REPLACED. ${n_parent}.name in particular is the configured literal that is byte-identical across a replacement — triggering on it is the original MG-48 defect wearing a lifecycle block"$'\n'
        continue
      fi
      if [[ -z "${rtb_flat}" ]]; then
        name_replace_hits+="${n_file}:${n_line}: ${n_child} reaches ${n_parent} by that parent's configured name but declares no lifecycle { replace_triggered_by = [${n_parent}.id] } — the name is a static literal, identical before and after, so Terraform would never plan ${n_child} for replacement while Azure destroys it with ${n_parent} anyway, leaving state listing a resource that no longer exists (MG-48: this is how meatgeek-v2-dev-db and its five containers became ghosts and the IoT Hub Cosmos endpoint create failed with IH400142). The reference need not be an argument spelled *_name, and need not be bare — it counts wherever the VALUE reads ${n_parent}.name, including inside a \"\${...}\" interpolation or a list. Name the parent's \`.id\`, never the bare parent: the bare form fires on an in-place update too and would recreate ${n_child} on an ordinary edit"$'\n'
      else
        name_replace_hits+="${n_file}:${n_line}: ${n_child} reaches ${n_parent} by that parent's configured name but its replace_triggered_by names ${rtb_flat} instead of ${n_parent}.id — the parent it actually guards is the wrong one, so replacing ${n_parent} still leaves ${n_child} unplanned in state while Azure destroys it (MG-48; add ${n_parent}.id to the list rather than swapping it in — a child may have more than one name-referenced parent)"$'\n'
      fi
    fi
  done
done <<< "${name_ref_records}"
if [[ "${name_ref_pairs}" -eq 0 ]]; then
  name_replace_hits+="no '<managed resource>.<label>.name' reference found in any resource block under ${INFRA_DIR} — this check has stopped working (it must never pass by finding nothing)"$'\n'
elif [[ "${name_ref_pairs}" -lt "${NAME_REF_PAIR_FLOOR}" ]]; then
  name_replace_hits+="this scan discovered ${name_ref_pairs} name-referenced (child, parent) pair(s), below the recorded floor of ${NAME_REF_PAIR_FLOOR} — THE SCAN HAS NARROWED and must be re-examined before this number is touched. A zero test alone would have passed this: nineteen of twenty pairs can stop being discovered while one still is, and every child that dropped out is then unguarded with the check still green. Find out WHY the count fell first. If a discovery regex, the block-boundary assumption or the exclusion boundary was edited, that edit is the defect — fix it, do not lower the floor to match it. Only lower NAME_REF_PAIR_FLOOR (in this script, next to its definition) when the tree genuinely lost a pair — a resource deleted, or one moved off a configured-name reference onto a computed one — and say which pair and why in the commit message. Re-baselining this casually converts the guard back into the fail-open scan it was written to replace"$'\n'
fi
if [[ -n "${NON_FORCENEW_ID_ARGS// /}" && "${nf_id_pairs}" -eq 0 ]]; then
  # While NON_FORCENEW_ID_ARGS lists an argument, finding no child that sets it
  # means the scan stopped working.
  name_replace_hits+="no '<arg> = <type>.<label>.id' reference for any NON_FORCENEW_ID_ARGS entry (${NON_FORCENEW_ID_ARGS}) found in any resource block under ${INFRA_DIR} — the non-ForceNew id half of this check has stopped working (it must never pass by finding nothing). Its discovery matches only a bare single-line \`<arg> = <type>.<label>.id\`; if the reference was rewritten (interpolated, wrapped, moved), widen the scan. If the listed argument genuinely left the tree, remove its entry from NON_FORCENEW_ID_ARGS (#227)"$'\n'
elif [[ "${nf_id_pairs}" -lt "${NONFORCENEW_ID_PAIR_FLOOR}" ]]; then
  name_replace_hits+="this scan discovered ${nf_id_pairs} non-ForceNew id (child, parent) pair(s) from NON_FORCENEW_ID_ARGS, below the recorded floor of ${NONFORCENEW_ID_PAIR_FLOOR} — THE SCAN HAS NARROWED or a listed child moved. Find out WHY the count fell first: if scan_nf_ids or the block-boundary assumption was edited, that edit is the defect — fix it, do not lower the floor to match it. Only lower NONFORCENEW_ID_PAIR_FLOOR (next to its definition) when the tree genuinely lost a pair — a resource deleted, or its argument made ForceNew by a provider upgrade — and say which pair and why in the commit message (#227)"$'\n'
fi
# Print the counts, so a pass shows it inspected something.
echo "  check 18: discovered ${name_ref_pairs} name-referenced (child, parent) pair(s) (floor ${NAME_REF_PAIR_FLOOR}) across ${name_ref_children} child resource(s); inspected ${name_ref_lists} replace_triggered_by list(s) for the attribute form; ${nf_id_pairs} non-ForceNew id pair(s) (floor ${NONFORCENEW_ID_PAIR_FLOOR})"
check "children reached by a parent's configured name are replaced with it (replace_triggered_by pairing)" "${name_replace_hits%$'\n'}"

# --- CHECK 19. The cross-module Cosmos target contract, by address (MG-48) ---------
# Check 18 cannot see this link: the endpoint reaches the database through
# `var.cosmos_database_name`, across a module boundary. Both halves are checked
# by address (docs/adr/0014):
#   a) terraform_data.cosmos_target_ready carries the database and container ids
#      on triggers_replace (not `input`, which keeps the handle's id);
#   b) azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage triggers on that
#      handle's `.id`.
# Comments are stripped first. triggers_replace is a map, so its continuation
# closes on `}`. Empty fields are "-".
cosmos_contract_blocks() {
  awk -v f="$1" '
    function trim(s) { sub(/^[[:space:]]+/, "", s); sub(/[[:space:]]+$/, "", s); return s }
    function dash(s) { s = trim(s); return (s == "" ? "-" : s) }
    function emit() {
      if (label == "terraform_data.cosmos_target_ready" ||
          label == "azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage")
        printf "%s\t%d\t%s\t%s\t%s\n", f, startline, label, dash(trg), dash(rtb)
      label = ""; trg = ""; rtb = ""; inres = 0; intrg = 0; inrtb = 0
    }
    { line = $0; sub(/#.*$/, "", line) }
    line ~ /^[[:space:]]*resource[[:space:]]+"[a-z][a-z0-9_]*"[[:space:]]+"/ {
      emit()
      inres = 1; startline = NR
      label = line
      sub(/^[[:space:]]*resource[[:space:]]+"/, "", label)
      sub(/"[[:space:]]+"/, ".", label)
      sub(/".*$/, "", label)
      next
    }
    inres == 0 { next }
    intrg == 1 { trg = trg " " line; if (line ~ /\}/) intrg = 0; next }
    inrtb == 1 { rtb = rtb " " line; if (line ~ /\]/) inrtb = 0; next }
    line ~ /triggers_replace[[:space:]]*=/ { trg = trg " " line; if (line !~ /\}/) intrg = 1; next }
    line ~ /replace_triggered_by[[:space:]]*=/ { rtb = rtb " " line; if (line !~ /\]/) inrtb = 1; next }
    line ~ /^\}/ { emit(); next }
    END { emit() }
  ' "$1"
}

cosmos_contract_records=""
while IFS= read -r tf_file; do
  [[ -n "${tf_file}" ]] || continue
  cosmos_contract_records+="$(cosmos_contract_blocks "${tf_file}")"$'\n'
done <<< "$(
  find "${INFRA_DIR}" -type d \( -name '.terraform' -o -name 'node_modules' -o -name '.nx' -o -name '.git' \) -prune -o \
    -type f -name '*.tf' -print 2>/dev/null | sort
)"
cosmos_contract_records="$(printf '%s' "${cosmos_contract_records}" | grep -v '^$' || true)"

cosmos_contract_hits=""
cosmos_handle_seen=0
cosmos_endpoint_seen=0
while IFS=$'\t' read -r x_file x_line x_addr x_trg x_rtb; do
  [[ -n "${x_addr}" ]] || continue
  if [[ "${x_addr}" == "terraform_data.cosmos_target_ready" ]]; then
    cosmos_handle_seen=1
    # a) The ids must sit on triggers_replace, or the handle is updated in place and
    #    the endpoint's trigger never fires.
    if [[ "${x_trg}" == "-" ]]; then
      cosmos_contract_hits+="${x_file}:${x_line}: terraform_data.cosmos_target_ready declares no triggers_replace — the Cosmos target ids must sit on triggers_replace = { database_id = var.cosmos_database_id, container_id = var.cosmos_container_id }, not on \`input\` and not nowhere. MEASURED (Terraform 1.9.8): terraform_data keeps its \`id\` byte-identical across an in-place update and regenerates it only on REPLACEMENT, so a payload anywhere but triggers_replace leaves this handle UPDATED, its \`.id\` unchanged, and azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage's replace_triggered_by silently never fires. The endpoint would keep pointing at a database Azure had already destroyed and recreated — Azure IH400142 \"Database does not exist\", the failure this ticket exists to close (MG-48 F5)"$'\n'
    else
      if ! grep -q 'var\.cosmos_database_id' <<< "${x_trg}"; then
        cosmos_contract_hits+="${x_file}:${x_line}: terraform_data.cosmos_target_ready's triggers_replace does not carry var.cosmos_database_id — the endpoint's dependency on the SQL DATABASE existing is what this handle stands for, and only the database's computed id expresses it. var.cosmos_database_name is a configured literal, identical before and after Azure destroys and recreates the database, so it cannot carry replacement across the module boundary at all (MG-48 F5)"$'\n'
      fi
      if ! grep -q 'var\.cosmos_container_id' <<< "${x_trg}"; then
        cosmos_contract_hits+="${x_file}:${x_line}: terraform_data.cosmos_target_ready's triggers_replace does not carry var.cosmos_container_id — the endpoint writes into the CONTAINER, so the container's destruction must reach it for the same reason as the database's. var.cosmos_container_name is a configured literal and cannot express whether the container still exists (MG-48 F5)"$'\n'
      fi
    fi
  fi
  if [[ "${x_addr}" == "azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage" ]]; then
    cosmos_endpoint_seen=1
    # b) Only the `.id` form counts; a bare handle also fires on its in-place update.
    x_ids="$(rtb_select "${x_rtb}" id)"
    x_flat="$(rtb_flatten "${x_rtb}")"
    if ! grep -qxF 'terraform_data.cosmos_target_ready' <<< "${x_ids}"; then
      if [[ -z "${x_flat}" ]]; then
        cosmos_contract_hits+="${x_file}:${x_line}: azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage declares no lifecycle { replace_triggered_by = [terraform_data.cosmos_target_ready.id] } — this block is the LAST HOP of the MG-48 propagation chain and deleting it breaks the whole ticket silently: checks 1-18 and both iot-hub test suites stay green because the endpoint reaches the database through var.cosmos_database_name, a variable, which check 18 cannot and must not discover. depends_on is NOT a substitute — it carries ordering only and never plans this endpoint for replacement, so the endpoint would keep pointing, unchanged, at a database Azure had already destroyed and recreated (Azure IH400142 \"Database does not exist\") (MG-48 F5)"$'\n'
      else
        cosmos_contract_hits+="${x_file}:${x_line}: azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage's replace_triggered_by reads ${x_flat} instead of naming terraform_data.cosmos_target_ready.id — the last hop of the MG-48 chain is not wired. Only the handle's \`.id\` attribute is its identity: terraform_data regenerates that id on REPLACEMENT and keeps it byte-identical across an in-place edit, so it fires exactly when the Cosmos target's identity changed and stays quiet otherwise. The bare handle address would also fire on the handle being updated in place, and any other attribute does not track existence (MG-48 F5)"$'\n'
      fi
    fi
  fi
done <<< "${cosmos_contract_records}"

# A renamed or deleted subject fails here by name.
if [[ "${cosmos_handle_seen}" -eq 0 ]]; then
  cosmos_contract_hits+="no resource \"terraform_data\" \"cosmos_target_ready\" found under ${INFRA_DIR} — this check has stopped working (it must never pass by finding nothing). If the handle was renamed or moved, update this check to the new address; if it was deleted, the cross-module Cosmos replacement propagation has been removed with it (MG-48 F5)"$'\n'
fi
if [[ "${cosmos_endpoint_seen}" -eq 0 ]]; then
  cosmos_contract_hits+="no resource \"azurerm_iothub_endpoint_cosmosdb_account\" \"cosmos_storage\" found under ${INFRA_DIR} — this check has stopped working (it must never pass by finding nothing). If the endpoint was renamed or moved, update this check to the new address (MG-48 F5)"$'\n'
fi
echo "  check 19: located ${cosmos_handle_seen}/1 target handle and ${cosmos_endpoint_seen}/1 Cosmos endpoint under the explicit cross-module contract"
check "the cross-module Cosmos target contract is wired end to end (triggers_replace + replace_triggered_by)" "${cosmos_contract_hits%$'\n'}"

# --- CHECK 20. Cosmos routing partition identity contract (MG-73) -----------------
# IoT Hub routes an envelope, which has no top-level deviceId unless the
# endpoint writes one. It must write the identity IoT Hub authenticated,
# `{deviceid}`, never Body.deviceId, and match the target container's
# partition key (docs/adr/0007). The target container is resolved from the
# wiring, not hardcoded:
#   root main.tf module "iot_hub" cosmos_container_id
#     -> module.<local>.<output>.<key>
#     -> that module's output "<output>", key "<key>"
#     -> azurerm_cosmosdb_sql_container.<name>.id
#     -> its literal partition_key_paths
# Every hop that cannot be resolved fails.

# The RHS of `key` inside top-level `module "name"` in `file`; nothing if absent.
tf_module_input_value() {
  awk -v want_mod="$2" -v want_key="$3" '
    function trim(s) { sub(/^[[:space:]]+/, "", s); sub(/[[:space:]]+$/, "", s); return s }
    { line = $0; sub(/#.*/, "", line) }
    line ~ ("^[[:space:]]*module[[:space:]]+\"" want_mod "\"[[:space:]]*{") { inmod = 1; next }
    inmod && line ~ /^}/ { inmod = 0 }
    inmod && line ~ ("^[[:space:]]*" want_key "[[:space:]]*=") {
      v = line; sub(/^[^=]*=[[:space:]]*/, "", v); print trim(v); exit
    }
  ' "$1"
}

# The RHS of `key` inside `output "name"` across files (key="value" for a
# scalar output, the map key for a map); nothing if absent.
tf_output_field_value() {
  want_out="$1"; want_key="$2"; shift 2
  awk -v want_out="${want_out}" -v want_key="${want_key}" '
    function trim(s) { sub(/^[[:space:]]+/, "", s); sub(/[[:space:]]+$/, "", s); return s }
    FNR == 1 { inout = 0 }
    { line = $0; sub(/#.*/, "", line) }
    line ~ ("^[[:space:]]*output[[:space:]]+\"" want_out "\"[[:space:]]*{") { inout = 1; next }
    inout && line ~ /^}/ { inout = 0 }
    inout && line ~ ("^[[:space:]]*" want_key "[[:space:]]*=") {
      v = line; sub(/^[^=]*=[[:space:]]*/, "", v); print trim(v); exit
    }
  ' "$@"
}

partition_hits=""
ROOT_MAIN_20="${INFRA_DIR}/main.tf"

# ---- Resolve the endpoint's target container and, for the message, its
# database. -----------------------------------------------------------------
resolved_container_label=""
resolved_db_label=""

# hop 1: module "iot_hub" cosmos_container_id  ->  module.<local>.<output>.<key>
iot_container_wire="$(tf_module_input_value "${ROOT_MAIN_20}" iot_hub cosmos_container_id)"
iot_db_wire="$(tf_module_input_value "${ROOT_MAIN_20}" iot_hub cosmos_database_name)"

wire_map_re='^module\.([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)$'
wire_scalar_re='^module\.([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)$'
res_ref_re='^([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\.(id|name)$'

cw_mod=""; cw_out=""; cw_key=""; cw_mod_dir=""
if [[ "${iot_container_wire}" =~ $wire_map_re ]]; then
  cw_mod="${BASH_REMATCH[1]}"; cw_out="${BASH_REMATCH[2]}"; cw_key="${BASH_REMATCH[3]}"
else
  partition_hits+="${ROOT_MAIN_20}: cannot resolve module.iot_hub cosmos_container_id (\"${iot_container_wire:-<missing>}\") to a module output reference of the form module.<name>.<output>.<key>; check 20 must resolve the routing endpoint's target container from the wiring and must never skip to a vacuous pass (MG-62/MG-73)"$'\n'
fi

# hop 2: resolve that module's source directory
if [[ -n "${cw_mod}" ]]; then
  cw_mod_source="$(tf_module_input_value "${ROOT_MAIN_20}" "${cw_mod}" source)"
  cw_mod_source="${cw_mod_source%\"}"; cw_mod_source="${cw_mod_source#\"}"
  if [[ -n "${cw_mod_source}" ]]; then
    cw_mod_dir="${INFRA_DIR}/${cw_mod_source#./}"
  fi
  if [[ -z "${cw_mod_source}" || ! -d "${cw_mod_dir}" ]]; then
    partition_hits+="${ROOT_MAIN_20}: module \"${cw_mod}\" (referenced by cosmos_container_id) has no resolvable source directory under ${INFRA_DIR}; cannot follow the wiring to the target container (MG-62/MG-73)"$'\n'
    cw_mod_dir=""
  fi
fi

# The resolved module's .tf files, read once.
mod_tf_files=()
if [[ -n "${cw_mod_dir}" ]]; then
  while IFS= read -r mf; do
    [[ -n "${mf}" ]] && mod_tf_files+=("${mf}")
  done < <(find "${cw_mod_dir}" -maxdepth 1 -type f -name '*.tf' 2>/dev/null | sort)
fi

# hop 3: output "<cw_out>" map key "<cw_key>"  ->  <type>.<name>.id
if [[ -n "${cw_mod_dir}" && "${#mod_tf_files[@]}" -gt 0 ]]; then
  container_ref="$(tf_output_field_value "${cw_out}" "${cw_key}" "${mod_tf_files[@]}")"
  if [[ "${container_ref}" =~ $res_ref_re ]]; then
    resolved_container_label="${BASH_REMATCH[1]}.${BASH_REMATCH[2]}"
  else
    partition_hits+="${cw_mod_dir}: module \"${cw_mod}\" output \"${cw_out}\" does not expose key \"${cw_key}\" as a <type>.<name>.id container reference (got \"${container_ref:-<missing>}\"); check 20 cannot resolve the endpoint's target container (MG-62/MG-73)"$'\n'
  fi

  # Best effort: the database, for the message only.
  if [[ "${iot_db_wire}" =~ $wire_scalar_re ]]; then
    dw_out="${BASH_REMATCH[2]}"
    db_ref="$(tf_output_field_value "${dw_out}" value "${mod_tf_files[@]}")"
    if [[ "${db_ref}" =~ $res_ref_re ]]; then
      resolved_db_label="${BASH_REMATCH[1]}.${BASH_REMATCH[2]}"
    fi
  fi
fi

# ---- Scan every Cosmos routing endpoint and EVERY sql container block, so the
# loop below can look up whichever container the wiring resolved to. --------------
partition_contract_blocks() {
  awk -v f="$1" '
    function trim(s) { sub(/^[[:space:]]+/, "", s); sub(/[[:space:]]+$/, "", s); return s }
    function dash(s) { s = trim(s); return (s == "" ? "-" : s) }
    function value(s) { sub(/^[^=]*=/, "", s); return trim(s) }
    function emit() {
      if (label == "azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage" ||
          label ~ /^azurerm_cosmosdb_sql_container\./)
        printf "%s\t%d\t%s\t%s\t%s\t%s\n", f, startline, label, dash(key_name), dash(key_template), dash(key_paths)
      label = ""; key_name = ""; key_template = ""; key_paths = ""; inres = 0
    }
    { line = $0; sub(/#.*/, "", line) }
    line ~ /^[[:space:]]*resource[[:space:]]+"[a-z][a-z0-9_]*"[[:space:]]+"/ {
      emit()
      inres = 1; startline = NR
      label = line
      sub(/^[[:space:]]*resource[[:space:]]+"/, "", label)
      sub(/"[[:space:]]+"/, ".", label)
      sub(/".*$/, "", label)
      next
    }
    inres == 0 { next }
    line ~ /^[[:space:]]*partition_key_name[[:space:]]*=/ { key_name = value(line); next }
    line ~ /^[[:space:]]*partition_key_template[[:space:]]*=/ { key_template = value(line); next }
    line ~ /^[[:space:]]*partition_key_paths[[:space:]]*=/ { key_paths = value(line); next }
    line ~ /^}/ { emit(); next }
    END { emit() }
  ' "$1"
}

partition_contract_records=""
while IFS= read -r tf_file; do
  [[ -n "${tf_file}" ]] || continue
  partition_contract_records+="$(partition_contract_blocks "${tf_file}")"$'\n'
done <<< "$(find "${INFRA_DIR}" -type d \( -name '.terraform' -o -name 'node_modules' -o -name '.nx' -o -name '.git' \) -prune -o -type f -name '*.tf' -print 2>/dev/null | sort)"
partition_contract_records="$(printf '%s' "${partition_contract_records}" | grep -v '^$' || true)"

partition_endpoint_seen=0
partition_container_seen=0
container_partition_property=""
endpoint_partition_name=""
endpoint_partition_template=""
while IFS=$'\t' read -r p_file p_line p_addr p_name p_template p_paths; do
  [[ -n "${p_addr}" ]] || continue
  # A `type.name` label is not unique across INFRA_DIR, so only the block in the
  # resolved module's own directory counts. The loop runs only once that directory
  # resolved, so the array is never empty under `set -u`.
  p_in_resolved_module=0
  if [[ -n "${resolved_container_label}" && "${p_addr}" == "${resolved_container_label}" ]]; then
    for mf in "${mod_tf_files[@]}"; do
      if [[ "${p_file}" == "${mf}" ]]; then p_in_resolved_module=1; break; fi
    done
  fi
  if [[ "${p_in_resolved_module}" -eq 1 ]]; then
    partition_container_seen=1
    case "${p_paths}" in
      '["/'*'"]')
        container_partition_property="${p_paths#*/}"
        container_partition_property="${container_partition_property%\"]}"
        ;;
      *)
        partition_hits+="${p_file}:${p_line}: resolved routing-target container ${resolved_container_label} must declare one literal partition_key_paths value in the form [\"/deviceId\"] so the Cosmos routing endpoint can be checked against the container's create-only partition property (MG-73)"$'\n'
        ;;
    esac
    if [[ -n "${container_partition_property}" && "${container_partition_property}" != "deviceId" ]]; then
      partition_hits+="${p_file}:${p_line}: resolved routing-target container ${resolved_container_label} partitions on /${container_partition_property} instead of the required /deviceId; changing a Cosmos container partition path is create-only, so this endpoint/container contract must not drift (MG-73)"$'\n'
    fi
  fi
  if [[ "${p_addr}" == "azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage" ]]; then
    partition_endpoint_seen=1
    endpoint_partition_name="${p_name}"
    endpoint_partition_template="${p_template}"
    if [[ "${p_name}" == "-" ]]; then
      partition_hits+="${p_file}:${p_line}: azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage is missing partition_key_name — routed envelopes otherwise have no top-level /deviceId partition value (MG-73)"$'\n'
    fi
    if [[ "${p_template}" == "-" ]]; then
      partition_hits+="${p_file}:${p_line}: azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage is missing partition_key_template — the endpoint must stamp the authenticated device identity onto the routed envelope (MG-73)"$'\n'
    fi
    if grep -Eiq '(^|[^[:alnum:]_])(body|payload)([./]|$)' <<< "${p_template}"; then
      partition_hits+="${p_file}:${p_line}: azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage partition_key_template must not reference Body or a payload-derived value; Body.deviceId is device-controlled, not the authenticated connection identity (MG-73)"$'\n'
    fi
    if [[ "${p_template}" != '"{deviceid}"' ]]; then
      partition_hits+="${p_file}:${p_line}: azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage partition_key_template must be exactly \"{deviceid}\" with no literal prefix, suffix, or other token; this is the authenticated device-id trust boundary (MG-73)"$'\n'
    fi
  fi
done <<< "${partition_contract_records}"

# The endpoint must exist, and a resolved container must be found in the
# resolved module's directory. A resolution failure above already reported, so
# it is not reported twice.
if [[ "${partition_endpoint_seen}" -eq 0 ]]; then
  partition_hits+="no resource \"azurerm_iothub_endpoint_cosmosdb_account\" \"cosmos_storage\" found under ${INFRA_DIR} — the routing partition contract must never pass by finding no endpoint (MG-73)"$'\n'
fi
if [[ -n "${resolved_container_label}" && "${partition_container_seen}" -eq 0 ]]; then
  partition_hits+="the routing endpoint wiring resolves to container ${resolved_container_label}, but no such resource block was found in the resolved module's source directory ${cw_mod_dir} — the partition-key agreement check must never pass by failing to locate its resolved target, nor be satisfied by a same-labeled container in an unrelated module (MG-62/MG-73)"$'\n'
fi
if [[ -n "${container_partition_property}" && "${endpoint_partition_name}" != "-" && "${endpoint_partition_name}" != "\"${container_partition_property}\"" ]]; then
  partition_hits+="azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage partition_key_name ${endpoint_partition_name} does not match ${resolved_container_label}'s /${container_partition_property} partition property; the endpoint and create-only container partition key must agree (MG-73)"$'\n'
fi
echo "  check 20: endpoint resolved via root wiring to container ${resolved_container_label:-<unresolved>} (database ${resolved_db_label:-<unresolved>}); saw ${partition_endpoint_seen}/1 endpoint and ${partition_container_seen}/1 resolved target container; endpoint partition key=${endpoint_partition_name:-<missing>}, template=${endpoint_partition_template:-<missing>}, resolved container key=/${container_partition_property:-<missing>}"
check "IoT Hub Cosmos routing materializes exactly the authenticated device id into the container partition key" "${partition_hits%$'\n'}"

# --- CHECK 21. The DPS links to the IoT Hub by identity, never by key (HAR-131) ----
# See 21 in the header. Comments are stripped first, as in check 15.
DPS_DIR="${INFRA_DIR}/modules/dps"
dps_hits=""
dps_code=""
if [[ -d "${DPS_DIR}" ]]; then
  for dps_tf in "${DPS_DIR}"/*.tf; do
    [[ -f "${dps_tf}" ]] || continue
    dps_code+="$(sed -e 's|^[[:space:]]*#.*$||' -e 's|[[:space:]]#.*$||' \
                     -e 's|^[[:space:]]*//.*$||' -e 's|[[:space:]]//.*$||' "${dps_tf}" \
                 | awk -v f="${dps_tf}" '{ printf "%s:%d:%s\n", f, NR, $0 }')"$'\n'
  done
fi
if [[ -z "${dps_code//$'\n'/}" ]]; then
  dps_hits+="no Terraform sources found in ${DPS_DIR} — this check must never pass by finding nothing"$'\n'
else
  if ! grep -qE 'type[[:space:]]*=[[:space:]]*"Microsoft\.Devices/provisioningServices@' <<< "${dps_code}" \
     && ! grep -qE 'dps_type[[:space:]]*=[[:space:]]*"Microsoft\.Devices/provisioningServices@' <<< "${dps_code}"; then
    dps_hits+="no Microsoft.Devices/provisioningServices azapi resource found in ${DPS_DIR} — this check must never pass by finding no DPS"$'\n'
  fi
  if ! grep -qE 'authenticationType[[:space:]]*=[[:space:]]*"SystemAssigned"' <<< "${dps_code}"; then
    dps_hits+="the DPS linked hub is not identity-based (authenticationType = \"SystemAssigned\" absent in ${DPS_DIR})"$'\n'
  fi
  dps_keyed="$(grep -iE 'connection_?string|shared_?access_?key|shared_?access_?polic|(primary|secondary)_?key|"KeyBased"|sensitive_body|listkeys|azurerm_iothub_dps|azurerm_iothub_shared_access_policy' <<< "${dps_code}" || true)"
  [[ -n "${dps_keyed}" ]] && dps_hits+="a key-bearing token in the DPS module — the DPS must link to the hub by its managed identity, never by a hub key or connection string:"$'\n'"${dps_keyed}"$'\n'
fi
dps_azurerm_anywhere="$(grep -rnE '^[[:space:]]*resource[[:space:]]+"azurerm_iothub_dps' \
    --include='*.tf' --exclude-dir='.terraform' --exclude-dir='node_modules' --exclude-dir='.nx' \
    "${INFRA_DIR}" 2>/dev/null || true)"
[[ -n "${dps_azurerm_anywhere}" ]] && dps_hits+="an azurerm_iothub_dps* resource — its linked_hub REQUIRES connection_string, a hub key in state; use modules/dps (identity-based azapi):"$'\n'"${dps_azurerm_anywhere}"$'\n'
check "DPS links to the IoT Hub by managed identity, never by key or connection string" "${dps_hits%$'\n'}"

# --- CHECK 22. Every Prometheus alert rule waits at least 1 minute (#753) ----
# See 22 in the header. Azure answers 400 "Rules[0].For ... must be greater than
# or equal to '1'" at apply, which terraform validate and the mocked module
# tests never see: #742's for = "PT0M" stalled every dev apply for 12 hours.
# Prints one line per rule: "<file>:<line>:<seconds>:<for value>", or
# "<file>:<line>:-1:<for value>" for a value it cannot parse.
prometheus_rule_waits() {
  find "${INFRA_DIR}" -type d \( -name '.terraform' -o -name 'node_modules' -o -name '.nx' \) -prune -o \
    -type f -name '*.tf' -print 2>/dev/null | sort | while IFS= read -r tf; do
    awk -v f="${tf}" '
      /^resource[[:space:]]+"azurerm_monitor_alert_prometheus_rule_group"/ { inside = 1; next }
      /^(resource|data|module|locals|output|variable)[[:space:]]/ { inside = 0 }
      inside && /^[[:space:]]*for[[:space:]]*=[[:space:]]*"/ {
        v = $0; sub(/^[^"]*"/, "", v); sub(/".*$/, "", v)
        s = -1
        if (v ~ /^P([0-9]+D)?(T([0-9]+H)?([0-9]+M)?([0-9]+S)?)?$/ && v != "P" && v != "PT") {
          s = 0; rest = substr(v, 2); unit_mult["D"] = 86400; unit_mult["H"] = 3600; unit_mult["S"] = 1
          intime = 0
          while (length(rest) > 0) {
            c = substr(rest, 1, 1)
            if (c == "T") { intime = 1; rest = substr(rest, 2); continue }
            if (!match(rest, /^[0-9]+/)) { s = -1; break }
            n = substr(rest, 1, RLENGTH) + 0; u = substr(rest, RLENGTH + 1, 1); rest = substr(rest, RLENGTH + 2)
            if (u == "M") { s += n * (intime ? 60 : 2592000) } else { s += n * unit_mult[u] }
          }
        }
        printf "%s:%d:%d:%s\n", f, NR, s, v
      }
    ' "${tf}"
  done
}
prom_rules="$(prometheus_rule_waits)"
prom_hits=""
if [[ -z "${prom_rules}" ]]; then
  prom_hits="no for = in any azurerm_monitor_alert_prometheus_rule_group rule — this check must never pass by finding nothing"
else
  prom_hits="$(awk -F: '$3 < 60 { printf "%s:%s: for = \"%s\" — Azure refuses a Prometheus rule that waits under 1 minute (PT1M); use PT1M or more\n", $1, $2, $4 }' <<< "${prom_rules}")"
fi
echo "  check 22: $(grep -c . <<< "${prom_rules}") Prometheus rule(s) with a for"
check "every Prometheus alert rule waits at least PT1M" "${prom_hits}"

echo
if [[ "${fail}" -ne 0 ]]; then
  echo "tf-static-checks: FAILED — fix the violations above." >&2
  exit 1
fi
echo "tf-static-checks: all checks passed."
exit 0
