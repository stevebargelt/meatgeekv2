#!/usr/bin/env bash
#
# run-live-host-storage-fixtures.sh: fixtures for assert-live-host-storage.sh.
#
# Runs the gate against the live-appsettings-* settings documents next to this
# script and asserts each exit code exactly (0 pass, 3 scalar key present,
# 1 everything else): the apply job deletes the key on 3 and only on 3. No
# Azure, no az, no terraform.
#
# live-appsettings-clean.json and live-appsettings-scalar-injected.json differ by
# exactly the scalar `AzureWebJobsStorage` entry, checked by the [pair] and
# [shape] cases, so a fixture edit that defangs the control fails before any exit
# code moves. The injected value is the string seen on the live site.
#
# Every case runs under bash and sh, and the per-shell counts must match and
# reach the floor (CODING_STANDARDS.md "Every check can fail"). Structural
# inputs and the exact-matching probes are derived at run time from the clean
# fixture.
#
# Exit 0 iff every case behaves as expected under every shell AND the counts hold.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
GATE="${HERE}/../assert-live-host-storage.sh"

[ -f "${GATE}" ] || { echo "FATAL: gate not found: ${GATE}" >&2; exit 2; }
command -v jq >/dev/null 2>&1 || { echo "FATAL: jq is required by this harness (and by the gate)" >&2; exit 2; }

# The account name the clean fixture claims, as a caller reads it from
# `terraform output -raw`.
ACCOUNT="mgv2dev13bd19e9f03d"
WRONG_ACCOUNT="mgv2devsomeotheraccount"

# The scalar value seen on the live site, byte for byte. Its AccountKey is empty:
# a fingerprint of the old provider injection, not a credential.
LIVE_SCALAR_VALUE='DefaultEndpointsProtocol=https;AccountName=mgv2dev13bd19e9f03d;AccountKey=;EndpointSuffix=core.windows.net'

SCALAR_KEY="AzureWebJobsStorage"
IDENTITY_KEY="AzureWebJobsStorage__accountName"
SENTINEL='MGSENTINELDONOTLOG'

CLEAN="${HERE}/live-appsettings-clean.json"
INJECTED="${HERE}/live-appsettings-scalar-injected.json"
MISMATCH="${HERE}/live-appsettings-accountname-mismatch.json"
SENTINEL_FIXTURE="${HERE}/live-appsettings-sentinel.json"

# App Service setting names are case-insensitive, so each of these carries the
# forbidden setting. Committed, because the fixture pair is the proof.
LOWERCASE="${HERE}/live-appsettings-scalar-lowercase.json"
UPPERCASE="${HERE}/live-appsettings-scalar-uppercase.json"
MIXEDCASE="${HERE}/live-appsettings-scalar-mixedcase.json"

for required in "${CLEAN}" "${INJECTED}" "${MISMATCH}" "${SENTINEL_FIXTURE}" \
                "${LOWERCASE}" "${UPPERCASE}" "${MIXEDCASE}"; do
  [ -f "${required}" ] || { echo "FATAL: required fixture missing: ${required}" >&2; exit 2; }
done

# Rows: "<fixture> <expected-exit-code> <mode> <dump>".
#   mode: file (path argument), stdin (piped, as the workflow does), dash
#         (piped with an explicit `-`).
#   dump: dump prints the gate's output on a surprise; quiet prints only the
#         exit code, for sentinel-laden fixtures.
CASES="
live-appsettings-clean.json 0 file dump
live-appsettings-scalar-injected.json 3 file dump
live-appsettings-scalar-lowercase.json 3 file dump
live-appsettings-scalar-uppercase.json 3 file dump
live-appsettings-scalar-mixedcase.json 3 file dump
live-appsettings-accountname-missing.json 1 file dump
live-appsettings-accountname-mismatch.json 1 file quiet
live-appsettings-malformed.json 1 file dump
live-appsettings-sentinel.json 3 file quiet
live-appsettings-clean.json 0 stdin dump
live-appsettings-scalar-injected.json 3 dash dump
"

# Raise the floor whenever a case is added.
MIN_CHECKS_PER_SHELL=34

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
ERR="${WORK}/err"

# --- Run-time derived documents ---------------------------------------------
# Structural inputs that would yield zero settings.
WRONGTYPE="${WORK}/wrong-top-level-type.json"
printf '%s\n' '{"value": [{"name": "AzureWebJobsStorage__accountName", "value": "mgv2dev13bd19e9f03d"}]}' > "${WRONGTYPE}"
INVALID="${WORK}/invalid.json"
printf '%s\n' '[{"name": "AzureWebJobsStorage__accountName", "value": ' > "${INVALID}"
EMPTY_ARRAY="${WORK}/empty-array.json"
printf '%s\n' '[]' > "${EMPTY_ARRAY}"
EMPTY_FILE="${WORK}/empty.json"
: > "${EMPTY_FILE}"
ABSENT="${WORK}/does-not-exist.json"
rm -f "${ABSENT}"

# Exact-matching probes, derived from the clean fixture:
#   SCALAR_ONLY     the scalar form without the identity form: must not satisfy
#                   the account-name requirement.
#   PREFIX_VARIANT  an `AzureWebJobsStorage`-prefixed key that is neither exact
#                   key: must not trip the scalar check (a NOTE only).
SCALAR_ONLY="${WORK}/scalar-only.json"
jq --arg s "${SCALAR_KEY}" --arg i "${IDENTITY_KEY}" --arg v "${LIVE_SCALAR_VALUE}" '
  map(select(.name != $i)) + [{"name": $s, "slotSetting": false, "value": $v}]
' "${CLEAN}" > "${SCALAR_ONLY}" || { echo "FATAL: could not derive the scalar-only probe" >&2; exit 2; }
PREFIX_VARIANT="${WORK}/prefix-variant.json"
jq --arg s "${SCALAR_KEY}" '
  . + [{"name": ($s + "__blobServiceUri"), "slotSetting": false, "value": "https://mgv2dev13bd19e9f03d.blob.core.windows.net"}]
' "${CLEAN}" > "${PREFIX_VARIANT}" || { echo "FATAL: could not derive the prefix-variant probe" >&2; exit 2; }

# Report what `sh` resolves to: if it is bash, dash is not being tested.
sh_target="$(readlink -f /bin/sh 2>/dev/null || echo unknown)"
echo "run-live-host-storage-fixtures: /bin/sh resolves to ${sh_target}"
case "${sh_target}" in
  *bash*) echo "  NOTE: /bin/sh is bash on this host — the dash-portability leg is NOT exercised here." ;;
esac
echo

failures=0
shells_run=0
counts=""

# assert_code <label> <expected> <actual> <dump|quiet>
# Reads and writes the counters, so never call it from a subshell or pipeline.
assert_code() {
  ac_label="$1"; ac_expect="$2"; ac_actual="$3"; ac_dump="$4"
  if [ "${ac_actual}" -eq "${ac_expect}" ]; then
    echo "  ✓ ${ac_label}: exit ${ac_actual} as expected"
    return 0
  fi
  echo "  ✗ ${ac_label}: expected exit ${ac_expect}, got ${ac_actual}" >&2
  if [ "${ac_expect}" -ne 0 ] && [ "${ac_actual}" -eq 0 ]; then
    echo "      FAIL-OPEN: the gate ACCEPTED a document it must reject." >&2
  fi
  if [ "${ac_dump}" = "dump" ]; then
    sed 's/^/      /' "${OUT}" >&2
  else
    echo "      (gate output withheld: this fixture is sentinel-laden and echoing it here would reproduce the leak the redaction cases test for)" >&2
  fi
  failures=$((failures + 1))
  return 1
}

for shell_bin in ${SHELL_BINS}; do
  echo "== running fixtures under: ${shell_bin} =="
  checks=0
  failures_before=${failures}

  # `< file`, not a pipe, so the counters survive under dash.
  while IFS=' ' read -r fixture expect mode dump; do
    [ -z "${fixture}" ] && continue
    path="${HERE}/${fixture}"
    checks=$((checks + 1))
    if [ ! -f "${path}" ]; then
      echo "  ✗ ${fixture} [${mode}]: fixture file missing" >&2
      failures=$((failures + 1))
      continue
    fi
    case "${mode}" in
      file)  "${shell_bin}" "${GATE}" --account-name "${ACCOUNT}" "${path}" >"${OUT}" 2>&1 ;;
      stdin) "${shell_bin}" "${GATE}" --account-name "${ACCOUNT}" <"${path}" >"${OUT}" 2>&1 ;;
      dash)  "${shell_bin}" "${GATE}" --account-name "${ACCOUNT}" - <"${path}" >"${OUT}" 2>&1 ;;
      *)     echo "  ✗ ${fixture}: unknown mode '${mode}' in the case table" >&2; failures=$((failures + 1)); continue ;;
    esac
    code=$?
    assert_code "${fixture} [${mode}]" "${expect}" "${code}" "${dump}"
  done < "${CASES_FILE}"

  # --- MARKER cases -----------------------------------------------------------
  # `SCALAR_KEY_PRESENT=AzureWebJobsStorage` is the gate/workflow contract: once
  # when the key is present, never when it is not.
  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" --account-name "${ACCOUNT}" "${INJECTED}" >"${OUT}" 2>"${ERR}"
  marker_hits="$(grep -c "^SCALAR_KEY_PRESENT=${SCALAR_KEY}\$" "${OUT}" 2>/dev/null || true)"
  marker_hits="$(printf '%s' "${marker_hits}" | tr -d ' ')"
  if [ "${marker_hits}" = "1" ]; then
    echo "  ✓ [marker] the scalar-injected document emits SCALAR_KEY_PRESENT=${SCALAR_KEY} exactly once on STDOUT"
  else
    echo "  ✗ [marker] expected exactly one SCALAR_KEY_PRESENT=${SCALAR_KEY} line on stdout, found ${marker_hits} — the apply job's bounded remediation keys off this line" >&2
    failures=$((failures + 1))
  fi

  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" --account-name "${ACCOUNT}" "${CLEAN}" >"${OUT}" 2>"${ERR}"
  clean_marker="$(grep -c 'SCALAR_KEY_PRESENT' "${OUT}" "${ERR}" 2>/dev/null | awk -F: '{ s += $2 } END { print s+0 }')"
  if [ "${clean_marker}" = "0" ]; then
    echo "  ✓ [marker] the clean document emits NO SCALAR_KEY_PRESENT line on either stream"
  else
    echo "  ✗ [marker] the clean document emitted a SCALAR_KEY_PRESENT marker (${clean_marker} occurrence(s)) — the apply job would delete a setting on a healthy site" >&2
    failures=$((failures + 1))
  fi

  # --- CASE-VARIANT cases -----------------------------------------------------
  # Each case variant must take the same remediation branch as the canonical
  # spelling: exit 3, and the marker once, on stdout, in the canonical spelling.
  for casevar in "lowercase:${LOWERCASE}" "uppercase:${UPPERCASE}" "mixedcase:${MIXEDCASE}"; do
    case_label="${casevar%%:*}"
    case_path="${casevar#*:}"
    checks=$((checks + 1))
    "${shell_bin}" "${GATE}" --account-name "${ACCOUNT}" "${case_path}" >"${OUT}" 2>"${ERR}"
    code=$?
    case_marker="$(grep -c "^SCALAR_KEY_PRESENT=${SCALAR_KEY}\$" "${OUT}" 2>/dev/null || true)"
    case_marker="$(printf '%s' "${case_marker}" | tr -d ' ')"
    if [ "${code}" -eq 3 ] && [ "${case_marker}" = "1" ]; then
      echo "  ✓ [case/${case_label}] a case-variant scalar key is exit 3 and emits the canonical SCALAR_KEY_PRESENT marker — it enters the same one-key remediation branch"
    else
      echo "  ✗ [case/${case_label}] expected exit 3 with exactly one canonical SCALAR_KEY_PRESENT marker, got exit ${code} with ${case_marker} marker(s)" >&2
      if [ "${code}" -eq 0 ]; then
        echo "      FAIL-OPEN: App Service app-setting names are CASE-INSENSITIVE, so this document carries the forbidden scalar setting and the host resolves it ahead of the identity form. A PASS here means the apply job takes its clean branch and never remediates." >&2
      fi
      sed 's/^/      /' "${OUT}" >&2
      failures=$((failures + 1))
    fi
  done

  # --- NAMES-OUT cases --------------------------------------------------------
  # `--names-out` writes names only, and fails when it cannot write (the apply
  # job's before/after comparison would otherwise compare against nothing).
  checks=$((checks + 1))
  names_out="${WORK}/names-out.txt"
  rm -f "${names_out}"
  "${shell_bin}" "${GATE}" --account-name "${ACCOUNT}" --names-out "${names_out}" "${SENTINEL_FIXTURE}" >"${OUT}" 2>"${ERR}"
  code=$?
  no_hits="$(grep -o "${SENTINEL}" "${names_out}" 2>/dev/null | wc -l | tr -d ' ')"
  no_lines="$(grep -c . "${names_out}" 2>/dev/null || true)"
  no_lines="$(printf '%s' "${no_lines}" | tr -d ' ')"
  if [ "${code}" -eq 3 ] && [ "${no_hits}" = "0" ] && [ "${no_lines}" -gt 0 ]; then
    echo "  ✓ [names-out] wrote ${no_lines} setting NAME(s) and NOT the sentinel that laces every value in that fixture"
  else
    echo "  ✗ [names-out] expected exit 3 and a names-only export, got exit ${code} with ${no_lines} line(s) and ${no_hits} sentinel occurrence(s)" >&2
    failures=$((failures + 1))
  fi

  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" --account-name "${ACCOUNT}" --names-out "${WORK}/no-such-dir/names.txt" "${CLEAN}" >"${OUT}" 2>&1
  code=$?
  if [ "${code}" -eq 1 ] && grep -q 'FATAL' "${OUT}"; then
    echo "  ✓ [names-out] an unwritable --names-out path is FATAL even on an otherwise CLEAN document — fail-closed"
  else
    echo "  ✗ [names-out] expected exit 1 with a FATAL on an unwritable --names-out path, got ${code}" >&2
    sed 's/^/      /' "${OUT}" >&2
    failures=$((failures + 1))
  fi

  # --- ARGUMENT cases ---------------------------------------------------------
  # A missing or empty --account-name must fail, driven with the clean fixture.
  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" "${CLEAN}" >"${OUT}" 2>&1
  code=$?
  if [ "${code}" -ne 0 ] && grep -q 'account-name is required' "${OUT}"; then
    echo "  ✓ [args] omitted --account-name: nonzero (${code}) naming the missing expectation"
  else
    echo "  ✗ [args] omitted --account-name: expected nonzero naming the missing expectation, got ${code}" >&2
    sed 's/^/      /' "${OUT}" >&2
    failures=$((failures + 1))
  fi

  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" --account-name "" "${CLEAN}" >"${OUT}" 2>&1
  code=$?
  if [ "${code}" -ne 0 ] && grep -q 'account-name is required' "${OUT}"; then
    echo "  ✓ [args] empty --account-name: nonzero (${code}) naming the missing expectation"
  else
    echo "  ✗ [args] empty --account-name: expected nonzero naming the missing expectation, got ${code}" >&2
    sed 's/^/      /' "${OUT}" >&2
    failures=$((failures + 1))
  fi

  # --- NON-VACUITY case -------------------------------------------------------
  # The clean PASS must depend on the comparison: a different expected name must
  # fail.
  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" --account-name "${WRONG_ACCOUNT}" "${CLEAN}" >"${OUT}" 2>&1
  code=$?
  if [ "${code}" -eq 1 ] && grep -q "VIOLATION \[${IDENTITY_KEY}\]" "${OUT}"; then
    echo "  ✓ [non-vacuous] the ACCEPTED document is rejected (exit 1) against a different expected account name — the comparison provably ran"
  else
    echo "  ✗ [non-vacuous] expected exit 1 naming ${IDENTITY_KEY} when the expected account name differs, got ${code} — the clean row's PASS may not depend on any comparison" >&2
    sed 's/^/      /' "${OUT}" >&2
    failures=$((failures + 1))
  fi

  # --- STRUCTURAL fail-closed cases ------------------------------------------
  # Each would read as a clean site if the gate trusted it.
  for probe in "wrong-top-level-type:${WRONGTYPE}" "invalid-json:${INVALID}" "empty-array:${EMPTY_ARRAY}" "empty-file:${EMPTY_FILE}" "absent-path:${ABSENT}"; do
    probe_label="${probe%%:*}"
    probe_path="${probe#*:}"
    checks=$((checks + 1))
    "${shell_bin}" "${GATE}" --account-name "${ACCOUNT}" "${probe_path}" >"${OUT}" 2>&1
    code=$?
    if [ "${code}" -eq 1 ] && grep -q "FATAL" "${OUT}"; then
      echo "  ✓ [structural] ${probe_label}: exit 1 with a FATAL — fail-closed"
    else
      echo "  ✗ [structural] ${probe_label}: expected exit 1 with a FATAL, got ${code}" >&2
      sed 's/^/      /' "${OUT}" >&2
      failures=$((failures + 1))
    fi
  done

  # --- EXACT-MATCHING cases ---------------------------------------------------
  # Both directions of the exact-key confusion.
  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" --account-name "${ACCOUNT}" "${SCALAR_ONLY}" >"${OUT}" 2>&1
  code=$?
  if [ "${code}" -eq 3 ] && grep -q "VIOLATION \[${SCALAR_KEY}\]" "${OUT}" && grep -q "VIOLATION \[${IDENTITY_KEY}\]" "${OUT}"; then
    echo "  ✓ [exact] a document carrying ONLY the scalar form is exit 3 and reports BOTH violations — the scalar key never satisfies the account-name requirement"
  else
    echo "  ✗ [exact] scalar-only document: expected exit 3 reporting both ${SCALAR_KEY} present and ${IDENTITY_KEY} missing, got ${code}" >&2
    sed 's/^/      /' "${OUT}" >&2
    failures=$((failures + 1))
  fi

  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" --account-name "${ACCOUNT}" "${PREFIX_VARIANT}" >"${OUT}" 2>&1
  code=$?
  if [ "${code}" -eq 0 ] && grep -q "${SCALAR_KEY}__blobServiceUri" "${OUT}"; then
    echo "  ✓ [exact] an ${SCALAR_KEY}-PREFIXED variant does not trip the scalar check — exit 0, reported as a non-fatal NOTE"
  else
    echo "  ✗ [exact] prefix-variant document: expected exit 0 with a NOTE naming the variant, got ${code} — a prefix match here would make the gate permanently red" >&2
    sed 's/^/      /' "${OUT}" >&2
    failures=$((failures + 1))
  fi

  # --- REDACTION cases --------------------------------------------------------
  # The gate must not print the values it reads. stdout and stderr are checked
  # separately, and the run must also have rejected (an accepting gate prints
  # nothing and proves nothing).
  for redact in "whole-surface:${SENTINEL_FIXTURE}:3" "mismatch-path:${MISMATCH}:1"; do
    redact_label="$(printf '%s' "${redact}" | cut -d: -f1)"
    redact_path="$(printf '%s' "${redact}" | cut -d: -f2)"
    redact_code="$(printf '%s' "${redact}" | cut -d: -f3)"
    checks=$((checks + 1))
    "${shell_bin}" "${GATE}" --account-name "${ACCOUNT}" "${redact_path}" >"${OUT}" 2>"${ERR}"
    code=$?
    # Count occurrences, not lines.
    hits_out="$(grep -o "${SENTINEL}" "${OUT}" 2>/dev/null | wc -l | tr -d ' ')"
    hits_err="$(grep -o "${SENTINEL}" "${ERR}" 2>/dev/null | wc -l | tr -d ' ')"
    if [ "${code}" -ne "${redact_code}" ]; then
      echo "  ✗ [redact/${redact_label}] expected exit ${redact_code}, got ${code} — redaction is vacuous on a run that did not reject as expected" >&2
      failures=$((failures + 1))
    elif [ "${hits_out}" != "0" ] || [ "${hits_err}" != "0" ]; then
      echo "  ✗ [redact/${redact_label}] the gate PRINTED a value it read — sentinel occurrences: stdout=${hits_out}, stderr=${hits_err}" >&2
      echo "      A reject path must print the setting NAME + a fixed reason, never the VALUE." >&2
      failures=$((failures + 1))
    else
      echo "  ✓ [redact/${redact_label}] rejected (${code}) and the sentinel appears in NEITHER stdout NOR stderr"
    fi
  done

  # --- ACCEPT-PATH value hygiene ---------------------------------------------
  # The accepting path prints the name list too, so it must print no value
  # fragments either. The expected account name is echoed on purpose: it came from
  # the caller.
  checks=$((checks + 1))
  "${shell_bin}" "${GATE}" --account-name "${ACCOUNT}" "${CLEAN}" >"${OUT}" 2>"${ERR}"
  code=$?
  leak_markers=''
  for marker in 'AccountKey=' 'EndpointSuffix=' 'InstrumentationKey=' 'IngestionEndpoint='; do
    if grep -qF "${marker}" "${OUT}" "${ERR}" 2>/dev/null; then
      leak_markers="${leak_markers} ${marker}"
    fi
  done
  if [ "${code}" -ne 0 ]; then
    echo "  ✗ [hygiene] the clean fixture did not pass (exit ${code}) — the accept-path hygiene claim would be vacuous" >&2
    failures=$((failures + 1))
  elif [ -n "${leak_markers}" ]; then
    echo "  ✗ [hygiene] the ACCEPTING run printed value fragments:${leak_markers}" >&2
    failures=$((failures + 1))
  else
    echo "  ✓ [hygiene] the accepting run printed setting NAMES only — no value fragment from the document reached either stream"
  fi

  # --- SHAPE case: the mutation control must still be a control ---------------
  # Lexical, because an exit code cannot see a control that stopped controlling.
  checks=$((checks + 1))
  shape_err=""
  if ! grep -qE "\"name\"[[:space:]]*:[[:space:]]*\"${IDENTITY_KEY}\"" "${CLEAN}"; then
    shape_err="the ACCEPTED control does not carry ${IDENTITY_KEY} — it has drifted behind modules/functions/main.tf, so its PASS is a claim about a site shape that is not deployed"
  elif grep -qE "\"name\"[[:space:]]*:[[:space:]]*\"${SCALAR_KEY}\"" "${CLEAN}"; then
    shape_err="the ACCEPTED control carries the scalar ${SCALAR_KEY} setting — that document must never be a PASS"
  elif ! grep -qE "\"name\"[[:space:]]*:[[:space:]]*\"${SCALAR_KEY}\"" "${INJECTED}"; then
    shape_err="the NEGATIVE control no longer carries the scalar ${SCALAR_KEY} setting — its rejection would be for some other reason, making the pair vacuous"
  elif ! grep -qE "\"name\"[[:space:]]*:[[:space:]]*\"${IDENTITY_KEY}\"" "${INJECTED}"; then
    shape_err="the NEGATIVE control no longer carries ${IDENTITY_KEY} — the defect under test is the scalar form SHADOWING a correct identity form, and a document missing the identity form is a different defect"
  elif ! grep -qF "${LIVE_SCALAR_VALUE}" "${INJECTED}"; then
    shape_err="the NEGATIVE control's scalar value is no longer byte-identical to the string observed on the live site — the negative control has become synthetic"
  elif grep -qE "\"name\"[[:space:]]*:[[:space:]]*\"[^\"]*${SENTINEL}" "${SENTINEL_FIXTURE}"; then
    shape_err="the redaction fixture embeds the sentinel in a setting NAME — names are printed by design, so that would make the redaction cases fail for a reason that is not a leak"
  elif ! grep -q "${SENTINEL}" "${SENTINEL_FIXTURE}"; then
    shape_err="the redaction fixture no longer carries the sentinel at all — the redaction case would be vacuous"
  elif ! grep -q "${SENTINEL}" "${MISMATCH}"; then
    shape_err="the mismatch fixture no longer carries the sentinel in its account-name value — the mismatch-path redaction case would be vacuous"
  fi
  if [ -n "${shape_err}" ]; then
    echo "  ✗ [shape] ${shape_err}" >&2
    failures=$((failures + 1))
  else
    echo "  ✓ [shape] mutation control intact: clean carries ONLY the identity form, injected carries both with the live scalar value, sentinels live in values only"
  fi

  # --- PAIR case: differ by EXACTLY one key -----------------------------------
  # The pair is a mutation: the injected fixture minus the scalar entry equals the
  # clean one exactly.
  checks=$((checks + 1))
  pair_err=""
  clean_norm="$(jq -S 'sort_by(.name)' "${CLEAN}" 2>/dev/null)" || pair_err="the clean fixture is not parseable JSON"
  injected_norm="$(jq -S --arg s "${SCALAR_KEY}" 'map(select(.name != $s)) | sort_by(.name)' "${INJECTED}" 2>/dev/null)" || pair_err="the injected fixture is not parseable JSON"
  if [ -z "${pair_err}" ]; then
    scalar_in_injected="$(jq -r --arg s "${SCALAR_KEY}" '[ .[] | select(.name == $s) ] | length' "${INJECTED}" 2>/dev/null)"
    scalar_in_clean="$(jq -r --arg s "${SCALAR_KEY}" '[ .[] | select(.name == $s) ] | length' "${CLEAN}" 2>/dev/null)"
    injected_scalar_value="$(jq -r --arg s "${SCALAR_KEY}" 'first(.[] | select(.name == $s) | .value) // ""' "${INJECTED}" 2>/dev/null)"
    if [ "${scalar_in_clean}" != "0" ]; then
      pair_err="the clean fixture carries ${scalar_in_clean} scalar ${SCALAR_KEY} entr(y/ies); it must carry none"
    elif [ "${scalar_in_injected}" != "1" ]; then
      pair_err="the injected fixture carries ${scalar_in_injected} scalar ${SCALAR_KEY} entr(y/ies); the mutation is exactly one"
    elif [ "${injected_scalar_value}" != "${LIVE_SCALAR_VALUE}" ]; then
      pair_err="the injected fixture's scalar value is not the value observed on the live site"
    elif [ "${clean_norm}" != "${injected_norm}" ]; then
      pair_err="the two fixtures differ by MORE than the scalar ${SCALAR_KEY} entry — strip that one key from the injected document and the remainder must equal the clean document exactly, or their differing exit codes are not attributable to it"
    fi
  fi
  if [ -n "${pair_err}" ]; then
    echo "  ✗ [pair] ${pair_err}" >&2
    failures=$((failures + 1))
  else
    echo "  ✓ [pair] clean and scalar-injected differ by EXACTLY the ${SCALAR_KEY} entry, whose value is byte-identical to the live observation"
  fi

  # --- CASE-PAIR case: the variants are one-key mutations too ------------------
  # Each case variant is the clean document plus one entry: it lowercases to the
  # scalar key, is not spelled canonically, and carries the live value.
  checks=$((checks + 1))
  casepair_err=""
  for casevar in "lowercase:${LOWERCASE}" "uppercase:${UPPERCASE}" "mixedcase:${MIXEDCASE}"; do
    case_label="${casevar%%:*}"
    case_path="${casevar#*:}"
    [ -n "${casepair_err}" ] && continue
    cp_norm="$(jq -S --arg s "${SCALAR_KEY}" '
      map(select((.name | ascii_downcase) != ($s | ascii_downcase))) | sort_by(.name)
    ' "${case_path}" 2>/dev/null)" || { casepair_err="${case_label}: not parseable JSON"; continue; }
    cp_names="$(jq -r --arg s "${SCALAR_KEY}" '
      .[].name | select((. | ascii_downcase) == ($s | ascii_downcase))
    ' "${case_path}" 2>/dev/null)"
    cp_count="$(printf '%s' "${cp_names}" | grep -c . || true)"
    cp_count="$(printf '%s' "${cp_count}" | tr -d ' ')"
    cp_value="$(jq -r --arg s "${SCALAR_KEY}" '
      first(.[] | select((.name | ascii_downcase) == ($s | ascii_downcase)) | .value) // ""
    ' "${case_path}" 2>/dev/null)"
    if [ "${cp_count}" != "1" ]; then
      casepair_err="${case_label}: carries ${cp_count} scalar-key entr(y/ies); the mutation is exactly one"
    elif [ "${cp_names}" = "${SCALAR_KEY}" ]; then
      casepair_err="${case_label}: spells the key CANONICALLY (${cp_names}) — it is a duplicate of the injected fixture and proves nothing about case-insensitivity"
    elif [ "${cp_value}" != "${LIVE_SCALAR_VALUE}" ]; then
      casepair_err="${case_label}: scalar value is not the value observed on the live site — the control has become synthetic"
    elif [ "${cp_norm}" != "${clean_norm}" ]; then
      casepair_err="${case_label}: differs from the clean document by MORE than the scalar entry, so its exit 3 is not attributable to the case-variant key"
    fi
  done
  if [ -n "${casepair_err}" ]; then
    echo "  ✗ [case-pair] ${casepair_err}" >&2
    failures=$((failures + 1))
  else
    echo "  ✓ [case-pair] each case-variant control is a one-key mutation of the clean document, spelled non-canonically, carrying the live scalar value"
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
echo "run-live-host-storage-fixtures: shells_run=${shells_run}, per-shell checks:${counts}"

distinct="$(for c in ${counts}; do echo "${c##*=}"; done | sort -u | wc -l)"
if [ "${shells_run}" -lt 2 ]; then
  echo "run-live-host-storage-fixtures: FAILED — only ${shells_run} shell(s) ran; the dual-shell contract was not exercised" >&2
  exit 1
fi
if [ "${distinct}" -ne 1 ]; then
  echo "run-live-host-storage-fixtures: FAILED — per-shell check counts differ (${counts}); a shell skipped rows" >&2
  exit 1
fi

if [ "${failures}" -ne 0 ]; then
  echo "run-live-host-storage-fixtures: FAILED — ${failures} case(s) did not behave as expected" >&2
  exit 1
fi
# "all fixtures behaved as expected" is matched by the api-interfaces posture
# suite: extend the line, do not rewrite it.
echo "run-live-host-storage-fixtures: all fixtures behaved as expected under every shell."
exit 0
