#!/usr/bin/env bash
#
# run-destroy-guard-fixtures.sh: fixtures for tf-plan-destroy-guard.sh.
#
# Runs the gate against the committed `terraform show -json` plans next to this
# script, under bash and dash (the runner's /bin/sh), and asserts each result.
# No Azure, no terraform.
#
# Expectations: pass (0), fail (nonzero), or an exact code. 1 is a verdict the
# recovery override can act on; 2 is "could not inspect", which no override can
# clear, so 1 and 2 are asserted exactly: a readable plan that drifts to 2
# wedges the loop.
#
# The override cases pin the rule (docs/adr/0018):
#   * the exact token set passes, reordered and duplicated too;
#   * the same count with different addresses fails, both ways;
#   * a superset, a subset, and a set on a plan with nothing protected fail;
#   * delete:X does not authorize forget:X, or the reverse;
#   * deposed objects sharing an address are each named and each authorized;
#   * an unmodeled verb fails at exit 1 and cannot be authorized: with no
#     override, naming the verb itself, or naming the modeled verb of a
#     composite ["delete","obliterate"];
#   * counts, bare addresses, all/true/-1/'*' fail;
#   * the retired variables fail loudly;
#   * the committed file (TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE) holds the
#     same rule, an empty or missing one fails, and it never combines with the
#     dispatch input;
#   * committed-destroy-authorization.sh passes the file only on the commit
#     that changed its token set, so a later commit's destroy fails closed, even
#     one that edits only its comments, order or line endings (#226).
#
# Exit 0 iff every case behaves as expected under every shell.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
GATE="${HERE}/../tf-plan-destroy-guard.sh"

[ -f "${GATE}" ] || { echo "FATAL: gate not found: ${GATE}" >&2; exit 2; }

# Two fixtures that each destroy two resources, with disjoint token sets.
SET_OTLP="delete:module.native_otlp.azurerm_container_app.collector,delete:module.native_otlp.azapi_resource.otlp_dcr"
SET_DATA="delete:module.cosmos_db.azurerm_cosmosdb_account.main,delete:module.iot_hub.azurerm_iothub.main"
SET_OTLP_REORDERED="delete:module.native_otlp.azapi_resource.otlp_dcr, delete:module.native_otlp.azurerm_container_app.collector,delete:module.native_otlp.azapi_resource.otlp_dcr"
SET_OTLP_SUBSET="delete:module.native_otlp.azurerm_container_app.collector"
SET_OTLP_SUPERSET="${SET_OTLP},delete:module.cosmos_db.azurerm_cosmosdb_account.main"
# The SAME addresses as SET_OTLP under the WRONG action qualifier.
SET_OTLP_AS_FORGET="forget:module.native_otlp.azurerm_container_app.collector,forget:module.native_otlp.azapi_resource.otlp_dcr"
# The retired, action-UNqualified form of SET_OTLP.
SET_OTLP_BARE="module.native_otlp.azurerm_container_app.collector,module.native_otlp.azapi_resource.otlp_dcr"

# destroy-guard-deposed.json: one current object and two deposed ones, one
# address.
DEP_CUR="delete:module.functions.azurerm_linux_function_app.main"
DEP_A="delete:module.functions.azurerm_linux_function_app.main#deposed=a1b2c3d4"
DEP_B="delete:module.functions.azurerm_linux_function_app.main#deposed=e5f6a7b8"
SET_DEPOSED_ALL="${DEP_CUR},${DEP_A},${DEP_B}"
SET_DEPOSED_INCOMPLETE="${DEP_CUR}"                    # only the current object
SET_DEPOSED_CURRENT_AND_ONE="${DEP_CUR},${DEP_A}"      # one deposed object missed
SET_DEPOSED_EXCESSIVE="${SET_DEPOSED_ALL},delete:module.iot_hub.azurerm_iothub.main"
SET_DEPOSED_ONLY_DEPOSED="${DEP_A},${DEP_B}"           # current object missed

FORGET_COSMOS="forget:module.cosmos_db.azurerm_cosmosdb_account.main"
DELETE_COSMOS="delete:module.cosmos_db.azurerm_cosmosdb_account.main"
UNKNOWN_IOTHUB="obliterate:module.iot_hub.azurerm_iothub.main"
# The custody transfer: the azurerm Flex site forgotten and the same ARM object
# imported into azapi.
FORGET_FLEX_SITE="forget:module.azure_functions.azurerm_function_app_flex_consumption.main"
# ["delete","obliterate"] on one address; COMPOSITE_AS_MODELED is the token the
# gate would print for it.
COMPOSITE_AS_MODELED="delete:module.native_otlp.azurerm_container_app.collector"
COMPOSITE_AS_UNMODELED="obliterate:module.native_otlp.azurerm_container_app.collector"

# Rows: "<fixture> <expectation> <override>".
#   expectation: pass | fail | <exact exit code>
#   override:    the TF_DESTROY_GUARD_AUTHORIZED_CHANGES value, or "-" for unset.
CASES="
destroy-guard-noop.json pass -
destroy-guard-create-only.json pass -
destroy-guard-single-destroy.json 1 -
destroy-guard-relocation.json 1 -
destroy-guard-override-match.json 1 -
destroy-guard-override-setdiff.json 1 -
destroy-guard-override-match.json pass ${SET_OTLP}
destroy-guard-override-match.json pass ${SET_OTLP_REORDERED}
destroy-guard-override-setdiff.json pass ${SET_DATA}
destroy-guard-override-match.json 1 ${SET_DATA}
destroy-guard-override-setdiff.json 1 ${SET_OTLP}
destroy-guard-override-match.json 1 ${SET_OTLP_SUBSET}
destroy-guard-override-match.json 1 ${SET_OTLP_SUPERSET}
destroy-guard-override-match.json 1 ${SET_OTLP_AS_FORGET}
destroy-guard-override-match.json 1 ${SET_OTLP_BARE}
destroy-guard-relocation.json 1 ${SET_OTLP}
destroy-guard-noop.json 1 ${SET_OTLP}
destroy-guard-override-match.json 1 2
destroy-guard-override-match.json 1 all
destroy-guard-override-match.json 1 true
destroy-guard-override-match.json 1 -1
destroy-guard-override-match.json 1 *
destroy-guard-deposed.json 1 -
destroy-guard-deposed.json pass ${SET_DEPOSED_ALL}
destroy-guard-deposed.json 1 ${SET_DEPOSED_INCOMPLETE}
destroy-guard-deposed.json 1 ${SET_DEPOSED_CURRENT_AND_ONE}
destroy-guard-deposed.json 1 ${SET_DEPOSED_ONLY_DEPOSED}
destroy-guard-deposed.json 1 ${SET_DEPOSED_EXCESSIVE}
destroy-guard-forget.json 1 -
destroy-guard-forget.json pass ${FORGET_COSMOS}
destroy-guard-forget.json 1 ${DELETE_COSMOS}
destroy-guard-custody-transfer.json pass -
destroy-guard-custody-transfer.json 1 ${FORGET_FLEX_SITE}
destroy-guard-custody-transfer-other-object.json 1 -
destroy-guard-custody-transfer-other-object.json pass ${FORGET_FLEX_SITE}
destroy-guard-custody-transfer-ambiguous.json 1 -
destroy-guard-custody-transfer-replaced-import.json 1 -
destroy-guard-unknown-action.json 1 -
destroy-guard-unknown-action.json 1 ${UNKNOWN_IOTHUB}
destroy-guard-unknown-action-composite.json 1 -
destroy-guard-unknown-action-composite.json 1 ${COMPOSITE_AS_MODELED}
destroy-guard-unknown-action-composite.json 1 ${COMPOSITE_AS_UNMODELED}
destroy-guard-malformed-entry.json 2 -
destroy-guard-malformed-entry.json 2 ${DELETE_COSMOS}
flex-plan-accepted.json 2 -
"
# The last three rows: flex-plan-accepted.json has no resource_changes (like a
# state document) and must fail, because "found no destroys" and "could not
# look" must not share an exit code. destroy-guard-malformed-entry.json is the
# one exit 2, even with an override.

# --- Shell resolution: dash is required -------------------------------------
# dash is required and each shell is counted on its own: /bin/sh is often bash,
# and an aggregate floor is met by one shell alone.
# DESTROY_GUARD_ALLOW_SINGLE_SHELL=1 opts out for local machines without dash,
# loudly; CI never sets it.
BASH_BIN="$(command -v bash 2>/dev/null || true)"
DASH_BIN="$(command -v dash 2>/dev/null || true)"

[ -n "${BASH_BIN}" ] || {
  echo "run-destroy-guard-fixtures: FATAL: bash not found on PATH" >&2
  exit 2
}

if [ -n "${DASH_BIN}" ]; then
  SHELL_NAMES="bash dash"
  EXPECTED_SHELLS=2
elif [ "${DESTROY_GUARD_ALLOW_SINGLE_SHELL:-0}" = "1" ]; then
  echo "!!!===================================================================!!!" >&2
  echo "!!! run-destroy-guard-fixtures: SINGLE-SHELL MODE — dash NOT FOUND    !!!" >&2
  echo "!!! DESTROY_GUARD_ALLOW_SINGLE_SHELL=1 is set, so the harness will    !!!" >&2
  echo "!!! run under bash ONLY. The dash portability contract is NOT being   !!!" >&2
  echo "!!! verified: a gate that errors under dash while still reaching a    !!!" >&2
  echo "!!! PASS is fail-open, and this run cannot detect that. Local use     !!!" >&2
  echo "!!! only — this variable MUST NOT be set in CI.                       !!!" >&2
  echo "!!!===================================================================!!!" >&2
  SHELL_NAMES="bash"
  EXPECTED_SHELLS=1
else
  echo "run-destroy-guard-fixtures: FATAL: dash NOT FOUND on PATH." >&2
  echo "  The destroy circuit-breaker must be proven under dash as well as bash:" >&2
  echo "  the ubuntu-latest runner's /bin/sh is dash, and a gate that ERRORS under" >&2
  echo "  dash while the caller still reaches a PASS is FAIL-OPEN." >&2
  echo "  Install dash (apt-get install dash), or — for LOCAL development only —" >&2
  echo "  re-run with DESTROY_GUARD_ALLOW_SINGLE_SHELL=1 to accept a bash-only run." >&2
  exit 2
fi

# Start with no guard variables: an inherited one would change every case.
unset TF_DESTROY_GUARD_AUTHORIZED_CHANGES TF_DESTROY_GUARD_EXPECTED_DESTROYS \
  TF_DESTROY_GUARD_AUTHORIZED_DESTROYS TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE

CASEFILE="$(mktemp)"
OUTFILE="$(mktemp)"
WORKDIR="$(mktemp -d)"
AUTHFILE="${WORKDIR}/destroy-authorization.txt"
SCOPE="${HERE}/../committed-destroy-authorization.sh"
[ -f "${SCOPE}" ] || { echo "FATAL: scope script not found: ${SCOPE}" >&2; exit 2; }
command -v git >/dev/null 2>&1 || { echo "FATAL: git is required for the commit-scope cases" >&2; exit 2; }
# shellcheck disable=SC2064
trap "rm -rf '${CASEFILE}' '${OUTFILE}' '${WORKDIR}'" EXIT INT TERM

printf '%s\n' "${CASES}" | grep -v '^[[:space:]]*$' | grep -v '^#' > "${CASEFILE}"

failures=0          # across every shell
checks_total=0      # across every shell
shells_run=0
checks=0            # PER SHELL — reset at the top of each shell's pass
failures_shell=0    # PER SHELL — so a dash-only regression is attributable
SHELL_LABEL=""      # name of the shell currently under test, for messages
SUMMARY=""          # "<shell> <passed>/<ran>" per shell, printed at the end

# Record failures per shell too, so the report says which shell broke.
note_failure() {
  failures=$((failures + 1))
  failures_shell=$((failures_shell + 1))
}

# Assert one gate invocation. $1=shell $2=fixture path $3=pass|fail|<code> $4=label
run_case() {
  _shell="$1"; _path="$2"; _expect="$3"; _label="[${SHELL_LABEL}] $4"
  if "${_shell}" "${GATE}" "${_path}" >"${OUTFILE}" 2>&1; then
    _code=0
  else
    _code=$?
  fi
  case "${_expect}" in
    pass)
      if [ "${_code}" -eq 0 ]; then
        echo "  ✓ ${_label}: exit 0 as expected"
      else
        echo "  ✗ ${_label}: expected exit 0, got ${_code}" >&2
        sed 's/^/      /' "${OUTFILE}" >&2
        note_failure
      fi
      ;;
    fail)
      if [ "${_code}" -ne 0 ]; then
        echo "  ✓ ${_label}: nonzero (${_code}) as expected (fail-closed)"
      else
        echo "  ✗ ${_label}: expected nonzero, got 0 — FAIL-OPEN" >&2
        sed 's/^/      /' "${OUTFILE}" >&2
        note_failure
      fi
      ;;
    *)
      # An exact code: the 1-vs-2 contract.
      if [ "${_code}" -eq "${_expect}" ]; then
        echo "  ✓ ${_label}: exit ${_code} exactly as expected"
      else
        echo "  ✗ ${_label}: expected EXACT exit ${_expect}, got ${_code}" >&2
        if [ "${_expect}" = "1" ] && [ "${_code}" = "2" ]; then
          echo "      (exit 2 happens BEFORE the verdict section — no override can clear it," >&2
          echo "       so this wedges the GitOps loop with no in-band recovery path)" >&2
        fi
        sed 's/^/      /' "${OUTFILE}" >&2
        note_failure
      fi
      ;;
  esac
}

for shell_name in ${SHELL_NAMES}; do
  case "${shell_name}" in
    bash) shell="${BASH_BIN}" ;;
    dash) shell="${DASH_BIN}" ;;
    *)    echo "run-destroy-guard-fixtures: FATAL: unknown shell '${shell_name}'" >&2; exit 2 ;;
  esac
  SHELL_LABEL="${shell_name}"
  # Per-shell counters, reset for each shell.
  checks=0
  failures_shell=0
  echo "== running destroy-guard fixtures under: ${shell_name} =="
  echo "   (${shell})"
  # `done < file`, not a pipe, so the counters survive.
  while read -r fixture expect override; do
    [ -z "${fixture}" ] && continue
    path="${HERE}/${fixture}"
    checks=$((checks + 1))

    if [ ! -f "${path}" ]; then
      echo "  ✗ [${SHELL_LABEL}] ${fixture}: fixture file missing" >&2
      note_failure
      continue
    fi

    if [ "${override}" = "-" ]; then
      label="${fixture} (no override)"
      unset TF_DESTROY_GUARD_AUTHORIZED_CHANGES
    else
      label="${fixture} (authorized=${override})"
      TF_DESTROY_GUARD_AUTHORIZED_CHANGES="${override}"
      export TF_DESTROY_GUARD_AUTHORIZED_CHANGES
    fi

    run_case "${shell}" "${path}" "${expect}" "${label}"
    unset TF_DESTROY_GUARD_AUTHORIZED_CHANGES
  done < "${CASEFILE}"

  # Retired variables are refused, never ignored.
  checks=$((checks + 1))
  TF_DESTROY_GUARD_EXPECTED_DESTROYS=2
  export TF_DESTROY_GUARD_EXPECTED_DESTROYS
  run_case "${shell}" "${HERE}/destroy-guard-override-match.json" 1 \
    "destroy-guard-override-match.json (retired TF_DESTROY_GUARD_EXPECTED_DESTROYS=2)"
  unset TF_DESTROY_GUARD_EXPECTED_DESTROYS

  # ...even alongside the correct set.
  checks=$((checks + 1))
  TF_DESTROY_GUARD_EXPECTED_DESTROYS=2
  TF_DESTROY_GUARD_AUTHORIZED_CHANGES="${SET_OTLP}"
  export TF_DESTROY_GUARD_EXPECTED_DESTROYS TF_DESTROY_GUARD_AUTHORIZED_CHANGES
  run_case "${shell}" "${HERE}/destroy-guard-override-match.json" 1 \
    "destroy-guard-override-match.json (retired count var alongside a valid set)"
  unset TF_DESTROY_GUARD_EXPECTED_DESTROYS TF_DESTROY_GUARD_AUTHORIZED_CHANGES

  # The action-unqualified predecessor, the same way.
  checks=$((checks + 1))
  TF_DESTROY_GUARD_AUTHORIZED_DESTROYS="${SET_OTLP_BARE}"
  export TF_DESTROY_GUARD_AUTHORIZED_DESTROYS
  run_case "${shell}" "${HERE}/destroy-guard-override-match.json" 1 \
    "destroy-guard-override-match.json (retired TF_DESTROY_GUARD_AUTHORIZED_DESTROYS)"
  unset TF_DESTROY_GUARD_AUTHORIZED_DESTROYS

  # ...even on a plan it would have matched, and alongside the new form.
  checks=$((checks + 1))
  TF_DESTROY_GUARD_AUTHORIZED_DESTROYS="${SET_OTLP_BARE}"
  TF_DESTROY_GUARD_AUTHORIZED_CHANGES="${SET_OTLP}"
  export TF_DESTROY_GUARD_AUTHORIZED_DESTROYS TF_DESTROY_GUARD_AUTHORIZED_CHANGES
  run_case "${shell}" "${HERE}/destroy-guard-override-match.json" 1 \
    "destroy-guard-override-match.json (retired address var alongside a valid token set)"
  unset TF_DESTROY_GUARD_AUTHORIZED_DESTROYS TF_DESTROY_GUARD_AUTHORIZED_CHANGES

  # An override that normalizes to nothing is malformed, not "unset".
  checks=$((checks + 1))
  TF_DESTROY_GUARD_AUTHORIZED_CHANGES="   ,  , "
  export TF_DESTROY_GUARD_AUTHORIZED_CHANGES
  run_case "${shell}" "${HERE}/destroy-guard-override-match.json" 1 \
    "destroy-guard-override-match.json (override normalizes to an empty set)"
  unset TF_DESTROY_GUARD_AUTHORIZED_CHANGES

  # --- The committed authorization file (#226) --------------------------------
  # The same exact-set rule, read from a file: comments and one token per line.
  file_case() {
    # file_case <fixture> <expect> <label> <file>; the file's content is set by the caller.
    checks=$((checks + 1))
    TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE="$4"
    export TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE
    run_case "${shell}" "${HERE}/$1" "$2" "$1 (file: $3)"
    unset TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE
  }
  write_tokens() {
    # write_tokens <comma-separated set>: a commented file, one token per line.
    {
      echo "# Destroy authorization (fixture)."
      echo "#   delete:module.iot_hub.azurerm_iothub.main  <- a commented token authorizes nothing"
      printf '%s\n' "$1" | tr ',' '\n'
      echo
    } > "${AUTHFILE}"
  }

  write_tokens "${SET_OTLP}"
  file_case destroy-guard-override-match.json pass "the exact set" "${AUTHFILE}"
  file_case destroy-guard-override-setdiff.json 1 "a different set of the same size" "${AUTHFILE}"
  # A token left over from an earlier change cannot clear a plan that destroys
  # nothing, or a later, different one.
  file_case destroy-guard-noop.json 1 "tokens on a plan that destroys nothing" "${AUTHFILE}"
  file_case destroy-guard-single-destroy.json 1 "tokens of another change" "${AUTHFILE}"
  write_tokens "${SET_OTLP_SUBSET}"
  file_case destroy-guard-override-match.json 1 "a subset" "${AUTHFILE}"
  write_tokens "${SET_OTLP_AS_FORGET}"
  file_case destroy-guard-override-match.json 1 "the addresses under forget" "${AUTHFILE}"
  write_tokens "2"
  file_case destroy-guard-override-match.json 1 "a count" "${AUTHFILE}"
  write_tokens "${SET_DEPOSED_ALL}"
  file_case destroy-guard-deposed.json pass "every deposed object named" "${AUTHFILE}"
  # The commented token in write_tokens is not read: with only it, nothing is named.
  write_tokens ""
  file_case destroy-guard-override-match.json 1 "comments only" "${AUTHFILE}"
  file_case destroy-guard-noop.json 1 "comments only, on a plan that destroys nothing" "${AUTHFILE}"
  file_case destroy-guard-override-match.json 1 "a missing file" "${AUTHFILE}.missing"
  file_case destroy-guard-malformed-entry.json 2 "an unreadable plan" "${AUTHFILE}"

  # Both sources at once are refused, even when both name the exact set.
  checks=$((checks + 1))
  write_tokens "${SET_OTLP}"
  TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE="${AUTHFILE}"
  TF_DESTROY_GUARD_AUTHORIZED_CHANGES="${SET_OTLP}"
  export TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE TF_DESTROY_GUARD_AUTHORIZED_CHANGES
  run_case "${shell}" "${HERE}/destroy-guard-override-match.json" 1 \
    "destroy-guard-override-match.json (the exact set from the file AND the dispatch input)"
  unset TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE TF_DESTROY_GUARD_AUTHORIZED_CHANGES

  # --- The commit scope: committed-destroy-authorization.sh -------------------
  # A throwaway repository walks one change's life: the merge that commits the
  # tokens is authorized; the next commit, which leaves the file alone, is not,
  # and its destroy fails closed; a commit that clears or deletes the file
  # authorizes nothing; a clone without HEAD's parent cannot decide (exit 2).
  scope_case() {
    # scope_case <label> <expect: path|none|2> [<plan fixture> <guard expect>]
    checks=$((checks + 1))
    _label="[${SHELL_LABEL}] scope: $1"
    if _out="$("${shell}" "${SCOPE}" "${REPO}" 2>"${OUTFILE}")"; then _code=0; else _code=$?; fi
    _ok=0
    case "$2" in
      path) [ "${_code}" -eq 0 ] && [ "${_out}" = "${REPO}/apps/infrastructure/destroy-authorization.txt" ] && _ok=1 ;;
      none) [ "${_code}" -eq 0 ] && [ -z "${_out}" ] && _ok=1 ;;
      *)    [ "${_code}" -eq "$2" ] && [ -z "${_out}" ] && _ok=1 ;;
    esac
    if [ "${_ok}" -eq 1 ]; then
      echo "  ✓ ${_label}: exit ${_code}, '${_out}' as expected"
    else
      echo "  ✗ ${_label}: expected $2, got exit ${_code} and '${_out}'" >&2
      sed 's/^/      /' "${OUTFILE}" >&2
      note_failure
      return
    fi
    # Then the guard, fed what the workflow would feed it.
    [ -n "${3:-}" ] || return
    checks=$((checks + 1))
    if [ -n "${_out}" ]; then
      TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE="${_out}"
      export TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE
    fi
    run_case "${shell}" "${HERE}/$3" "$4" "scope then guard: $1, plan $3"
    unset TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE
  }
  commit() {
    git -C "${REPO}" add -A >/dev/null 2>&1
    git -C "${REPO}" -c user.name=fixture -c user.email=fixture@example.invalid \
      -c commit.gpgsign=false commit -q --allow-empty -m "$1" >/dev/null 2>&1
  }

  REPO="${WORKDIR}/repo-${shell_name}"
  rm -rf "${REPO}"
  mkdir -p "${REPO}/apps/infrastructure"
  git -C "${REPO}" init -q >/dev/null 2>&1
  cp "${HERE}/../../destroy-authorization.txt" "${REPO}/apps/infrastructure/destroy-authorization.txt"
  commit "the committed template"
  echo "unrelated" > "${REPO}/README"
  commit "a commit that leaves the file alone"
  scope_case "the template, untouched by HEAD" none destroy-guard-override-match.json 1
  scope_case "the template, untouched by HEAD, plan destroys nothing" none destroy-guard-noop.json pass

  printf '%s\n' "${SET_OTLP}" | tr ',' '\n' >> "${REPO}/apps/infrastructure/destroy-authorization.txt"
  commit "the merge that authorizes its own destroys"
  scope_case "HEAD commits the exact set" path destroy-guard-override-match.json pass
  scope_case "HEAD commits a set that is not the plan's" path destroy-guard-override-setdiff.json 1

  echo "later" >> "${REPO}/README"
  commit "the next merge"
  scope_case "a later commit, tokens still in the file" none destroy-guard-override-match.json 1

  # An edit that leaves the token set as it was re-arms nothing: a comment, the
  # order and separators, CRLF line endings.
  echo "# a note added by a later pull request" >> "${REPO}/apps/infrastructure/destroy-authorization.txt"
  commit "a later commit that edits only a comment"
  scope_case "a later commit edits only a comment" none destroy-guard-override-match.json 1
  { grep '^#' "${REPO}/apps/infrastructure/destroy-authorization.txt"
    printf '%s\r\n' "$(printf '%s\n' "${SET_OTLP}" | tr ',' '\n' | sort -r | tr '\n' ',' | sed 's/,$//')"
  } > "${WORKDIR}/reordered.txt"
  mv "${WORKDIR}/reordered.txt" "${REPO}/apps/infrastructure/destroy-authorization.txt"
  commit "a later commit that reorders the same tokens, comma-separated, CRLF"
  scope_case "a later commit reorders the same set, CRLF" none destroy-guard-override-match.json 1

  # A different set is a new authorization for this commit.
  cp "${HERE}/../../destroy-authorization.txt" "${REPO}/apps/infrastructure/destroy-authorization.txt"
  printf '%s\n' "${SET_OTLP_SUBSET}" | tr ',' '\n' >> "${REPO}/apps/infrastructure/destroy-authorization.txt"
  commit "a later merge replaces the set"
  scope_case "HEAD replaces the set" path destroy-guard-override-match.json 1

  cp "${HERE}/../../destroy-authorization.txt" "${REPO}/apps/infrastructure/destroy-authorization.txt"
  commit "clear the tokens"
  scope_case "HEAD clears the tokens" none destroy-guard-noop.json pass

  rm "${REPO}/apps/infrastructure/destroy-authorization.txt"
  commit "delete the file"
  scope_case "HEAD deletes the file" none destroy-guard-override-match.json 1

  SHALLOW="${WORKDIR}/shallow-${shell_name}"
  rm -rf "${SHALLOW}"
  git clone -q --depth 1 "file://${REPO}" "${SHALLOW}" >/dev/null 2>&1
  _repo_saved="${REPO}"; REPO="${SHALLOW}"
  scope_case "a clone without HEAD's parent" 2
  REPO="${_repo_saved}"
  _repo_saved="${REPO}"; REPO="${WORKDIR}/not-a-repo"; mkdir -p "${REPO}"
  scope_case "not a git work tree" 2
  REPO="${_repo_saved}"

  # --- end of this shell's pass: bank the per-shell numbers ------------------
  shells_run=$((shells_run + 1))
  checks_total=$((checks_total + checks))
  case "${shell_name}" in
    bash) checks_bash="${checks}"; failures_bash="${failures_shell}" ;;
    dash) checks_dash="${checks}"; failures_dash="${failures_shell}" ;;
  esac
  SUMMARY="${SUMMARY}${SUMMARY:+, }${shell_name} $((checks - failures_shell))/${checks}"
  if [ "${failures_shell}" -ne 0 ]; then
    echo "  -- ${shell_name}: ${failures_shell} of ${checks} checks FAILED under this shell" >&2
  else
    echo "  -- ${shell_name}: ${checks}/${checks} checks behaved as expected"
  fi
done

echo
# Per-shell summary for the log.
echo "run-destroy-guard-fixtures: ${SUMMARY}"

# --- Verdict -----------------------------------------------------------------
# Four separate assertions.

# 1. Both shells actually RAN. Catches a resolution bug or a degraded fallback.
if [ "${shells_run}" -ne "${EXPECTED_SHELLS}" ]; then
  echo "run-destroy-guard-fixtures: FAILED — ${shells_run} shell(s) ran, expected ${EXPECTED_SHELLS}." >&2
  exit 1
fi

# 2. Each shell met the exact per-shell count: every CASES row plus the checks
#    after the loop (retired variables, the committed file, the commit scope).
#    Raise it with the table.
MIN_CHECKS_PER_SHELL=85
for shell_name in ${SHELL_NAMES}; do
  case "${shell_name}" in
    bash) _c="${checks_bash:-0}" ;;
    dash) _c="${checks_dash:-0}" ;;
  esac
  if [ "${_c}" -lt "${MIN_CHECKS_PER_SHELL}" ]; then
    echo "run-destroy-guard-fixtures: FAILED — ${shell_name} ran only ${_c} checks (floor ${MIN_CHECKS_PER_SHELL}); the case table was not exercised under that shell." >&2
    exit 1
  fi
done

# 3. The shells ran the same number of checks.
if [ "${EXPECTED_SHELLS}" -eq 2 ] && [ "${checks_bash:-0}" -ne "${checks_dash:-0}" ]; then
  echo "run-destroy-guard-fixtures: FAILED — bash ran ${checks_bash:-0} checks but dash ran ${checks_dash:-0}; the two shells did not exercise the same case table." >&2
  exit 1
fi

# 4. Nothing failed — reported WITH the shell attribution gathered above.
if [ "${failures}" -ne 0 ]; then
  echo "run-destroy-guard-fixtures: FAILED — ${failures} of ${checks_total} checks did not behave as expected." >&2
  [ "${failures_bash:-0}" -ne 0 ] && echo "  bash: ${failures_bash} failure(s)" >&2
  [ "${failures_dash:-0}" -ne 0 ] && echo "  dash: ${failures_dash} failure(s) — the gate regresses under dash, which is /bin/sh on the CI runner" >&2
  exit 1
fi

echo "run-destroy-guard-fixtures: all ${checks_total} checks behaved as expected across ${shells_run} shell(s)."
exit 0
