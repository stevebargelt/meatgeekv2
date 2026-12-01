#!/usr/bin/env bash
#
# run-collect-live-shared-throughput-fixtures.sh: fixtures for
# collect-live-shared-throughput.sh, end to end into the real gate.
#
# Replaces az (AZ_BIN) with a fake that returns canned read-backs taken from the
# committed clean bundle, runs the collector, pipes its bundle into
# assert-live-shared-throughput.sh, and checks both results. A clean collection
# must pass; one changed read-back (a container offer, no database offer, a
# temperatures key off /deviceId, an auth error, a target-not-found error, an
# unreadable container-show) must flip the outcome. The fake answers only for
# the destination database, so a collector reading anything else fails.
#
# Every case runs under bash and sh; the per-shell counts must match and reach
# the floor.
#
# Exit 0 iff every case behaves as expected under every shell AND the counts hold.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
COLLECTOR="${HERE}/../collect-live-shared-throughput.sh"
GATE="${HERE}/../assert-live-shared-throughput.sh"
PRESENT="${HERE}/shared-throughput-db-offer-present.json"

[ -f "${COLLECTOR}" ] || { echo "FATAL: collector not found: ${COLLECTOR}" >&2; exit 2; }
[ -f "${GATE}" ]      || { echo "FATAL: gate not found: ${GATE}" >&2; exit 2; }
[ -f "${PRESENT}" ]   || { echo "FATAL: clean bundle fixture not found: ${PRESENT}" >&2; exit 2; }
command -v jq >/dev/null 2>&1 || { echo "FATAL: jq is required by this harness (and by the collector)" >&2; exit 2; }

EX_PASS=0
EX_OP=1
EX_VIOLATION=3

DEST_DB="meatgeek-v2-dev-shared-db"
ACCOUNT="meatgeekv2devcosmos"
RG="meatgeek-v2-dev-rg"
CONTAINERS="cooks users recipes temperatures devices temperature-rollups leases"

# Each scenario adds two checks per shell (collector exit and gate verdict, or
# collector exit and empty stdout). Raise it whenever a case is added.
MIN_CHECKS_PER_SHELL=18

SHELL_BINS=""
for cand in bash sh; do
  p="$(command -v "${cand}" 2>/dev/null || true)"
  [ -n "${p}" ] && SHELL_BINS="${SHELL_BINS} ${p}"
done
[ -n "${SHELL_BINS}" ] || { echo "FATAL: no shell found to run the collector under" >&2; exit 2; }

WORK="$(mktemp -d)" || { echo "FATAL: mktemp -d failed" >&2; exit 2; }
trap 'rm -rf "${WORK}"' EXIT HUP INT TERM

# --- The fake `az` ----------------------------------------------------------
# Driven by $FAKE_AZ_DIR: for a computed <key>, <key>.rc sets the exit code
# (with <key>.err on stderr); else <key>.out is printed with exit 0; else it
# exits nonzero, so an unstaged probe cannot look healthy.
FAKE_AZ="${WORK}/fake-az"
cat > "${FAKE_AZ}" <<'FAKEAZ'
#!/usr/bin/env bash
set -u
RESOURCE=""; ACTION=""; NAME=""; DBNAME=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    database)  RESOURCE="database" ;;
    container) RESOURCE="container" ;;
    throughput) ACTION="throughput" ;;
    show)      [ -z "${ACTION}" ] && ACTION="show" ;;
    --name)          NAME="$2"; shift ;;
    --database-name) DBNAME="$2"; shift ;;
    *) : ;;
  esac
  shift
done
key=""
if [ "${RESOURCE}" = "database" ] && [ "${ACTION}" = "throughput" ]; then
  key="db-throughput"
elif [ "${RESOURCE}" = "container" ] && [ "${ACTION}" = "throughput" ]; then
  key="container-tp-${NAME}"
elif [ "${RESOURCE}" = "container" ] && [ "${ACTION}" = "show" ]; then
  if [ "${DBNAME}" != "${FAKE_DEST_DB}" ]; then
    echo "fake-az: container show against unexpected database '${DBNAME}' — only the destination may be read" >&2
    exit 92
  fi
  key="container-show-dst-${NAME}"
fi
[ -n "${key}" ] || { echo "fake-az: could not classify: RESOURCE=${RESOURCE} ACTION=${ACTION}" >&2; exit 90; }
base="${FAKE_AZ_DIR}/${key}"
if [ -f "${base}.rc" ]; then
  [ -f "${base}.err" ] && cat "${base}.err" >&2
  exit "$(cat "${base}.rc")"
elif [ -f "${base}.out" ]; then
  cat "${base}.out"
  exit 0
else
  echo "fake-az: no canned response for key '${key}'" >&2
  exit 91
fi
FAKEAZ
chmod +x "${FAKE_AZ}"

# stage_clean <dir>: the healthy read-backs from the committed clean bundle (offer
# at 400, no container offers, each container's definition).
stage_clean() {
  sc_dir="$1"
  mkdir -p "${sc_dir}"
  jq -c '.database.offerProbe.document' "${PRESENT}" > "${sc_dir}/db-throughput.out"
  for c in ${CONTAINERS}; do
    # No dedicated offer: throughput-show exits nonzero with a not-found marker.
    printf '%s\n' '3' > "${sc_dir}/container-tp-${c}.rc"
    printf '%s\n' '(NotFound) Entity with the specified id does not exist in the system.' > "${sc_dir}/container-tp-${c}.err"
    jq -c --arg n "${c}" '(.containers[] | select(.name==$n) | .definition)' "${PRESENT}" > "${sc_dir}/container-show-dst-${c}.out"
  done
}

failures=0
shells_run=0
counts=""

# run_scenario <shell> <scenario-dir> <expected-collector-rc> <expected-gate-rc> <label>
# Runs the collector with the fake az; if it succeeded, pipes the bundle into the
# gate and checks the verdict.
run_scenario() {
  rs_shell="$1"; rs_dir="$2"; rs_exp_coll="$3"; rs_exp_gate="$4"; rs_label="$5"
  rs_bundle="${WORK}/bundle.json"
  rs_cerr="${WORK}/collector.err"
  FAKE_AZ_DIR="${rs_dir}" FAKE_DEST_DB="${DEST_DB}" AZ_BIN="${FAKE_AZ}" \
    "${rs_shell}" "${COLLECTOR}" \
      --account-name "${ACCOUNT}" --resource-group "${RG}" \
      --database-name "${DEST_DB}" \
      --containers "${CONTAINERS}" >"${rs_bundle}" 2>"${rs_cerr}"
  rs_coll_rc=$?

  if [ "${rs_coll_rc}" -eq "${rs_exp_coll}" ]; then
    echo "  ✓ ${rs_label}: collector exit ${rs_coll_rc} as expected"
  else
    echo "  ✗ ${rs_label}: collector expected exit ${rs_exp_coll}, got ${rs_coll_rc}" >&2
    sed 's/^/      /' "${rs_cerr}" >&2
    failures=$((failures + 1))
  fi

  if [ "${rs_exp_coll}" -ne 0 ]; then
    # A collector that failed must have written nothing to stdout.
    if [ ! -s "${rs_bundle}" ]; then
      echo "  ✓ ${rs_label}: no bundle written to stdout on the fail-closed path"
    else
      echo "  ✗ ${rs_label}: collector failed (exit ${rs_coll_rc}) but still wrote a bundle to stdout" >&2
      failures=$((failures + 1))
    fi
    return
  fi

  # Collector succeeded — feed the assembled bundle to the real gate.
  "${rs_shell}" "${GATE}" --expected-throughput 400 --database-name "${DEST_DB}" "${rs_bundle}" \
    >"${WORK}/gate.out" 2>&1
  rs_gate_rc=$?
  if [ "${rs_gate_rc}" -eq "${rs_exp_gate}" ]; then
    echo "  ✓ ${rs_label}: gate verdict exit ${rs_gate_rc} as expected"
  else
    echo "  ✗ ${rs_label}: gate expected exit ${rs_exp_gate}, got ${rs_gate_rc}" >&2
    if [ "${rs_exp_gate}" -ne 0 ] && [ "${rs_gate_rc}" -eq 0 ]; then
      echo "      FAIL-OPEN: the gate PASSED a destination it must reject." >&2
    fi
    sed 's/^/      /' "${WORK}/gate.out" >&2
    failures=$((failures + 1))
  fi
}

# --- Scenario dirs ----------------------------------------------------------
CLEAN="${WORK}/clean"
stage_clean "${CLEAN}"

# A container with its own offer: the gate rejects (3).
DEDICATED="${WORK}/dedicated"
stage_clean "${DEDICATED}"
rm -f "${DEDICATED}/container-tp-recipes.rc" "${DEDICATED}/container-tp-recipes.err"
jq -n '{id:"recipes", resource:{throughput:400, minimumThroughput:"400"}}' > "${DEDICATED}/container-tp-recipes.out"

# Each read-model container with its own offer: a violation, as for recipes.
ROLLUPS_DEDICATED="${WORK}/rollups-dedicated"
stage_clean "${ROLLUPS_DEDICATED}"
rm -f "${ROLLUPS_DEDICATED}/container-tp-temperature-rollups.rc" "${ROLLUPS_DEDICATED}/container-tp-temperature-rollups.err"
jq -n '{id:"temperature-rollups", resource:{throughput:400, minimumThroughput:"400"}}' > "${ROLLUPS_DEDICATED}/container-tp-temperature-rollups.out"

LEASES_DEDICATED="${WORK}/leases-dedicated"
stage_clean "${LEASES_DEDICATED}"
rm -f "${LEASES_DEDICATED}/container-tp-leases.rc" "${LEASES_DEDICATED}/container-tp-leases.err"
jq -n '{id:"leases", resource:{throughput:400, minimumThroughput:"400"}}' > "${LEASES_DEDICATED}/container-tp-leases.out"

# No database offer: 3.
DB_ABSENT="${WORK}/db-absent"
stage_clean "${DB_ABSENT}"
rm -f "${DB_ABSENT}/db-throughput.out"
printf '%s\n' '3' > "${DB_ABSENT}/db-throughput.rc"
printf '%s\n' '(NotFound) Entity with the specified id does not exist in the system.' > "${DB_ABSENT}/db-throughput.err"

# temperatures off /deviceId: 3.
MISPART="${WORK}/mispartitioned"
stage_clean "${MISPART}"
jq -c '.resource.partitionKey.paths = ["/id"]' "${MISPART}/container-show-dst-temperatures.out" \
  > "${MISPART}/container-show-dst-temperatures.tmp" \
  && mv "${MISPART}/container-show-dst-temperatures.tmp" "${MISPART}/container-show-dst-temperatures.out"

# An unrecognised failure (auth) is queryOk=false, never "no offer": the gate
# fails (1).
DB_AUTH="${WORK}/db-auth"
stage_clean "${DB_AUTH}"
rm -f "${DB_AUTH}/db-throughput.out"
printf '%s\n' '1' > "${DB_AUTH}/db-throughput.rc"
printf '%s\n' "ERROR: Please run 'az login' to setup account." > "${DB_AUTH}/db-throughput.err"

# A container probe whose error says the TARGET is absent (ResourceNotFound):
# queryOk=false, not offerFound=false, so the gate fails (1) instead of passing a
# container it never probed.
CONTAINER_TARGET_NOTFOUND="${WORK}/container-target-notfound"
stage_clean "${CONTAINER_TARGET_NOTFOUND}"
rm -f "${CONTAINER_TARGET_NOTFOUND}/container-tp-recipes.rc" "${CONTAINER_TARGET_NOTFOUND}/container-tp-recipes.err"
printf '%s\n' '3' > "${CONTAINER_TARGET_NOTFOUND}/container-tp-recipes.rc"
printf '%s\n' "ERROR: (ResourceNotFound) The Resource 'Microsoft.DocumentDB/databaseAccounts/meatgeekv2devcosmos' under resource group 'meatgeek-v2-dev-rg' was not found." > "${CONTAINER_TARGET_NOTFOUND}/container-tp-recipes.err"

# An unreadable container-show: the collector exits 1 and writes nothing.
DEF_UNREADABLE="${WORK}/def-unreadable"
stage_clean "${DEF_UNREADABLE}"
rm -f "${DEF_UNREADABLE}/container-show-dst-users.out"
printf '%s\n' '1' > "${DEF_UNREADABLE}/container-show-dst-users.rc"
printf '%s\n' 'ERROR: request failed: connection reset by peer' > "${DEF_UNREADABLE}/container-show-dst-users.err"

# --- Run every scenario under every shell -----------------------------------
for shell_bin in ${SHELL_BINS}; do
  echo "== collector fixtures under ${shell_bin} =="
  # Redirect to a file, not `| tee`, so $failures survives.
  run_out="${WORK}/run.out.${shells_run}"
  {
    run_scenario "${shell_bin}" "${CLEAN}"          0 "${EX_PASS}"      "[clean] healthy destination -> gate PASS"
    run_scenario "${shell_bin}" "${DEDICATED}"      0 "${EX_VIOLATION}" "[violation] recipes holds a dedicated offer -> gate VIOLATION"
    run_scenario "${shell_bin}" "${ROLLUPS_DEDICATED}" 0 "${EX_VIOLATION}" "[violation] temperature-rollups holds a dedicated offer -> gate VIOLATION"
    run_scenario "${shell_bin}" "${LEASES_DEDICATED}"  0 "${EX_VIOLATION}" "[violation] leases holds a dedicated offer -> gate VIOLATION"
    run_scenario "${shell_bin}" "${DB_ABSENT}"      0 "${EX_VIOLATION}" "[violation] no database-level offer -> gate VIOLATION"
    run_scenario "${shell_bin}" "${MISPART}"        0 "${EX_VIOLATION}" "[violation] temperatures partitioned on /id, not /deviceId -> gate VIOLATION"
    run_scenario "${shell_bin}" "${DB_AUTH}"        0 "${EX_OP}"        "[fail-closed] db offer probe auth error -> queryOk=false -> gate exit 1"
    run_scenario "${shell_bin}" "${CONTAINER_TARGET_NOTFOUND}" 0 "${EX_OP}" "[fail-closed] container probe hits ARM ResourceNotFound (wrong target) -> queryOk=false -> gate exit 1, NOT a false PASS"
    run_scenario "${shell_bin}" "${DEF_UNREADABLE}" "${EX_OP}" 0        "[fail-closed] unreadable container-show -> collector dies, no bundle"
  } > "${run_out}" 2>&1
  cat "${run_out}"
  this_checks="$(grep -c '  ✓ ' "${run_out}" 2>/dev/null || true)"
  this_fail="$(grep -c '  ✗ ' "${run_out}" 2>/dev/null || true)"
  echo "  -- ${shell_bin}: ${this_checks} checks passed, ${this_fail} failed"
  if [ "${this_checks}" -lt "${MIN_CHECKS_PER_SHELL}" ]; then
    echo "  ✗ ${shell_bin}: ran ${this_checks} checks, fewer than the floor ${MIN_CHECKS_PER_SHELL}" >&2
    failures=$((failures + 1))
  fi
  counts="${counts} ${shell_bin}=${this_checks}"
  shells_run=$((shells_run + 1))
done

echo
echo "run-collect-live-shared-throughput-fixtures: shells_run=${shells_run}, per-shell checks:${counts}"
if [ "${failures}" -ne 0 ]; then
  echo "run-collect-live-shared-throughput-fixtures: ${failures} failure(s)." >&2
  exit 1
fi
echo "run-collect-live-shared-throughput-fixtures: all scenarios behaved as expected under every shell."
exit 0
