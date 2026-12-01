#!/usr/bin/env bash
#
# assert-live-shared-throughput.sh: fail-closed check that the live shared
# Cosmos database is built as intended (docs/adr/0006):
#   (a) one MANUAL database-level offer at the expected RU/s (default 400);
#   (b) none of the seven containers holds a dedicated offer;
#   (c) temperatures is partitioned on exactly ["/deviceId"] (docs/adr/0007).
# Each is invisible to the config-surface gates, and (c) cannot be repaired
# after creation. tf-static-checks.sh check 20 checks the routing endpoint
# against the container in HCL; this checks the live container.
#
# Every assertion sets a "ran" marker only on a recognised verdict, and PASS
# needs all three markers and zero violations. Anything that stops an assertion
# running exits before the verdict (CODING_STANDARDS.md "Every check can fail").
#
# Input: one JSON read-back bundle, assembled by
# collect-live-shared-throughput.sh, as a file or on stdin. It records each
# throughput probe's OUTCOME, because `az ... throughput show` exits nonzero
# when there is no offer:
#
#   {
#     "database": {
#       "name": "meatgeek-v2-dev-shared-db",
#       "offerProbe": {
#         "queryOk": true,     // the probe reached a definite answer; false => FATAL
#         "offerFound": true,  // a database-level offer exists; false => VIOLATION
#         "document": { ... }  // when offerFound: .resource.throughput must match
#       }
#     },
#     "containers": [
#       {
#         "name": "temperatures",
#         "throughputProbe": {
#           "queryOk": true,     // false => FATAL
#           "offerFound": false  // true => VIOLATION (a dedicated offer)
#         },
#         "definition": { ... }  // `az cosmosdb sql container show`
#       },
#       ... exactly the seven: cooks, users, recipes, temperatures, devices,
#           temperature-rollups, leases
#     ]
#   }
#
#   queryOk=true, offerFound=false means the probe failed with "offer not
#   found"; any other failure is queryOk=false. A leftover sourceDefinition (the
#   retired source-parity input) is ignored.
#
# Prints names, field names, fixed reasons, RU/s numbers and partition paths:
# no credentials (local auth is off on the account).
#
# Portability: plain POSIX sh, identical under macOS bash 3.2, bash 5 and dash
# (no arrays: containers are iterated by value from a fixed list).
#
# Exit codes:
#   0  all three assertions ran and passed.
#   3  an assertion ran and failed: a real defect in the database.
#   1  an assertion could not run: no jq, bad or empty input, the wrong shape
#      or container set, a probe that did not run.
#
# Usage:
#   assert-live-shared-throughput.sh [--expected-throughput 400] \
#       [--database-name <name>] <bundle.json>
#   assert-live-shared-throughput.sh --expected-throughput 400 -   # explicit stdin
set -u
# pipefail only where the shell has it (dash does not); every pipeline starts
# with printf, so correctness does not depend on it.
if (set -o pipefail) 2>/dev/null; then set -o pipefail; fi

PROG="assert-live-shared-throughput"

# Exit codes, spelled out once.
EX_VIOLATION=3
EX_OP=1

# The seven containers, iterated by value. A bundle without exactly these is
# malformed. temperature-rollups and leases are the chart read model.
EXPECTED_CONTAINERS="cooks users recipes temperatures devices temperature-rollups leases"
# The container whose create-only partition key this gate checks, and its path.
TEMPERATURES="temperatures"
DEVICEID_PATH="/deviceId"

die() { echo "${PROG}: FATAL: $*" >&2; exit "${EX_OP}"; }   # fail-closed (operational)

usage() {
  echo "usage: ${PROG}.sh [--expected-throughput <ru>] [--database-name <name>] <bundle.json|->" >&2
  echo "       consumes ONE 'read-back bundle' JSON (file or stdin) assembled from the live az read-backs" >&2
}

command -v jq >/dev/null 2>&1 || die "jq is required but not on PATH"

# --- 1. Arguments -----------------------------------------------------------
EXPECTED_THROUGHPUT="400"
DATABASE_NAME=""
INPUT=""
have_input=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --expected-throughput)
      [ "$#" -ge 2 ] || { usage; die "--expected-throughput requires a value"; }
      EXPECTED_THROUGHPUT="$2"; shift 2 ;;
    --expected-throughput=*)
      EXPECTED_THROUGHPUT="${1#--expected-throughput=}"; shift ;;
    --database-name)
      [ "$#" -ge 2 ] || { usage; die "--database-name requires a value"; }
      DATABASE_NAME="$2"; shift 2 ;;
    --database-name=*)
      DATABASE_NAME="${1#--database-name=}"; shift ;;
    -h|--help)
      usage
      exit "${EX_OP}" ;;   # fail-closed: help is not a passing assertion
    -)
      [ "${have_input}" -eq 0 ] || { usage; die "more than one input document given"; }
      have_input=1; INPUT=""; shift ;;
    -*)
      usage; die "unknown option: $1" ;;
    *)
      [ "${have_input}" -eq 0 ] || { usage; die "more than one input document given"; }
      have_input=1; INPUT="$1"; shift ;;
  esac
done

# The expected throughput must be a positive integer, or there is nothing to
# compare against.
case "${EXPECTED_THROUGHPUT}" in
  ''|*[!0-9]*) usage; die "--expected-throughput must be a positive integer (got '${EXPECTED_THROUGHPUT}')" ;;
esac
[ "${EXPECTED_THROUGHPUT}" -gt 0 ] || { usage; die "--expected-throughput must be greater than zero"; }

# --- 2. Load the bundle -----------------------------------------------------
SRC=""
JSON=""
if [ "${have_input}" -eq 1 ] && [ -n "${INPUT}" ]; then
  SRC="${INPUT}"
  [ -f "${INPUT}" ] || die "input not found: ${INPUT}"
  [ -r "${INPUT}" ] || die "input not readable: ${INPUT}"
  JSON="$(cat "${INPUT}")" || die "could not read input: ${INPUT}"
else
  SRC="stdin"
  JSON="$(cat)" || die "could not read the read-back bundle from stdin"
fi

# An empty read is a failed assembly step, not "nothing wrong".
[ -n "${JSON}" ] || die "no input (empty ${SRC}) — an unreadable read-back bundle is NOT a healthy destination; refusing to report PASS on assertions that never ran"

printf '%s\n' "${JSON}" | jq -e . >/dev/null 2>&1 || \
  die "input is not valid JSON (${SRC}) — refusing to report PASS on a bundle that could not be parsed"

# jqp <filter>: the jq result, or __PROBE_ERROR__ if jq failed, so a jq error is
# fatal rather than an empty value.
jqp() {
  printf '%s\n' "${JSON}" | jq -r "$1" 2>/dev/null || printf '%s\n' '__PROBE_ERROR__'
}

# jqpc <filter> — like jqp but compact JSON (-c), for extracting sub-documents.
jqpc() {
  printf '%s\n' "${JSON}" | jq -c "$1" 2>/dev/null || printf '%s\n' '__PROBE_ERROR__'
}

# --- 2b. Fail-closed structural validation ----------------------------------
top_type="$(jqp 'type')"
[ "${top_type}" = "__PROBE_ERROR__" ] && die "the top-level type probe failed on ${SRC} — refusing to inspect a bundle whose structure could not be validated"
[ "${top_type}" = "object" ] || die "unexpected bundle shape (${SRC}): top-level is '${top_type}', expected a JSON object"

db_type="$(jqp '(.database | type) // "null"')"
[ "${db_type}" = "__PROBE_ERROR__" ] && die "the .database probe failed on ${SRC}"
[ "${db_type}" = "object" ] || die "the bundle (${SRC}) has no '.database' object (got '${db_type}') — cannot assert the database-level offer. Fail-closed"

dbprobe_type="$(jqp '(.database.offerProbe | type) // "null"')"
[ "${dbprobe_type}" = "__PROBE_ERROR__" ] && die "the .database.offerProbe probe failed on ${SRC}"
[ "${dbprobe_type}" = "object" ] || die "the bundle (${SRC}) has no '.database.offerProbe' object (got '${dbprobe_type}') — the database offer outcome is the assertion; it must be represented. Fail-closed"

containers_type="$(jqp '(.containers | type) // "null"')"
[ "${containers_type}" = "__PROBE_ERROR__" ] && die "the .containers probe failed on ${SRC}"
[ "${containers_type}" = "array" ] || die "the bundle (${SRC}) has no '.containers' array (got '${containers_type}'). Fail-closed"

# Exactly the seven names, no more, no fewer, no duplicates: an omitted container
# would never be asserted.
got_names="$(jqpc '[ .containers[]? | .name ] | sort')"
case "${got_names}" in *__PROBE_ERROR__*) die "the container-name probe failed on ${SRC}" ;; esac
want_names="$(printf '%s\n' "${EXPECTED_CONTAINERS}" | tr ' ' '\n' | jq -R . | jq -c -s 'sort' 2>/dev/null || printf '%s\n' '__PROBE_ERROR__')"
case "${want_names}" in *__PROBE_ERROR__*) die "internal error building the expected container-name set — refusing to compare against nothing" ;; esac
[ "${got_names}" = "${want_names}" ] || \
  die "the bundle (${SRC}) does not carry EXACTLY the seven expected destination containers. expected=${want_names} got=${got_names} — a bundle missing/duplicating a container cannot be asserted (an omitted container would silently skip its offer/partition checks). Fail-closed"

# Every container entry: a string name, a throughputProbe object, a definition
# object.
malformed="$(jqp '
  [ .containers[]
    | if type != "object" then 1
      elif ((.name | type) != "string") then 1
      elif ((.throughputProbe | type) != "object") then 1
      elif ((.throughputProbe.queryOk | type) != "boolean") then 1
      elif ((.throughputProbe.offerFound | type) != "boolean") then 1
      elif ((.definition | type) != "object") then 1
      else empty end
  ] | length
')"
case "${malformed}" in
  ''|*[!0-9]*) die "the container-shape probe failed on ${SRC} — refusing to report PASS on a bundle whose entries could not be validated" ;;
esac
[ "${malformed}" -eq 0 ] || \
  die "${malformed} container entr(y/ies) in ${SRC} are malformed (not an object with a string name, a throughputProbe{queryOk:bool,offerFound:bool}, and a definition object). Fail-closed"

# Booleans are read with an explicit type test, never jq `//`: `false // x`
# yields x, which would misread the healthy offerFound=false.
db_query_ok="$(jqp '.database.offerProbe | if (.queryOk | type) == "boolean" then (.queryOk | tostring) else "__BAD__" end')"
[ "${db_query_ok}" = "__PROBE_ERROR__" ] && die "the database queryOk probe failed on ${SRC}"
[ "${db_query_ok}" = "__BAD__" ] && die "the bundle (${SRC}) '.database.offerProbe.queryOk' is missing or not a boolean — the database offer outcome cannot be classified. Fail-closed"
db_offer_found="$(jqp '.database.offerProbe | if (.offerFound | type) == "boolean" then (.offerFound | tostring) else "__BAD__" end')"
[ "${db_offer_found}" = "__PROBE_ERROR__" ] && die "the database offerFound probe failed on ${SRC}"
[ "${db_offer_found}" = "__BAD__" ] && die "the bundle (${SRC}) '.database.offerProbe.offerFound' is missing or not a boolean. Fail-closed"

db_name="$(jqp '(.database.name // "") | tostring')"
[ "${db_name}" = "__PROBE_ERROR__" ] && die "the database-name probe failed on ${SRC}"

echo "${PROG}: asserting the LIVE MG-53 destination shared-throughput database (bundle=${SRC})"
[ -n "${db_name}" ] && echo "${PROG}: destination database name (from bundle): ${db_name}"
echo "${PROG}: expected database-level offer: ${EXPECTED_THROUGHPUT} RU/s (manual); expected containers: ${EXPECTED_CONTAINERS}"
echo

# Optional: the database name against the caller's expectation (--database-name).
if [ -n "${DATABASE_NAME}" ]; then
  [ "${db_name}" = "${DATABASE_NAME}" ] || \
    die "the bundle's database name ('${db_name}') does not equal the expected --database-name ('${DATABASE_NAME}') — this bundle is not describing the database this run intended to assert. Fail-closed"
fi

# --- verdict accounting -----------------------------------------------------
violations=0
# Each marker is set only on a recognised verdict; PASS needs all three and zero
# violations.
ran_db_offer=0
ran_container_offers=0
ran_partition_key=0

# report <subject> <reason>: a name and a fixed reason.
report() {
  echo "  ✗ VIOLATION [${1}]" >&2
  echo "        reason: ${2}" >&2
  violations=$((violations + 1))
}

# --- 3. Assertion (a): the database-level offer at EXPECTED_THROUGHPUT RU/s ---
# The probe must have run; "could not tell" is never "it exists".
[ "${db_query_ok}" = "true" ] || \
  die "the database-level offer probe did not run to a definite answer (queryOk=false) — this is an operational failure (auth/network/throttle/wrong name), NOT an absent offer. Fail-closed"

if [ "${db_offer_found}" = "true" ]; then
  # An offer exists: it must be manual and exactly EXPECTED_THROUGHPUT.
  db_autoscale="$(jqp '((.database.offerProbe.document.resource.autoscaleSettings // null) != null) | tostring')"
  [ "${db_autoscale}" = "__PROBE_ERROR__" ] && die "the database autoscale probe failed on ${SRC}"
  db_ru="$(jqp '(.database.offerProbe.document.resource.throughput // null) | if type == "number" then tostring else "__BAD__" end')"
  [ "${db_ru}" = "__PROBE_ERROR__" ] && die "the database throughput probe failed on ${SRC}"
  if [ "${db_autoscale}" = "true" ]; then
    report "database-offer" "the destination database carries an AUTOSCALE offer, not the intended MANUAL ${EXPECTED_THROUGHPUT} RU/s shared offer. MG-53 provisions a single manual database-level offer; an autoscale offer is a different provisioning shape and is not what the code intends"
  elif [ "${db_ru}" = "__BAD__" ]; then
    die "the database offer exists but its '.resource.throughput' is missing or not a number in ${SRC} — cannot assert the RU/s. Fail-closed"
  elif [ "${db_ru}" != "${EXPECTED_THROUGHPUT}" ]; then
    report "database-offer" "the destination database-level offer is ${db_ru} RU/s, not the expected ${EXPECTED_THROUGHPUT} RU/s"
  else
    echo "  · database-offer: a manual database-level offer exists at ${db_ru} RU/s (expected ${EXPECTED_THROUGHPUT}) — shared throughput is configured at the DATABASE level"
  fi
else
  # The probe ran and found no database-level offer: each container then gets its
  # own.
  report "database-offer" "NO database-level shared-throughput offer exists on the destination database. Without a database-level offer, Cosmos gives each container its own 400 RU/s minimum offer (~2000 RU/s total) instead of the single shared ${EXPECTED_THROUGHPUT} RU/s the code intends — this is exactly the defect MG-53 exists to correct"
fi
ran_db_offer=1

# --- 4. Assertion (b): NO destination container holds a dedicated offer -------
# Each probe must have run; an offer is a violation.
for name in ${EXPECTED_CONTAINERS}; do
  # Explicit type tests, not `//` (see above). Exactly one entry per name.
  c_query_ok="$(printf '%s\n' "${JSON}" | jq -r --arg n "${name}" '
    [ .containers[] | select(.name == $n) ] as $m
    | if ($m | length) != 1 then "__BAD__"
      elif ($m[0].throughputProbe.queryOk | type) != "boolean" then "__BAD__"
      else ($m[0].throughputProbe.queryOk | tostring) end' 2>/dev/null || printf '%s\n' '__PROBE_ERROR__')"
  case "${c_query_ok}" in
    __PROBE_ERROR__|__BAD__) die "the throughput-probe outcome for container '${name}' could not be read from ${SRC} — refusing to report PASS on a per-container offer check that did not run" ;;
  esac
  c_offer_found="$(printf '%s\n' "${JSON}" | jq -r --arg n "${name}" '
    [ .containers[] | select(.name == $n) ] as $m
    | if ($m | length) != 1 then "__BAD__"
      elif ($m[0].throughputProbe.offerFound | type) != "boolean" then "__BAD__"
      else ($m[0].throughputProbe.offerFound | tostring) end' 2>/dev/null || printf '%s\n' '__PROBE_ERROR__')"
  case "${c_offer_found}" in
    __PROBE_ERROR__|__BAD__) die "the offerFound outcome for container '${name}' could not be read from ${SRC}" ;;
  esac

  [ "${c_query_ok}" = "true" ] || \
    die "the dedicated-offer probe for container '${name}' did not run to a definite answer (queryOk=false) — an unreadable probe is an operational failure, NEVER a pass. Fail-closed"

  if [ "${c_offer_found}" = "true" ]; then
    report "container-offer:${name}" "the destination container '${name}' holds its OWN dedicated throughput offer. In a shared-throughput database every container must draw on the single database-level offer and carry NONE of its own; a dedicated offer here means the container was created without sharing (or with a stray offer) and the destination is over-provisioned"
  else
    echo "  · container-offer:${name}: no dedicated offer (draws on the shared database-level offer)"
  fi
done
ran_container_offers=1

# --- 5. Assertion (c): temperatures partitions on /deviceId ------------------
temp_pk="$(printf '%s\n' "${JSON}" | jq -c --arg n "${TEMPERATURES}" '
  (.containers[] | select(.name == $n) | .definition.resource.partitionKey.paths) // null' 2>/dev/null || printf '%s\n' '__PROBE_ERROR__')"
case "${temp_pk}" in
  __PROBE_ERROR__) die "the temperatures partition-key probe failed on ${SRC} — refusing to report PASS on the create-only partition key without reading it" ;;
esac
want_pk="$(printf '%s\n' "${DEVICEID_PATH}" | jq -R . | jq -c -s '.' 2>/dev/null || printf '%s\n' '__PROBE_ERROR__')"
case "${want_pk}" in *__PROBE_ERROR__*) die "internal error building the expected partition-key path set" ;; esac
if [ "${temp_pk}" = "null" ]; then
  die "the destination temperatures container definition carries no partition key paths in ${SRC} — a container-show read-back always does; this bundle is malformed. Fail-closed"
elif [ "${temp_pk}" = "${want_pk}" ]; then
  echo "  · partition-key:${TEMPERATURES}: on ${DEVICEID_PATH} (matches the IoT Hub endpoint's partition_key_name)"
else
  report "partition-key:${TEMPERATURES}" "the destination temperatures container partitions on ${temp_pk}, NOT ${want_pk}. This must match the IoT Hub Cosmos routing endpoint's partition_key_name = \"deviceId\" (MG-73), and a container's partition key path is CREATE-ONLY — an unrepairable mis-partition of an authentication-anchored trust boundary. The container must be rebuilt on ${DEVICEID_PATH}"
fi
ran_partition_key=1

# --- 6. Verdict -------------------------------------------------------------
# PASS needs all three ran_* markers and zero violations; operational failures
# already exited 1.
echo
if [ "${ran_db_offer}" -ne 1 ] || [ "${ran_container_offers}" -ne 1 ] || [ "${ran_partition_key}" -ne 1 ]; then
  die "not all three assertions provably ran (db_offer=${ran_db_offer} container_offers=${ran_container_offers} partition_key=${ran_partition_key}) — refusing to report a verdict on an incomplete assertion. This is a bug in this gate, and it fails closed by design"
fi

if [ "${violations}" -ne 0 ]; then
  echo "${PROG}: FAILED — ${violations} destination violation(s) named above. The MG-53 destination is NOT valid: fix the named defect(s) and re-run this gate. (A container's partition key path is create-only; a mis-partitioned temperatures container must be rebuilt, not edited.)" >&2
  exit "${EX_VIOLATION}"
fi

echo "${PROG}: PASS — a manual ${EXPECTED_THROUGHPUT} RU/s database-level offer exists, no destination container holds a dedicated offer, and temperatures is on ${DEVICEID_PATH}."
exit 0
