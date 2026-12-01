#!/usr/bin/env bash
#
# run-cross-module-propagation-fixtures.sh: mutation cases for
# tf-static-checks.sh checks 18 and 19 (docs/adr/0014).
#
# Each case copies the Terraform inputs into a temporary INFRA_DIR, changes one
# thing, and runs the real checker against the copy. No credentials; the checked-in
# tree is never written.
#
# macOS bash 3.2 runs this: no arrays, no mapfile, no quoted awk patterns inside
# `$( )`.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
INFRA_SOURCE="$(cd "${HERE}/../.." && pwd)"
CHECKER="${INFRA_SOURCE}/scripts/tf-static-checks.sh"

[ -f "${CHECKER}" ] || { echo "run-cross-module-propagation-fixtures: FATAL: checker not found: ${CHECKER}" >&2; exit 2; }

WORK="$(mktemp -d)" || { echo "run-cross-module-propagation-fixtures: FATAL: mktemp -d failed" >&2; exit 2; }
trap 'rm -rf "${WORK}"' EXIT HUP INT TERM
SOURCE_FILES="${WORK}/terraform-files"
find "${INFRA_SOURCE}" -type d \( -name '.terraform' -o -name '.nx' -o -name 'node_modules' -o -name '.git' \) -prune -o \
  -type f \( -name '*.tf' -o -name '*.tfvars' -o -name '*.hcl' \) -print | sort > "${SOURCE_FILES}" || {
  echo "run-cross-module-propagation-fixtures: FATAL: could not enumerate Terraform source files" >&2
  exit 2
}

OUT="${WORK}/checker.out"
failures=0
checks=0

note_failure() {
  failures=$((failures + 1))
}

# Only the files the checker reads; never .terraform.
make_tree() {
  fixture_dir="$1"
  mkdir -p "${fixture_dir}" || return 1
  while IFS= read -r source_file; do
    relative_file="${source_file#${INFRA_SOURCE}/}"
    mkdir -p "${fixture_dir}/$(dirname "${relative_file}")" || return 1
    cp "${source_file}" "${fixture_dir}/${relative_file}" || return 1
  done < "${SOURCE_FILES}"
  cp "${INFRA_SOURCE}/.terraform.lock.hcl" "${fixture_dir}/.terraform.lock.hcl" || return 1
  cp "${INFRA_SOURCE}/README.md" "${fixture_dir}/README.md" || return 1
  cp -R "${INFRA_SOURCE}/bootstrap" "${fixture_dir}/bootstrap" || return 1
}

# Replace exactly one literal; zero or several matches is a fixture error.
count_occurrences() {
  OLD_TEXT="$1" perl -0777 -ne '$count = () = /\Q$ENV{OLD_TEXT}\E/g; print $count' "$2"
}

replace_once() {
  target_file="$1"
  old_text="$2"
  new_text="$3"
  occurrences="$(count_occurrences "${old_text}" "${target_file}")"
  if [ "${occurrences}" != "1" ]; then
    echo "run-cross-module-propagation-fixtures: FATAL: expected one mutation target in ${target_file}, found ${occurrences}" >&2
    return 1
  fi
  OLD_TEXT="${old_text}" NEW_TEXT="${new_text}" perl -0pi -e 's/\Q$ENV{OLD_TEXT}\E/$ENV{NEW_TEXT}/' "${target_file}"
}

replace_all() {
  target_file="$1"
  old_text="$2"
  new_text="$3"
  occurrences="$(count_occurrences "${old_text}" "${target_file}")"
  if [ "${occurrences}" = "0" ]; then
    echo "run-cross-module-propagation-fixtures: FATAL: mutation target missing in ${target_file}" >&2
    return 1
  fi
  OLD_TEXT="${old_text}" NEW_TEXT="${new_text}" perl -0pi -e 's/\Q$ENV{OLD_TEXT}\E/$ENV{NEW_TEXT}/g' "${target_file}"
}

# Count a literal inside ONE resource block, chosen by full label: identical
# lifecycle text appears in more than one resource.
count_occurrences_in_resource() {
  RES_TYPE="$1" RES_NAME="$2" OLD_TEXT="$3" perl -0777 -ne '
    my $blk = "";
    if (/(resource\s+"\Q$ENV{RES_TYPE}\E"\s+"\Q$ENV{RES_NAME}\E"\s*\{.*?)(?=\nresource\s|\z)/s) { $blk = $1; }
    my $c = () = ($blk =~ /\Q$ENV{OLD_TEXT}\E/g);
    print $c;
  ' "$4"
}

# Replace exactly one literal inside one labelled resource block.
replace_once_in_resource() {
  target_file="$1"
  resource_type="$2"
  resource_name="$3"
  old_text="$4"
  new_text="$5"
  occurrences="$(count_occurrences_in_resource "${resource_type}" "${resource_name}" "${old_text}" "${target_file}")"
  if [ "${occurrences}" != "1" ]; then
    echo "run-cross-module-propagation-fixtures: FATAL: expected one mutation target in resource ${resource_type}.${resource_name} of ${target_file}, found ${occurrences}" >&2
    return 1
  fi
  # Anchored to the label's header; the non-greedy .*? stops at the first match,
  # which the count above proved is the only one.
  RES_TYPE="${resource_type}" RES_NAME="${resource_name}" OLD_TEXT="${old_text}" NEW_TEXT="${new_text}" perl -0777 -i -pe '
    s/(resource\s+"\Q$ENV{RES_TYPE}\E"\s+"\Q$ENV{RES_NAME}\E"\s*\{.*?)\Q$ENV{OLD_TEXT}\E/"$1$ENV{NEW_TEXT}"/se;
  ' "${target_file}"
}

mutate_case() {
  case_name="$1"
  fixture_dir="$2"
  cosmos_file="${fixture_dir}/modules/cosmos-db/main.tf"
  iothub_file="${fixture_dir}/modules/iot-hub/main.tf"

  case "${case_name}" in
    clean)
      ;;
    missing-child-lifecycle)
      # The shared database reaches the account by its configured name, so removing
      # its lifecycle must fail check 18.
      replace_once_in_resource "${cosmos_file}" azurerm_cosmosdb_sql_database meatgeek_shared $'  lifecycle {\n    replace_triggered_by = [azurerm_cosmosdb_account.main.id]\n  }' ''
      ;;
    wrong-parent)
      replace_once_in_resource "${cosmos_file}" azurerm_cosmosdb_sql_database meatgeek_shared 'replace_triggered_by = [azurerm_cosmosdb_account.main.id]' 'replace_triggered_by = [azurerm_iothub.main.id]'
      ;;
    bare-parent)
      replace_once_in_resource "${cosmos_file}" azurerm_cosmosdb_sql_database meatgeek_shared 'replace_triggered_by = [azurerm_cosmosdb_account.main.id]' 'replace_triggered_by = [azurerm_cosmosdb_account.main]'
      ;;
    no-discovered-pairs)
      # No configured-name reference may remain for check 18 to find.
      find "${fixture_dir}" -type f -name '*.tf' -exec perl -pi -e 's/\.name\b/.id/g' {} \;
      ;;
    below-pair-floor)
      # Turn the containers' database_name links into `.id` references, dropping those
      # pairs below the floor. The removed count and the floor are measured at run
      # time (BELOW_FLOOR_*).
      replace_all "${cosmos_file}" 'database_name       = azurerm_cosmosdb_sql_database.meatgeek_shared.name' 'database_name       = azurerm_cosmosdb_sql_database.meatgeek_shared.id'
      ;;
    missing-eventhub-namespace-lifecycle)
      # The Event Hub's namespace_id is not ForceNew in azurerm 4.x, so its trigger
      # stays; the non-ForceNew half of check 18 must catch its removal.
      replace_once_in_resource "${iothub_file}" azurerm_eventhub temperature_data $'  lifecycle {\n    replace_triggered_by = [azurerm_eventhub_namespace.main.id]\n  }' ''
      ;;
    nonforcenew-id-scan-narrowed)
      # Rewritten so the non-ForceNew discovery no longer matches it: that half must
      # fail on finding nothing.
      replace_once "${iothub_file}" 'namespace_id      = azurerm_eventhub_namespace.main.id' 'namespace_id      = "${azurerm_eventhub_namespace.main.id}"'
      ;;
    missing-cosmos-endpoint-lifecycle)
      replace_once "${iothub_file}" $'  lifecycle {\n    replace_triggered_by = [terraform_data.cosmos_target_ready.id]\n  }' ''
      ;;
    missing-cosmos-triggers-replace)
      replace_once "${iothub_file}" $'  triggers_replace = {\n    database_id  = var.cosmos_database_id\n    container_id = var.cosmos_container_id\n  }' ''
      ;;
    *)
      echo "run-cross-module-propagation-fixtures: FATAL: unknown case ${case_name}" >&2
      return 1
      ;;
  esac
}

run_case() {
  case_name="$1"
  expected_text="$2"
  fixture_dir="${WORK}/${case_name}"
  checks=$((checks + 1))

  if ! make_tree "${fixture_dir}" || ! mutate_case "${case_name}" "${fixture_dir}"; then
    echo "  ✗ ${case_name}: fixture setup failed" >&2
    note_failure
    return
  fi

  if bash "${CHECKER}" "${fixture_dir}" >"${OUT}" 2>&1; then
    result=0
  else
    result=$?
  fi

  if [ "${case_name}" = "clean" ]; then
    if [ "${result}" -eq 0 ] && grep -Fq "${expected_text}" "${OUT}"; then
      echo "  ✓ clean: passed with the non-vacuous discovered-pair count"
    else
      echo "  ✗ clean: expected exit 0 and '${expected_text}', got exit ${result}" >&2
      sed 's/^/      /' "${OUT}" >&2
      note_failure
    fi
  elif [ "${result}" -ne 0 ] && grep -Fq "${expected_text}" "${OUT}"; then
    echo "  ✓ ${case_name}: rejected with its distinguishing message"
  else
    echo "  ✗ ${case_name}: expected nonzero and '${expected_text}', got exit ${result}" >&2
    sed 's/^/      /' "${OUT}" >&2
    note_failure
  fi
}

# Read the floor from the checker, not a second copy.
FLOOR="$(sed -n 's/^NAME_REF_PAIR_FLOOR=\([0-9][0-9]*\)$/\1/p' "${CHECKER}")"
if [ -z "${FLOOR}" ]; then
  echo "run-cross-module-propagation-fixtures: FATAL: could not read NAME_REF_PAIR_FLOOR from ${CHECKER}" >&2
  exit 2
fi

# A clean scan reports exactly the floor, tying this fixture to it.
CLEAN_EXPECTED="check 18: discovered ${FLOOR} name-referenced (child, parent) pair(s) (floor ${FLOOR})"

# The expected count after removing the database_name links, measured against the
# real module.
BELOW_FLOOR_REMOVED="$(count_occurrences 'database_name       = azurerm_cosmosdb_sql_database.meatgeek_shared.name' "${INFRA_SOURCE}/modules/cosmos-db/main.tf")"
BELOW_FLOOR_DISCOVERED=$((FLOOR - BELOW_FLOOR_REMOVED))
BELOW_FLOOR_EXPECTED="this scan discovered ${BELOW_FLOOR_DISCOVERED} name-referenced (child, parent) pair(s), below the recorded floor of ${FLOOR}"

echo "run-cross-module-propagation-fixtures: exercising ${CHECKER} with isolated INFRA_DIR copies"
echo "run-cross-module-propagation-fixtures: floor=${FLOOR}, below-floor removes ${BELOW_FLOOR_REMOVED} pair(s) -> discovers ${BELOW_FLOOR_DISCOVERED}"
run_case clean "${CLEAN_EXPECTED}"
run_case missing-child-lifecycle 'declares no lifecycle { replace_triggered_by = [azurerm_cosmosdb_account.main.id] }'
run_case wrong-parent 'its replace_triggered_by names azurerm_iothub.main.id instead of azurerm_cosmosdb_account.main.id'
run_case bare-parent 'replace_triggered_by names the whole resource azurerm_cosmosdb_account.main instead of azurerm_cosmosdb_account.main.id'
run_case no-discovered-pairs "this check has stopped working (it must never pass by finding nothing)"
run_case below-pair-floor "${BELOW_FLOOR_EXPECTED}"
run_case missing-eventhub-namespace-lifecycle 'azurerm_eventhub.temperature_data sets namespace_id = azurerm_eventhub_namespace.main.id but declares no lifecycle { replace_triggered_by = [azurerm_eventhub_namespace.main.id] }'
run_case nonforcenew-id-scan-narrowed 'the non-ForceNew id half of this check has stopped working'
run_case missing-cosmos-endpoint-lifecycle 'azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage declares no lifecycle { replace_triggered_by = [terraform_data.cosmos_target_ready.id] }'
run_case missing-cosmos-triggers-replace 'terraform_data.cosmos_target_ready declares no triggers_replace'

if [ "${checks}" -ne 10 ]; then
  echo "run-cross-module-propagation-fixtures: FAILED — ran ${checks} checks, expected 10; a case was dropped." >&2
  exit 1
fi
if [ "${failures}" -ne 0 ]; then
  echo "run-cross-module-propagation-fixtures: FAILED — ${failures} of ${checks} checks failed." >&2
  exit 1
fi

echo "run-cross-module-propagation-fixtures: all ${checks} mutation checks behaved as expected under ${BASH_VERSION}."
