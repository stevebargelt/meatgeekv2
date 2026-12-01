#!/usr/bin/env bash
#
# collect-live-shared-throughput.sh: the live half of the shared-throughput
# check. Runs the `az cosmosdb sql ...` read-backs and writes the one bundle
# assert-live-shared-throughput.sh reads (see that file for the shape). The
# apply job pipes it straight into the gate.
#
# The seam is deliberate: the gate is a pure function of the bundle (no az, no
# credentials), so its fixtures run credential-less in CI; this script holds all
# the Azure calls, and its own fixtures replace az through AZ_BIN.
#
# Collects:
#   (a) the database offer (`az cosmosdb sql database throughput show`);
#   (b) each container's offer (`... container throughput show`);
#   (c) each container's definition (`... container show`), which must succeed.
# A missing offer makes `throughput show` exit nonzero, so the outcome is
# recorded as queryOk/offerFound. offerFound=false requires an offer-absence
# marker in stderr AND no target-absence marker (ResourceNotFound,
# ResourceGroupNotFound, "could not be found"): a probe aimed at the wrong
# account or group must not read as "shares the offer". Any other failure, or an
# exit-0 database probe without a numeric `.resource.throughput`, is
# queryOk=false, which the gate fails on.
#
# Writes only the bundle to stdout (schema and RU/s, no credentials); progress
# goes to stderr.
#
# Portability: plain POSIX sh, identical under macOS bash 3.2, bash 5 and dash.
#
# Exit codes:
#   0  the bundle was written. Not a verdict: the gate decides.
#   1  could not collect: a missing argument, no jq, an unreadable
#      container-show, a bundle that could not be built. Nothing on stdout.
#
# Usage:
#   collect-live-shared-throughput.sh \
#       --account-name <cosmos-account> --resource-group <rg> \
#       --database-name <destination-db> \
#       [--containers "cooks users recipes temperatures devices temperature-rollups leases"]
#   AZ_BIN=/path/to/fake-az collect-live-shared-throughput.sh ...   # testing seam
set -u

PROG="collect-live-shared-throughput"

EX_OP=1

# The az binary; the fixtures replace it with a fake.
AZ_BIN="${AZ_BIN:-az}"

# The seven containers, iterated by value; the same set the gate requires.
DEFAULT_CONTAINERS="cooks users recipes temperatures devices temperature-rollups leases"

die() { echo "${PROG}: FATAL: $*" >&2; exit "${EX_OP}"; }

usage() {
  echo "usage: ${PROG}.sh --account-name <acct> --resource-group <rg> --database-name <dest-db> [--containers \"<names>\"]" >&2
}

command -v jq >/dev/null 2>&1 || die "jq is required but not on PATH"

# --- 1. Arguments -----------------------------------------------------------
ACCOUNT_NAME=""
RESOURCE_GROUP=""
DATABASE_NAME=""
CONTAINERS="${DEFAULT_CONTAINERS}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --account-name)         [ "$#" -ge 2 ] || { usage; die "--account-name requires a value"; };         ACCOUNT_NAME="$2"; shift 2 ;;
    --account-name=*)       ACCOUNT_NAME="${1#--account-name=}"; shift ;;
    --resource-group)       [ "$#" -ge 2 ] || { usage; die "--resource-group requires a value"; };        RESOURCE_GROUP="$2"; shift 2 ;;
    --resource-group=*)     RESOURCE_GROUP="${1#--resource-group=}"; shift ;;
    --database-name)        [ "$#" -ge 2 ] || { usage; die "--database-name requires a value"; };          DATABASE_NAME="$2"; shift 2 ;;
    --database-name=*)      DATABASE_NAME="${1#--database-name=}"; shift ;;
    --containers)           [ "$#" -ge 2 ] || { usage; die "--containers requires a value"; };             CONTAINERS="$2"; shift 2 ;;
    --containers=*)         CONTAINERS="${1#--containers=}"; shift ;;
    -h|--help)              usage; exit "${EX_OP}" ;;
    *)                      usage; die "unknown or unexpected argument: $1" ;;
  esac
done

[ -n "${ACCOUNT_NAME}" ]         || { usage; die "--account-name is required and must be non-empty — refusing to collect against an unresolved account"; }
[ -n "${RESOURCE_GROUP}" ]       || { usage; die "--resource-group is required and must be non-empty"; }
[ -n "${DATABASE_NAME}" ]        || { usage; die "--database-name (the destination database) is required and must be non-empty"; }
[ -n "${CONTAINERS}" ]           || { usage; die "--containers must be non-empty"; }

command -v "${AZ_BIN}" >/dev/null 2>&1 || die "the az CLI ('${AZ_BIN}') is not on PATH — a collector that cannot read Azure cannot assemble a bundle. Fail-closed"

WORK="$(mktemp -d 2>/dev/null)" || die "could not create a temp working dir"
trap 'rm -rf "${WORK}"' EXIT INT TERM

echo "${PROG}: collecting the LIVE MG-53 destination read-backs (account=${ACCOUNT_NAME} rg=${RESOURCE_GROUP} dest-db=${DATABASE_NAME})" >&2

# target_absent_marker <stderr-file>: 0 when az could not resolve the TARGET
# (account, resource group, subscription, resource): the probe looked in the
# wrong place.
target_absent_marker() {
  grep -iE 'resourcenotfound|resource not found|resourcegroupnotfound|subscriptionnotfound|databaseaccountnotfound|the resource .* was not found|resource group .* (could not be found|not found|was not found)|could not be found' "$1" >/dev/null 2>&1
}

# offer_absent_marker <stderr-file>: 0 when the throughput OFFER does not exist
# (the data-plane "Entity with the specified id does not exist" 404), which is
# how a container that shares throughput looks.
offer_absent_marker() {
  grep -iE 'entity with the specified id does not exist|throughput is not defined|no throughput|the offer .* (does not exist|not found|was not found)|throughput .* (does not exist|not found)' "$1" >/dev/null 2>&1
}

# notfound_marker <stderr-file>: a genuine absent offer, meaning the offer
# signal and no target signal.
notfound_marker() {
  if target_absent_marker "$1"; then
    return 1
  fi
  offer_absent_marker "$1"
}

# --- 2. Database-level offer probe (assertion a) ----------------------------
DB_OUT="${WORK}/db-offer.out"
DB_ERR="${WORK}/db-offer.err"
"${AZ_BIN}" cosmosdb sql database throughput show \
  --account-name "${ACCOUNT_NAME}" --resource-group "${RESOURCE_GROUP}" \
  --name "${DATABASE_NAME}" --output json >"${DB_OUT}" 2>"${DB_ERR}"
db_rc=$?

if [ "${db_rc}" -eq 0 ]; then
  # Success must carry a numeric .resource.throughput.
  if jq -e '(.resource.throughput | type) == "number"' "${DB_OUT}" >/dev/null 2>&1; then
    DB_JSON="$(jq -n --arg name "${DATABASE_NAME}" --slurpfile doc "${DB_OUT}" \
      '{name:$name, offerProbe:{queryOk:true, offerFound:true, document:$doc[0]}}')" \
      || die "could not assemble the database offer probe result"
    echo "${PROG}: database offer: present (queryOk=true, offerFound=true)" >&2
  else
    DB_JSON="$(jq -n --arg name "${DATABASE_NAME}" \
      '{name:$name, offerProbe:{queryOk:false, offerFound:false}}')" \
      || die "could not assemble the database offer probe result"
    echo "${PROG}: database offer: az returned success but no numeric .resource.throughput — classifying queryOk=false (fail-closed)" >&2
  fi
elif notfound_marker "${DB_ERR}"; then
  DB_JSON="$(jq -n --arg name "${DATABASE_NAME}" \
    '{name:$name, offerProbe:{queryOk:true, offerFound:false}}')" \
    || die "could not assemble the database offer probe result"
  echo "${PROG}: database offer: absent (queryOk=true, offerFound=false) — the gate will render this as a violation" >&2
else
  DB_JSON="$(jq -n --arg name "${DATABASE_NAME}" \
    '{name:$name, offerProbe:{queryOk:false, offerFound:false}}')" \
    || die "could not assemble the database offer probe result"
  echo "${PROG}: database offer: probe did not run to a definite answer (queryOk=false) — unrecognised az failure, NOT an absent offer" >&2
fi

# --- 3. Per container: throughput probe (b) + definition (c) ----------------
ENTRIES="${WORK}/entries.jsonl"
: > "${ENTRIES}"
n_containers=0

for name in ${CONTAINERS}; do
  n_containers=$((n_containers + 1))
  # (b) dedicated-offer probe. Same outcome encoding as the database probe.
  C_ERR="${WORK}/${name}-tp.err"
  "${AZ_BIN}" cosmosdb sql container throughput show \
    --account-name "${ACCOUNT_NAME}" --resource-group "${RESOURCE_GROUP}" \
    --database-name "${DATABASE_NAME}" --name "${name}" \
    --output json >/dev/null 2>"${C_ERR}"
  c_rc=$?
  if [ "${c_rc}" -eq 0 ]; then
    c_queryok=true;  c_offerfound=true
    echo "${PROG}: container '${name}': holds a dedicated offer (offerFound=true) — the gate will render this as a violation" >&2
  elif notfound_marker "${C_ERR}"; then
    c_queryok=true;  c_offerfound=false
    echo "${PROG}: container '${name}': no dedicated offer (offerFound=false) — shares the database-level offer" >&2
  else
    c_queryok=false; c_offerfound=false
    echo "${PROG}: container '${name}': throughput probe did not run to a definite answer (queryOk=false) — the gate fails closed on this" >&2
  fi

  # (c) The definition must succeed and carry a .resource object.
  DEF="${WORK}/${name}-dst.json"
  "${AZ_BIN}" cosmosdb sql container show \
    --account-name "${ACCOUNT_NAME}" --resource-group "${RESOURCE_GROUP}" \
    --database-name "${DATABASE_NAME}" --name "${name}" \
    --output json >"${DEF}" 2>"${WORK}/${name}-dst.err"
  def_rc=$?
  [ "${def_rc}" -eq 0 ] || die "could not read the destination definition for container '${name}' (az cosmosdb sql container show exited ${def_rc}) — refusing to assemble a bundle missing a definition the gate must assert on. Fail-closed"
  jq -e '(.resource | type) == "object"' "${DEF}" >/dev/null 2>&1 \
    || die "the destination container-show for '${name}' returned no .resource object — this is not a container-show document. Fail-closed"

  jq -n --arg n "${name}" --argjson qok "${c_queryok}" --argjson off "${c_offerfound}" \
    --slurpfile dstdoc "${DEF}" \
    '{name:$n, throughputProbe:{queryOk:$qok, offerFound:$off}, definition:$dstdoc[0]}' \
    >> "${ENTRIES}" \
    || die "could not assemble the bundle entry for container '${name}'"
done

# --- 4. Assemble and emit the single bundle ---------------------------------
CONTAINERS_JSON="$(jq -s '.' "${ENTRIES}")" || die "could not assemble the containers array"
jq -n --argjson database "${DB_JSON}" --argjson containers "${CONTAINERS_JSON}" \
  '{database:$database, containers:$containers}' \
  || die "could not assemble the final read-back bundle"

echo "${PROG}: assembled the read-back bundle for ${DATABASE_NAME} (${n_containers} containers) — piping to the assertion gate" >&2
exit 0
