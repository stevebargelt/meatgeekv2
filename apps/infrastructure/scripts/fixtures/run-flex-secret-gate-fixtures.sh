#!/usr/bin/env bash
#
# run-flex-secret-gate-fixtures.sh: fixtures for tf-plan-secret-inspection.sh.
#
# Runs the gate against the committed `terraform show -json` documents next to
# this script and asserts pass or fail for each, under bash and sh. No Azure,
# no terraform.
#
# Also pinned: a key of the wrong type (secret-gate-*-string / -object) fails; a
# failing mktemp fails; an empty resource_changes array (a converged no-op
# plan) passes; and the gate never prints the secret it rejects.
#
# The secret-gate-browser-rum-* cases pin the browser RUM exception (#592,
# docs/adr/0005): exactly azurerm_application_insights.browser_rum may keep
# local auth on, and its connection string may leave only as the
# browser_rum_connection_string output; every other placement fails.
#
# The per-shell counts must match and reach the floor (CODING_STANDARDS.md
# "Every check can fail").
#
# Exit 0 iff every case behaves as expected under every shell AND the counts hold.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
GATE="${HERE}/../tf-plan-secret-inspection.sh"

[ -f "${GATE}" ] || { echo "FATAL: gate not found: ${GATE}" >&2; exit 2; }

# A document the gate passes, so the environment cases can only fail for the
# environment.
VALID_FIXTURE="${HERE}/flex-plan-accepted.json"
[ -f "${VALID_FIXTURE}" ] || { echo "FATAL: baseline fixture missing: ${VALID_FIXTURE}" >&2; exit 2; }

# Rows: "<fixture> <expectation> <mode>".
#   expectation: pass (exit 0) or fail (nonzero).
#   mode: auto (bare path, exercising JSON-vs-plan-binary detection) or json
#         (--json, so an invalid document is never treated as a plan binary,
#         whose result would depend on terraform being on PATH).
CASES="
flex-plan-accepted.json pass auto
flex-plan-reenabled-shared-key.json fail auto
flex-plan-appsetting-key.json fail auto
flex-plan-host-storage-connstr.json fail auto
flex-plan-siteconfig-key.json fail auto
flex-plan-siteconfig-localauth-enabled.json fail auto
flex-plan-siteconfig-noncred.json fail auto
flex-plan-sas-endpoint.json fail auto
flex-plan-deploy-storage-key.json fail auto
azapi-site-plan-accepted.json pass auto
azapi-site-plan-host-storage-connstr.json fail auto
azapi-site-plan-deploy-connstr-auth.json fail auto
azapi-site-plan-sas-endpoint.json fail auto
azapi-site-plan-foreign-ikey.json fail auto
secret-gate-empty-resource-changes.json pass json
secret-gate-resource-changes-string.json fail json
secret-gate-resource-changes-object.json fail json
secret-gate-planned-values-string.json fail json
secret-gate-invalid.json fail json
secret-gate-browser-rum-accepted.json pass auto
secret-gate-browser-rum-in-app-setting.json fail auto
secret-gate-browser-rum-other-local-auth.json fail auto
secret-gate-browser-rum-api-local-auth.json fail auto
secret-gate-browser-rum-output-foreign-ikey.json fail auto
secret-gate-browser-rum-output-extra-key.json fail auto
secret-gate-browser-rum-other-output.json fail auto
secret-gate-browser-rum-in-module.json fail auto
secret-gate-browser-rum-output-api-ikey-tail.json fail auto
secret-gate-browser-rum-bare-ikey.json fail auto
"

# Raise the floor whenever a case is added.
MIN_CHECKS_PER_SHELL=29

# Absolute paths: the PATH-stripped case cannot look up its interpreter.
SHELL_BINS=""
for cand in bash sh; do
  p="$(command -v "${cand}" 2>/dev/null || true)"
  [ -n "${p}" ] && SHELL_BINS="${SHELL_BINS} ${p}"
done
[ -n "${SHELL_BINS}" ] || { echo "FATAL: no shell found to run the gate under" >&2; exit 2; }

WORK="$(mktemp -d)" || { echo "FATAL: mktemp -d failed" >&2; exit 2; }
trap 'rm -rf "${WORK}"' EXIT
CASES_FILE="${WORK}/cases"
printf '%s\n' "${CASES}" | grep -v '^[[:space:]]*$' > "${CASES_FILE}"
OUT="${WORK}/out"

# A `mktemp` that always fails, prepended to PATH for the mktemp case. It
# intercepts the dash leg (dash ignores exported functions); bash is also
# covered by an exported function shadow.
STUB_BIN="${WORK}/stub-bin"
mkdir -p "${STUB_BIN}"
cat > "${STUB_BIN}/mktemp" <<'STUB'
#!/bin/sh
echo "stub mktemp: refusing to create a temp file" >&2
exit 1
STUB
chmod +x "${STUB_BIN}/mktemp"

# Report what `sh` resolves to: if it is bash, dash is not being tested.
sh_target="$(readlink -f /bin/sh 2>/dev/null || echo unknown)"
echo "run-flex-secret-gate-fixtures: /bin/sh resolves to ${sh_target}"
case "${sh_target}" in
  *bash*) echo "  NOTE: /bin/sh is bash on this host — the dash-portability leg is NOT exercised here." ;;
esac
echo

failures=0
shells_run=0
counts=""

for shell_bin in ${SHELL_BINS}; do
  echo "== running fixtures under: ${shell_bin} =="
  checks=0
  failures_before=${failures}

  # `< file`, not a pipe, so the counters survive under dash.
  while IFS=' ' read -r fixture expect mode; do
    [ -z "${fixture}" ] && continue
    path="${HERE}/${fixture}"
    checks=$((checks + 1))
    if [ ! -f "${path}" ]; then
      echo "  ✗ ${fixture}: fixture file missing" >&2
      failures=$((failures + 1))
      continue
    fi
    if [ "${mode}" = "json" ]; then
      "${shell_bin}" "${GATE}" --json "${path}" >"${OUT}" 2>&1
    else
      "${shell_bin}" "${GATE}" "${path}" >"${OUT}" 2>&1
    fi
    code=$?
    if [ "${expect}" = "pass" ]; then
      if [ "${code}" -eq 0 ]; then
        echo "  ✓ ${fixture}: exit 0 as expected (accepted)"
      else
        echo "  ✗ ${fixture}: expected exit 0, got ${code}" >&2
        sed 's/^/      /' "${OUT}" >&2
        failures=$((failures + 1))
      fi
    else
      if [ "${code}" -ne 0 ]; then
        echo "  ✓ ${fixture}: nonzero (${code}) as expected (fail-closed)"
      else
        echo "  ✗ ${fixture}: expected nonzero, got 0 — FAIL-OPEN" >&2
        sed 's/^/      /' "${OUT}" >&2
        failures=$((failures + 1))
      fi
    fi
  done < "${CASES_FILE}"

  # --- POSITIVE-CONTROL SHAPE case (MG-58) -----------------------------------
  # flex-plan-accepted.json, the one accepted document, must carry the
  # identity-based host-storage setting (`AzureWebJobsStorage__accountName`), and
  # flex-plan-host-storage-connstr.json the connection-string form it rejects.
  # Checked lexically, because an exit code cannot see a control that drifted. The
  # *ServiceUri forms must be absent from the accepted one: they are alternatives,
  # not complements.
  checks=$((checks + 1))
  NEG_HOST_FIXTURE="${HERE}/flex-plan-host-storage-connstr.json"
  shape_err=""
  if [ ! -f "${NEG_HOST_FIXTURE}" ]; then
    shape_err="negative host-storage fixture missing: ${NEG_HOST_FIXTURE}"
  elif ! grep -q '"AzureWebJobsStorage__accountName"' "${VALID_FIXTURE}"; then
    shape_err="the ACCEPTED control does not carry AzureWebJobsStorage__accountName — it has drifted behind modules/functions/main.tf, so its PASS is a claim about a shape that is not deployed"
  elif grep -qE '"AzureWebJobsStorage"[[:space:]]*:' "${VALID_FIXTURE}"; then
    shape_err="the ACCEPTED control carries the credential-carrying bare AzureWebJobsStorage connection-string form — that document must never be a PASS"
  elif grep -qE '"AzureWebJobsStorage__(blob|queue|table|file)ServiceUri"' "${VALID_FIXTURE}"; then
    shape_err="the ACCEPTED control carries a *ServiceUri host-storage variant — the account-name form and the service-URI forms are alternatives, and publishing both is its own defect"
  elif ! grep -qE '"AzureWebJobsStorage"[[:space:]]*:.*AccountKey[[:space:]]*=' "${NEG_HOST_FIXTURE}"; then
    shape_err="the NEGATIVE host-storage fixture no longer carries a bare AzureWebJobsStorage connection string with an account key — its rejection would be for some other reason, making the pair vacuous"
  fi
  if [ -n "${shape_err}" ]; then
    echo "  ✗ [shape] ${shape_err}" >&2
    failures=$((failures + 1))
  else
    echo "  ✓ [shape] host-storage mutation control intact: accepted fixture carries ONLY the account-name form; negative fixture carries the connection-string form"
  fi

  # --- BROWSER RUM SHAPE case (#592) -----------------------------------------
  # The gate allows one App Insights resource with local auth on, by address,
  # and its connection string in one output, by name. Both names must be what
  # the root module declares, or the allowance names nothing and the deployed
  # resource fails the gate; and the root must keep local auth on only there.
  checks=$((checks + 1))
  INFRA_DIR="${HERE}/../.."
  rum_err=""
  # The whole line, so a loosened pattern (browser_rum.*, a dropped anchor)
  # fails here and not only in review.
  if ! grep -qxF "RUM_AI_ADDRESS_RE='^azurerm_application_insights[.]browser_rum(\\[0\\])?\$'" "${GATE}"; then
    rum_err="the gate's RUM_AI_ADDRESS_RE is no longer exactly ^azurerm_application_insights[.]browser_rum(\\[0\\])?\$ (the root resource, unindexed or [0])"
  elif ! grep -q '^RUM_OUTPUT_PATH="output.browser_rum_connection_string"' "${GATE}"; then
    rum_err="the gate no longer names output.browser_rum_connection_string as the browser RUM output"
  elif ! grep -qE '^resource[[:space:]]+"azurerm_application_insights"[[:space:]]+"browser_rum"' "${INFRA_DIR}/main.tf"; then
    rum_err="main.tf does not declare azurerm_application_insights.browser_rum, the address the gate allows"
  elif ! grep -qE '^output[[:space:]]+"browser_rum_connection_string"' "${INFRA_DIR}/outputs.tf"; then
    rum_err="outputs.tf does not declare browser_rum_connection_string, the output the gate allows"
  elif [ "$(grep -cE 'local_authentication_enabled[[:space:]]*=[[:space:]]*true' "${INFRA_DIR}/main.tf")" != "1" ]; then
    rum_err="main.tf must set local_authentication_enabled = true exactly once (the browser RUM resource)"
  fi
  if [ -n "${rum_err}" ]; then
    echo "  ✗ [shape] ${rum_err}" >&2
    failures=$((failures + 1))
  else
    echo "  ✓ [shape] browser RUM allowance matches the root module: one resource and one output, by name"
  fi

  # --- REDACTION case (MG-23 red) --------------------------------------------
  # secret-gate-foreign-ikey-sentinel.json puts MGSENTINELDONOTLOG in every
  # credential value and drives every reject path (foreign ikey, output, generic
  # marker, bare ikey, Flex storage key, data service, azapi shared key, azapi site
  # settings, endpoint and connection-string deployment auth). The gate must reject
  # it, and the sentinel must appear in neither stdout nor stderr, checked
  # separately. A new reject path goes into that fixture.
  checks=$((checks + 1))
  REDACT_FIXTURE="${HERE}/secret-gate-foreign-ikey-sentinel.json"
  SENTINEL='MGSENTINELDONOTLOG'
  ROUT="${WORK}/redact.out"
  RERR="${WORK}/redact.err"
  if [ ! -f "${REDACT_FIXTURE}" ]; then
    echo "  ✗ [redact] fixture missing: ${REDACT_FIXTURE}" >&2
    failures=$((failures + 1))
  else
    "${shell_bin}" "${GATE}" --json "${REDACT_FIXTURE}" >"${ROUT}" 2>"${RERR}"
    code=$?
    # Count occurrences, not lines.
    hits_out="$(grep -o "${SENTINEL}" "${ROUT}" 2>/dev/null | wc -l | tr -d ' ')"
    hits_err="$(grep -o "${SENTINEL}" "${RERR}" 2>/dev/null | wc -l | tr -d ' ')"
    if [ "${code}" -eq 0 ]; then
      echo "  ✗ [redact] gate ACCEPTED a document full of live credentials — redaction is vacuous on a run that did not reject" >&2
      failures=$((failures + 1))
    elif [ "${hits_out}" != "0" ] || [ "${hits_err}" != "0" ]; then
      echo "  ✗ [redact] the gate PRINTED the credential it rejected — sentinel occurrences: stdout=${hits_out}, stderr=${hits_err}" >&2
      echo "      A reject path must print the resource ADDRESS + attribute NAME + reason, never the VALUE." >&2
      failures=$((failures + 1))
    else
      echo "  ✓ [redact] rejected (${code}) and the sentinel appears in NEITHER stdout NOR stderr"
    fi
  fi

  # --- Environment-driven cases (no fixture; MG-23 blocker 1) ----------------
  # Each asserts the reason as well as the exit code.

  # mktemp fails: the gate must FATAL, not stage zero rows and pass. Two
  # injectors, so it fires whichever shell runs the gate:
  #   1. an exported `mktemp` function (bash), which beats PATH and command
  #      hashing; a PATH stub alone stopped intercepting on the runner (MG-77);
  #   2. the PATH stub, for dash, which does not import functions.
  # Not via TMPDIR: macOS mktemp ignores it. Both only catch a BARE `mktemp`, so
  # that is checked.
  checks=$((checks + 1))
  if grep -q '/bin/mktemp' "${GATE}"; then
    echo "  ✗ [env] mktemp failure: the gate names mktemp by ABSOLUTE path — a PATH stub cannot intercept it, so this case would be vacuous" >&2
    failures=$((failures + 1))
  else
    # Inside a subshell so the shadow never leaks. `export -f` only under bash: dash
    # aborts on it.
    (
      mktemp() { echo 'stub mktemp: refusing to create a temp file' >&2; return 1; }
      if [ -n "${BASH_VERSION:-}" ]; then export -f mktemp; fi
      PATH="${STUB_BIN}:${PATH}" "${shell_bin}" "${GATE}" --json "${VALID_FIXTURE}"
    ) >"${OUT}" 2>&1
    code=$?
    if [ "${code}" -ne 0 ] && grep -q 'stub mktemp: refusing to create a temp file' "${OUT}" && grep -q 'cannot create a temp file' "${OUT}"; then
      echo "  ✓ [env] failing mktemp (function shadow + PATH stub): mktemp intercepted and the gate rendered a temp-file FATAL"
    else
      echo "  ✗ [env] failing mktemp (function shadow + PATH stub): expected nonzero with BOTH the stub interception marker and temp-file FATAL, got ${code}" >&2
      sed 's/^/      /' "${OUT}" >&2
      failures=$((failures + 1))
    fi
  fi

  # PATH stripped: the gate's own tool check must FATAL. The shell is called by
  # absolute path, so the failure is the gate's and not a missing interpreter.
  checks=$((checks + 1))
  env PATH=/nonexistent "${shell_bin}" "${GATE}" --json "${VALID_FIXTURE}" >"${OUT}" 2>&1
  code=$?
  if [ "${code}" -ne 0 ] && grep -qE 'jq is required|mktemp is required' "${OUT}"; then
    echo "  ✓ [env] stripped PATH: nonzero (${code}) with a required-tool FATAL"
  else
    echo "  ✗ [env] stripped PATH: expected nonzero naming the missing tool, got ${code}" >&2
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
echo "run-flex-secret-gate-fixtures: shells_run=${shells_run}, per-shell checks:${counts}"

# Every shell must have run the same number of checks.
distinct="$(for c in ${counts}; do echo "${c##*=}"; done | sort -u | wc -l)"
if [ "${shells_run}" -lt 2 ]; then
  echo "run-flex-secret-gate-fixtures: FAILED — only ${shells_run} shell(s) ran; the dual-shell contract was not exercised" >&2
  exit 1
fi
if [ "${distinct}" -ne 1 ]; then
  echo "run-flex-secret-gate-fixtures: FAILED — per-shell check counts differ (${counts}); a shell skipped rows" >&2
  exit 1
fi

if [ "${failures}" -ne 0 ]; then
  echo "run-flex-secret-gate-fixtures: FAILED — ${failures} case(s) did not behave as expected" >&2
  exit 1
fi
# "all fixtures behaved as expected" is matched by infra-security-posture.spec.ts:
# extend the line, do not rewrite it.
echo "run-flex-secret-gate-fixtures: all fixtures behaved as expected under every shell."
exit 0
