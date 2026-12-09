#!/usr/bin/env bash
#
# run-assert-live-shared-throughput-fixtures.sh: fixtures for
# assert-live-shared-throughput.sh.
#
# Runs the gate against committed read-back bundles (and one-field mutations
# made at run time) and asserts each exit code exactly: 0 all three assertions
# held, 3 a named defect, 1 an assertion could not run. No Azure, no az.
#
# Each violation fixture is its clean counterpart plus one changed field,
# checked by the [pair] cases; [shape] keeps the clean baselines identical and
# healthy. A fixture edit that defangs a control fails before any exit code
# moves. A leftover sourceDefinition (the retired parity input) must be ignored.
#
# Every case runs under bash and sh, and the per-shell counts must match and
# reach the floor (CODING_STANDARDS.md "Every check can fail").
#
# Exit 0 iff every case behaves as expected under every shell AND the counts hold.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
GATE="${HERE}/../assert-live-shared-throughput.sh"

[ -f "${GATE}" ] || { echo "FATAL: gate not found: ${GATE}" >&2; exit 2; }
command -v jq >/dev/null 2>&1 || { echo "FATAL: jq is required by this harness (and by the gate)" >&2; exit 2; }

# Committed bundles:
#   present / no-offer / deviceid: three identical clean baselines, one per
#     violation dimension ([shape] keeps them identical).
#   absent / dedicated-offer / mispartitioned: the three headline violations,
#     each a one-field mutation of its clean counterpart ([pair]).
PRESENT="${HERE}/shared-throughput-db-offer-present.json"
NO_OFFER="${HERE}/shared-throughput-container-no-offer.json"
DEVICEID="${HERE}/shared-throughput-temperatures-deviceid.json"
DB_ABSENT="${HERE}/shared-throughput-db-offer-absent.json"
DEDICATED="${HERE}/shared-throughput-container-dedicated-offer.json"
MISPART="${HERE}/shared-throughput-temperatures-mispartitioned.json"
# temperature-rollups holding its own offer: one field changed from NO_OFFER.
ROLLUPS_DEDICATED="${HERE}/shared-throughput-rollups-dedicated-offer.json"

for required in "${PRESENT}" "${NO_OFFER}" "${DEVICEID}" \
                "${DB_ABSENT}" "${DEDICATED}" "${MISPART}" "${ROLLUPS_DEDICATED}"; do
  [ -f "${required}" ] || { echo "FATAL: required fixture missing: ${required}" >&2; exit 2; }
done

# The gate's exit-code contract, spelled out once so the assertions read clearly.
EX_PASS=0
EX_OP=1
EX_VIOLATION=3

# Named once so the [pair] and [shape] checks match the fixtures.
DEDICATED_CONTAINER="recipes"
EXPECTED_RU="400"
DB_NAME="meatgeek-v2-dev-shared-db"

# Rows: "<fixture-var-name> <expected-exit> <mode> <subject>"; subject is the
# "VIOLATION [<subject>]" the gate must name, or "-" for a PASS.
CASES="
PRESENT 0 file -
NO_OFFER 0 file -
DEVICEID 0 file -
DB_ABSENT 3 file database-offer
DEDICATED 3 file container-offer:recipes
MISPART 3 file partition-key:temperatures
ROLLUPS_DEDICATED 3 file container-offer:temperature-rollups
PRESENT 0 stdin -
PRESENT 0 dash -
"

# Raise the floor whenever a case is added.
MIN_CHECKS_PER_SHELL=37

# Resolve each shell to an ABSOLUTE path.
SHELL_BINS=""
for cand in bash sh; do
  p="$(command -v "${cand}" 2>/dev/null || true)"
  [ -n "${p}" ] && SHELL_BINS="${SHELL_BINS} ${p}"
done
[ -n "${SHELL_BINS}" ] || { echo "FATAL: no shell found to run the gate under" >&2; exit 2; }

WORK="$(mktemp -d)" || { echo "FATAL: mktemp -d failed" >&2; exit 2; }
trap 'rm -rf "${WORK}"' EXIT HUP INT TERM
CASES_FILE="${WORK}/cases"
printf '%s\n' "${CASES}" | grep -v '^[[:space:]]*$' > "${CASES_FILE}"
OUT="${WORK}/out"

# --- Run-time derived VIOLATION documents -----------------------------------
# One-field mutations of the clean PRESENT bundle, so exit 3 can only be about
# that field.

# An autoscale database offer instead of a manual one.
AUTOSCALE="${WORK}/db-offer-autoscale.json"
jq '.database.offerProbe.document.resource = {"autoscaleSettings": {"maxThroughput": 4000}}' \
   "${PRESENT}" > "${AUTOSCALE}" \
  || { echo "FATAL: could not derive the autoscale control" >&2; exit 2; }

# leases holding its own offer (the committed fixture covers temperature-rollups).
LEASES_DEDICATED="${WORK}/leases-dedicated-offer.json"
jq '(.containers[] | select(.name=="leases") | .throughputProbe) = {"queryOk": true, "offerFound": true}' \
   "${NO_OFFER}" > "${LEASES_DEDICATED}" \
  || { echo "FATAL: could not derive the leases dedicated-offer control" >&2; exit 2; }

# Dev's 1000 RU/s shared offer (#844): the clean bundle with only the database
# offer's RU/s changed. The apply passes Terraform's declared value, so the gate
# must pass it at 1000 and reject it against the 400 default.
OFFER_1000="${WORK}/db-offer-1000.json"
jq '.database.offerProbe.document.resource.throughput = 1000' "${PRESENT}" > "${OFFER_1000}" \
  || { echo "FATAL: could not derive the 1000 RU/s offer" >&2; exit 2; }

# --- Run-time derived OPERATIONAL-FAILURE documents (fail-closed, exit 1) -----
# The database probe could not run: fatal, never "it exists".
DB_QUERY_FALSE="${WORK}/db-queryok-false.json"
jq '.database.offerProbe = {"queryOk": false, "offerFound": false}' \
   "${PRESENT}" > "${DB_QUERY_FALSE}" \
  || { echo "FATAL: could not derive the db-queryOk-false control" >&2; exit 2; }

# A container probe that could not run.
CONTAINER_QUERY_FALSE="${WORK}/container-queryok-false.json"
jq '(.containers[] | select(.name=="users") | .throughputProbe) = {"queryOk": false, "offerFound": false}' \
   "${PRESENT}" > "${CONTAINER_QUERY_FALSE}" \
  || { echo "FATAL: could not derive the container-queryOk-false control" >&2; exit 2; }

# A non-boolean queryOk must stay fatal (jq `//` would misread it).
QUERYOK_NONBOOL="${WORK}/db-queryok-nonbool.json"
jq '.database.offerProbe.queryOk = "yes"' "${PRESENT}" > "${QUERYOK_NONBOOL}" \
  || { echo "FATAL: could not derive the queryOk-nonbool control" >&2; exit 2; }

# --- The [retired] control ---------------------------------------------------
# A leftover sourceDefinition that differs from its destination must still
# PASS: the field is ignored.
LEGACY_SRCDEF="${WORK}/legacy-source-definition.json"
jq '(.containers[] | select(.name=="cooks")) |= (.sourceDefinition = (.definition
      | .resource.indexingPolicy.excludedPaths += [{"path": "/secret/?"}]))' \
   "${PRESENT}" > "${LEGACY_SRCDEF}" \
  || { echo "FATAL: could not derive the legacy-sourceDefinition control" >&2; exit 2; }

# --- Structural fail-closed inputs ------------------------------------------
# Each would let an assertion skip a piece if the gate were not fail-closed.
EMPTY_FILE="${WORK}/empty.json"
: > "${EMPTY_FILE}"
INVALID="${WORK}/invalid.json"
printf '%s\n' '{ "database": ' > "${INVALID}"
WRONGTYPE="${WORK}/wrong-top-level-type.json"
printf '%s\n' '[]' > "${WRONGTYPE}"
NO_DATABASE="${WORK}/no-database.json"
jq 'del(.database)' "${PRESENT}" > "${NO_DATABASE}" || { echo "FATAL: could not derive no-database" >&2; exit 2; }
NO_CONTAINERS="${WORK}/no-containers.json"
jq 'del(.containers)' "${PRESENT}" > "${NO_CONTAINERS}" || { echo "FATAL: could not derive no-containers" >&2; exit 2; }
# Four of the seven containers.
FOUR_CONTAINERS="${WORK}/four-containers.json"
jq '.containers |= map(select(.name != "devices" and .name != "temperature-rollups" and .name != "leases"))' "${PRESENT}" > "${FOUR_CONTAINERS}" \
  || { echo "FATAL: could not derive four-containers" >&2; exit 2; }
# The five original containers without temperature-rollups and leases.
FIVE_CONTAINERS="${WORK}/five-containers.json"
jq '.containers |= map(select(.name != "temperature-rollups" and .name != "leases"))' "${PRESENT}" > "${FIVE_CONTAINERS}" \
  || { echo "FATAL: could not derive five-containers" >&2; exit 2; }
# A duplicated container name — per-name lookup becomes ambiguous.
DUPLICATE="${WORK}/duplicate-container.json"
jq '.containers += [ (.containers[] | select(.name=="cooks")) ]' "${PRESENT}" > "${DUPLICATE}" \
  || { echo "FATAL: could not derive duplicate-container" >&2; exit 2; }
# A container entry without its throughputProbe.
MALFORMED="${WORK}/malformed-entry.json"
jq '(.containers[] | select(.name=="users")) |= del(.throughputProbe)' "${PRESENT}" > "${MALFORMED}" \
  || { echo "FATAL: could not derive malformed-entry" >&2; exit 2; }

# A container entry without its definition.
NO_DEFINITION="${WORK}/no-definition.json"
jq '(.containers[] | select(.name=="temperatures")) |= del(.definition)' "${PRESENT}" > "${NO_DEFINITION}" \
  || { echo "FATAL: could not derive no-definition" >&2; exit 2; }

# [defang]: the clean bundle with a real dedicated offer injected must flip to a
# violation.
DEFANGED="${WORK}/present-with-injected-offer.json"
jq '(.containers[] | select(.name=="devices") | .throughputProbe) = {"queryOk": true, "offerFound": true}' \
   "${PRESENT}" > "${DEFANGED}" \
  || { echo "FATAL: could not derive the defang control" >&2; exit 2; }

# Report what `sh` resolves to: if it is bash, dash is not being tested.
sh_target="$(readlink -f /bin/sh 2>/dev/null || echo unknown)"
echo "run-assert-live-shared-throughput-fixtures: /bin/sh resolves to ${sh_target}"
case "${sh_target}" in
  *bash*) echo "  NOTE: /bin/sh is bash on this host — the dash-portability leg is NOT exercised here." ;;
esac
echo

failures=0
shells_run=0
counts=""

# resolve_fixture <var-name>: a `case`, not ${!name} (bash 4).
resolve_fixture() {
  case "$1" in
    PRESENT)   printf '%s\n' "${PRESENT}" ;;
    NO_OFFER)  printf '%s\n' "${NO_OFFER}" ;;
    DEVICEID)  printf '%s\n' "${DEVICEID}" ;;
    DB_ABSENT) printf '%s\n' "${DB_ABSENT}" ;;
    DEDICATED) printf '%s\n' "${DEDICATED}" ;;
    MISPART)   printf '%s\n' "${MISPART}" ;;
    ROLLUPS_DEDICATED) printf '%s\n' "${ROLLUPS_DEDICATED}" ;;
    *)         printf '%s\n' "" ;;
  esac
}

# assert_code <label> <expected> <actual>
# Reads and writes the counters, so never call it from a subshell or pipeline.
assert_code() {
  ac_label="$1"; ac_expect="$2"; ac_actual="$3"
  if [ "${ac_actual}" -eq "${ac_expect}" ]; then
    echo "  ✓ ${ac_label}: exit ${ac_actual} as expected"
    return 0
  fi
  echo "  ✗ ${ac_label}: expected exit ${ac_expect}, got ${ac_actual}" >&2
  if [ "${ac_expect}" -ne 0 ] && [ "${ac_actual}" -eq 0 ]; then
    echo "      FAIL-OPEN: the gate reported PASS on a destination it must reject." >&2
  fi
  sed 's/^/      /' "${OUT}" >&2
  failures=$((failures + 1))
  return 1
}

# assert_fatal <label> <path> [extra args...]: must exit 1 with a FATAL.
assert_fatal() {
  af_label="$1"; af_path="$2"; shift 2
  "${shell_bin}" "${GATE}" "$@" "${af_path}" >"${OUT}" 2>&1
  af_code=$?
  if [ "${af_code}" -eq "${EX_OP}" ] && grep -q "FATAL" "${OUT}"; then
    echo "  ✓ [fail-closed] ${af_label}: exit 1 with a FATAL — fail-closed"
  else
    echo "  ✗ [fail-closed] ${af_label}: expected exit 1 with a FATAL, got ${af_code}" >&2
    sed 's/^/      /' "${OUT}" >&2
    failures=$((failures + 1))
  fi
}

for shell_bin in ${SHELL_BINS}; do
  echo "== running fixtures under: ${shell_bin} =="
  checks=0
  failures_before=${failures}

  # `< file`, not a pipe, so the counters survive under dash.
  while IFS=' ' read -r fx expect mode subject; do
    [ -z "${fx}" ] && continue
    path="$(resolve_fixture "${fx}")"
    checks=$((checks + 1))
    if [ -z "${path}" ]; then
      echo "  ✗ ${fx} [${mode}]: unknown fixture symbol in the case table" >&2
      failures=$((failures + 1))
      continue
    fi
    case "${mode}" in
      file)  "${shell_bin}" "${GATE}" "${path}" >"${OUT}" 2>&1 ;;
      stdin) "${shell_bin}" "${GATE}" <"${path}" >"${OUT}" 2>&1 ;;
      dash)  "${shell_bin}" "${GATE}" - <"${path}" >"${OUT}" 2>&1 ;;
      *)     echo "  ✗ ${fx}: unknown mode '${mode}'" >&2; failures=$((failures + 1)); continue ;;
    esac
    code=$?
    if assert_code "${fx} [${mode}]" "${expect}" "${code}"; then
      # A violation must name its subject.
      if [ "${expect}" -eq "${EX_VIOLATION}" ] && [ "${subject}" != "-" ]; then
        if grep -q "VIOLATION \[${subject}\]" "${OUT}"; then
          echo "    · named the violating subject '${subject}'"
        else
          echo "  ✗ ${fx} [${mode}]: exit 3 but did NOT name the expected subject '${subject}'" >&2
          sed 's/^/      /' "${OUT}" >&2
          failures=$((failures + 1))
        fi
      fi
    fi
  done < "${CASES_FILE}"

  # --- RETIRED parity control (exit 0) ---------------------------------------
  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" "${LEGACY_SRCDEF}" >"${OUT}" 2>&1
  assert_code "[retired] a leftover, differing sourceDefinition is ignored" "${EX_PASS}" "$?"

  # --- DERIVED VIOLATION cases (exit 3, named subject) ------------------------
  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" "${AUTOSCALE}" >"${OUT}" 2>&1
  code=$?
  if assert_code "[derived] autoscale db offer" "${EX_VIOLATION}" "${code}"; then
    if grep -q "VIOLATION \[database-offer\]" "${OUT}"; then
      echo "    · named the violating subject 'database-offer' (autoscale, not the intended manual offer)"
    else
      echo "  ✗ [derived] autoscale db offer: exit 3 but did NOT name database-offer" >&2
      sed 's/^/      /' "${OUT}" >&2
      failures=$((failures + 1))
    fi
  fi

  # Require 800 of the 400 bundle: the RU comparison must run and fail. Also proves
  # the clean PASS depends on it.
  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" --expected-throughput 800 "${PRESENT}" >"${OUT}" 2>&1
  code=$?
  if assert_code "[non-vacuous] clean bundle vs expected 800 RU/s" "${EX_VIOLATION}" "${code}"; then
    if grep -q "VIOLATION \[database-offer\]" "${OUT}"; then
      echo "    · the RU comparison provably ran: 400 != 800 named as a database-offer violation"
    else
      echo "  ✗ [non-vacuous] exit 3 but did NOT name database-offer for the RU mismatch" >&2
      sed 's/^/      /' "${OUT}" >&2
      failures=$((failures + 1))
    fi
  fi

  # A 1000 RU/s offer passes when 1000 is expected, and fails the 400 default.
  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" --expected-throughput 1000 --database-name "${DB_NAME}" "${OFFER_1000}" >"${OUT}" 2>&1
  assert_code "[derived] 1000 RU/s offer vs expected 1000 RU/s" "${EX_PASS}" "$?"

  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" "${OFFER_1000}" >"${OUT}" 2>&1
  code=$?
  if assert_code "[derived] 1000 RU/s offer vs the 400 default" "${EX_VIOLATION}" "${code}"; then
    if grep -q "VIOLATION \[database-offer\]" "${OUT}"; then
      echo "    · named the violating subject 'database-offer' (1000 != 400)"
    else
      echo "  ✗ [derived] 1000 vs 400: exit 3 but did NOT name database-offer" >&2
      sed 's/^/      /' "${OUT}" >&2
      failures=$((failures + 1))
    fi
  fi

  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" "${LEASES_DEDICATED}" >"${OUT}" 2>&1
  code=$?
  if assert_code "[derived] leases holds a dedicated offer" "${EX_VIOLATION}" "${code}"; then
    if grep -q "VIOLATION \[container-offer:leases\]" "${OUT}"; then
      echo "    · named the violating subject 'container-offer:leases'"
    else
      echo "  ✗ [derived] leases dedicated offer: exit 3 but did NOT name container-offer:leases" >&2
      sed 's/^/      /' "${OUT}" >&2
      failures=$((failures + 1))
    fi
  fi

  # --- DERIVED OPERATIONAL FAIL-CLOSED cases (exit 1) -------------------------
  checks=$((checks + 1)); assert_fatal "db-offer probe could not run (queryOk=false)" "${DB_QUERY_FALSE}"
  checks=$((checks + 1)); assert_fatal "container throughput probe could not run (queryOk=false)" "${CONTAINER_QUERY_FALSE}"
  checks=$((checks + 1)); assert_fatal "queryOk is not a boolean" "${QUERYOK_NONBOOL}"

  # --- STRUCTURAL fail-closed cases (exit 1) ----------------------------------
  checks=$((checks + 1)); assert_fatal "empty file" "${EMPTY_FILE}"
  checks=$((checks + 1)); assert_fatal "invalid JSON" "${INVALID}"
  checks=$((checks + 1)); assert_fatal "wrong top-level type" "${WRONGTYPE}"
  checks=$((checks + 1)); assert_fatal "no .database object" "${NO_DATABASE}"
  checks=$((checks + 1)); assert_fatal "no .containers array" "${NO_CONTAINERS}"
  checks=$((checks + 1)); assert_fatal "only four of seven containers" "${FOUR_CONTAINERS}"
  checks=$((checks + 1)); assert_fatal "the five pre-HAR-74 containers without temperature-rollups and leases" "${FIVE_CONTAINERS}"
  checks=$((checks + 1)); assert_fatal "duplicated container name" "${DUPLICATE}"
  checks=$((checks + 1)); assert_fatal "malformed container entry (no throughputProbe)" "${MALFORMED}"
  checks=$((checks + 1)); assert_fatal "malformed container entry (no destination definition)" "${NO_DEFINITION}"

  # --- ARGUMENT cases ---------------------------------------------------------
  # A garbage --expected-throughput must fail.
  checks=$((checks + 1)); assert_fatal "non-integer --expected-throughput" "${PRESENT}" --expected-throughput abc

  # --database-name: a mismatch is fatal, a match on a clean bundle passes.
  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" --database-name "wrong-db-name" "${PRESENT}" >"${OUT}" 2>&1
  code=$?
  if [ "${code}" -eq "${EX_OP}" ] && grep -q "FATAL" "${OUT}"; then
    echo "  ✓ [args] --database-name mismatch: exit 1 with a FATAL — fail-closed"
  else
    echo "  ✗ [args] --database-name mismatch: expected exit 1 with a FATAL, got ${code}" >&2
    sed 's/^/      /' "${OUT}" >&2
    failures=$((failures + 1))
  fi

  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" --database-name "${DB_NAME}" "${PRESENT}" >"${OUT}" 2>&1
  assert_code "[args] --database-name match on a clean bundle" "${EX_PASS}" "$?"

  # --- PAIR cases: each violation differs from its clean counterpart by EXACTLY
  # one field ---------------------------------------------------------------------
  # Checked with jq: an exit code cannot see a control that stopped controlling.
  # DB pair: without .database.offerProbe the two are equal; clean offerFound=true,
  # violation offerFound=false.
  checks=$((checks + 1))
  pair_err=""
  present_less_db="$(jq -S 'del(.database.offerProbe)' "${PRESENT}" 2>/dev/null)" || pair_err="PRESENT not parseable"
  absent_less_db="$(jq -S 'del(.database.offerProbe)' "${DB_ABSENT}" 2>/dev/null)" || pair_err="DB_ABSENT not parseable"
  present_found="$(jq -r '.database.offerProbe.offerFound' "${PRESENT}" 2>/dev/null)"
  absent_found="$(jq -r '.database.offerProbe.offerFound' "${DB_ABSENT}" 2>/dev/null)"
  if [ -z "${pair_err}" ]; then
    if [ "${present_found}" != "true" ]; then
      pair_err="the clean counterpart's database offer is not present (offerFound=${present_found})"
    elif [ "${absent_found}" != "false" ]; then
      pair_err="the absent-offer fixture still reports offerFound=${absent_found}; its rejection would be for some other reason"
    elif [ "${present_less_db}" != "${absent_less_db}" ]; then
      pair_err="db-offer-absent differs from its clean counterpart by MORE than .database.offerProbe"
    fi
  fi
  if [ -n "${pair_err}" ]; then
    echo "  ✗ [pair/db] ${pair_err}" >&2
    failures=$((failures + 1))
  else
    echo "  ✓ [pair/db] db-offer-absent is a one-field mutation of its clean counterpart (only .database.offerProbe differs)"
  fi

  # CONTAINER pair: without the throughputProbes the two are equal; clean has no
  # container offer, violation exactly one (DEDICATED_CONTAINER).
  checks=$((checks + 1))
  cpair_err=""
  noofr_blanked="$(jq -S '.containers |= map(.throughputProbe = {})' "${NO_OFFER}" 2>/dev/null)" || cpair_err="NO_OFFER not parseable"
  ded_blanked="$(jq -S '.containers |= map(.throughputProbe = {})' "${DEDICATED}" 2>/dev/null)" || cpair_err="DEDICATED not parseable"
  clean_offers="$(jq -r '[ .containers[] | select(.throughputProbe.offerFound == true) ] | length' "${NO_OFFER}" 2>/dev/null)"
  ded_offer_names="$(jq -r '.containers[] | select(.throughputProbe.offerFound == true) | .name' "${DEDICATED}" 2>/dev/null)"
  ded_offer_count="$(printf '%s' "${ded_offer_names}" | grep -c . || true)"
  ded_offer_count="$(printf '%s' "${ded_offer_count}" | tr -d ' ')"
  if [ -z "${cpair_err}" ]; then
    if [ "${clean_offers}" != "0" ]; then
      cpair_err="the clean counterpart already carries ${clean_offers} container offer(s); it must carry none"
    elif [ "${ded_offer_count}" != "1" ]; then
      cpair_err="the dedicated-offer fixture carries ${ded_offer_count} container offer(s); the mutation is exactly one"
    elif [ "${ded_offer_names}" != "${DEDICATED_CONTAINER}" ]; then
      cpair_err="the dedicated offer is on '${ded_offer_names}', expected '${DEDICATED_CONTAINER}'"
    elif [ "${noofr_blanked}" != "${ded_blanked}" ]; then
      cpair_err="dedicated-offer differs from its clean counterpart by MORE than one container's throughputProbe"
    fi
  fi
  if [ -n "${cpair_err}" ]; then
    echo "  ✗ [pair/container] ${cpair_err}" >&2
    failures=$((failures + 1))
  else
    echo "  ✓ [pair/container] dedicated-offer is a one-field mutation of its clean counterpart (only ${DEDICATED_CONTAINER}'s throughputProbe differs)"
  fi

  # ROLLUPS pair: the same, for temperature-rollups.
  checks=$((checks + 1))
  rpair_err=""
  ronoofr_blanked="$(jq -S '.containers |= map(.throughputProbe = {})' "${NO_OFFER}" 2>/dev/null)" || rpair_err="NO_OFFER not parseable"
  rded_blanked="$(jq -S '.containers |= map(.throughputProbe = {})' "${ROLLUPS_DEDICATED}" 2>/dev/null)" || rpair_err="ROLLUPS_DEDICATED not parseable"
  rded_offer_names="$(jq -r '.containers[] | select(.throughputProbe.offerFound == true) | .name' "${ROLLUPS_DEDICATED}" 2>/dev/null)"
  if [ -z "${rpair_err}" ]; then
    if [ "${rded_offer_names}" != "temperature-rollups" ]; then
      rpair_err="the rollups dedicated-offer fixture's offers are on '${rded_offer_names}', expected exactly 'temperature-rollups'"
    elif [ "${ronoofr_blanked}" != "${rded_blanked}" ]; then
      rpair_err="rollups-dedicated-offer differs from its clean counterpart by MORE than one container's throughputProbe"
    fi
  fi
  if [ -n "${rpair_err}" ]; then
    echo "  ✗ [pair/rollups] ${rpair_err}" >&2
    failures=$((failures + 1))
  else
    echo "  ✓ [pair/rollups] rollups-dedicated-offer is a one-field mutation of its clean counterpart (only temperature-rollups' throughputProbe differs)"
  fi

  # TEMPERATURES pair: without the temperatures partition paths the two are equal;
  # clean is on /deviceId, violation is not.
  checks=$((checks + 1))
  tpair_err=""
  dev_blanked="$(jq -S '(.containers[] | select(.name=="temperatures") | .definition.resource.partitionKey.paths) = null' "${DEVICEID}" 2>/dev/null)" || tpair_err="DEVICEID not parseable"
  mis_blanked="$(jq -S '(.containers[] | select(.name=="temperatures") | .definition.resource.partitionKey.paths) = null' "${MISPART}" 2>/dev/null)" || tpair_err="MISPART not parseable"
  dev_paths="$(jq -c '.containers[] | select(.name=="temperatures") | .definition.resource.partitionKey.paths' "${DEVICEID}" 2>/dev/null)"
  mis_paths="$(jq -c '.containers[] | select(.name=="temperatures") | .definition.resource.partitionKey.paths' "${MISPART}" 2>/dev/null)"
  if [ -z "${tpair_err}" ]; then
    if [ "${dev_paths}" != '["/deviceId"]' ]; then
      tpair_err="the clean counterpart's temperatures partition key is ${dev_paths}, not [\"/deviceId\"]"
    elif [ "${mis_paths}" = '["/deviceId"]' ] || [ "${mis_paths}" = "null" ]; then
      tpair_err="the mispartitioned fixture's temperatures partition key is ${mis_paths}; it must be OFF /deviceId to control anything"
    elif [ "${dev_blanked}" != "${mis_blanked}" ]; then
      tpair_err="mispartitioned differs from its clean counterpart by MORE than the temperatures partition key"
    fi
  fi
  if [ -n "${tpair_err}" ]; then
    echo "  ✗ [pair/temperatures] ${tpair_err}" >&2
    failures=$((failures + 1))
  else
    echo "  ✓ [pair/temperatures] mispartitioned is a one-field mutation of its clean counterpart (only temperatures partitionKey.paths differs: ${dev_paths} -> ${mis_paths})"
  fi

  # --- SHAPE case: the three clean baselines stay identical AND valid ----------
  # The three clean baselines are identical after key sort, and each carries the
  # healthy invariants.
  checks=$((checks + 1))
  shape_err=""
  p_norm="$(jq -S . "${PRESENT}" 2>/dev/null)" || shape_err="PRESENT not parseable JSON"
  n_norm="$(jq -S . "${NO_OFFER}" 2>/dev/null)" || shape_err="NO_OFFER not parseable JSON"
  d_norm="$(jq -S . "${DEVICEID}" 2>/dev/null)" || shape_err="DEVICEID not parseable JSON"
  if [ -z "${shape_err}" ]; then
    p_ru="$(jq -r '.database.offerProbe.document.resource.throughput' "${PRESENT}" 2>/dev/null)"
    p_found="$(jq -r '.database.offerProbe.offerFound' "${PRESENT}" 2>/dev/null)"
    p_container_offers="$(jq -r '[ .containers[] | select(.throughputProbe.offerFound == true) ] | length' "${PRESENT}" 2>/dev/null)"
    p_names="$(jq -r '[ .containers[].name ] | sort | join(",")' "${PRESENT}" 2>/dev/null)"
    p_temp="$(jq -c '.containers[] | select(.name=="temperatures") | .definition.resource.partitionKey.paths' "${PRESENT}" 2>/dev/null)"
    if [ "${p_norm}" != "${n_norm}" ] || [ "${p_norm}" != "${d_norm}" ]; then
      shape_err="the three clean baselines are not byte-identical (after key sort) — a violation pair's clean control may have drifted"
    elif [ "${p_found}" != "true" ] || [ "${p_ru}" != "${EXPECTED_RU}" ]; then
      shape_err="the clean baseline no longer carries a present ${EXPECTED_RU} RU/s database-level offer (found=${p_found}, ru=${p_ru})"
    elif [ "${p_container_offers}" != "0" ]; then
      shape_err="the clean baseline carries ${p_container_offers} dedicated container offer(s); a clean destination carries none"
    elif [ "${p_names}" != "cooks,devices,leases,recipes,temperature-rollups,temperatures,users" ]; then
      shape_err="the clean baseline does not carry EXACTLY the seven destination containers (got ${p_names})"
    elif [ "${p_temp}" != '["/deviceId"]' ]; then
      shape_err="the clean baseline's temperatures container is not on /deviceId (got ${p_temp})"
    fi
  fi
  if [ -n "${shape_err}" ]; then
    echo "  ✗ [shape] ${shape_err}" >&2
    failures=$((failures + 1))
  else
    echo "  ✓ [shape] the three clean baselines are identical and each carries the healthy invariants (400 RU/s db offer, no container offers, seven containers, temperatures on /deviceId)"
  fi

  # --- DEFANG case: the clean PASS depends on assertion (b) having run ---------
  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" "${DEFANGED}" >"${OUT}" 2>&1
  code=$?
  if [ "${code}" -eq "${EX_VIOLATION}" ] && grep -q "VIOLATION \[container-offer:devices\]" "${OUT}"; then
    echo "  ✓ [defang] injecting a real dedicated offer into the clean bundle flips it to exit 3 — the clean PASS is non-vacuous"
  else
    echo "  ✗ [defang] expected exit 3 naming container-offer:devices when the clean bundle gains a real offer, got ${code} — the clean PASS may not depend on assertion (b)" >&2
    sed 's/^/      /' "${OUT}" >&2
    failures=$((failures + 1))
  fi

  echo "  -- ${shell_bin}: ${checks} checks"
  # Name the shell on stderr too, where the failures go.
  if [ "${failures}" -ne "${failures_before}" ]; then
    echo "  ✗ ${shell_bin}: $((failures - failures_before)) case(s) above failed under THIS shell" >&2
  fi
  if [ "${checks}" -lt "${MIN_CHECKS_PER_SHELL}" ]; then
    echo "  ✗ ${shell_bin}: ran ${checks} checks, floor is ${MIN_CHECKS_PER_SHELL} — the harness silently ran fewer cases than it advertises" >&2
    failures=$((failures + 1))
  fi
  shells_run=$((shells_run + 1))
  counts="${counts} ${shell_bin}=${checks}"
done

echo
echo "run-assert-live-shared-throughput-fixtures: shells_run=${shells_run}, per-shell checks:${counts}"

distinct="$(for c in ${counts}; do echo "${c##*=}"; done | sort -u | wc -l)"
if [ "${shells_run}" -lt 2 ]; then
  echo "run-assert-live-shared-throughput-fixtures: FAILED — only ${shells_run} shell(s) ran; the dual-shell contract was not exercised" >&2
  exit 1
fi
if [ "${distinct}" -ne 1 ]; then
  echo "run-assert-live-shared-throughput-fixtures: FAILED — per-shell check counts differ (${counts}); a shell skipped rows" >&2
  exit 1
fi

if [ "${failures}" -ne 0 ]; then
  echo "run-assert-live-shared-throughput-fixtures: FAILED — ${failures} case(s) did not behave as expected" >&2
  exit 1
fi
echo "run-assert-live-shared-throughput-fixtures: all fixtures behaved as expected under every shell."
exit 0
