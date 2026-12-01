#!/usr/bin/env bash
# Integration suite: the OIDC subject prefix, end to end.
# ===========================================================================
# Run: bash bootstrap.oidc-subject.integration.test.sh
#
# bootstrap.test.sh proves each piece alone; this proves the seam: the value gh
# returns is the value that reaches `az ad app federated-credential create`. It
# drives the real functions in the real order with only the two CLIs stubbed
# (gh: no network; az: no tenant, mutations recorded), and asserts on the subject
# at the az command line. No credentials: main() is BASH_SOURCE-guarded, and the
# stubs are shell functions, so neither real binary is reachable.
#
#   1. resolve -> validate -> compose -> reconcile, for every identity, under the
#      custom (live) prefix and the default one.
#   2. Re-run idempotence: a credential already on the derived subject survives
#      a re-run untouched.
#   3. `|| exit 1` propagation at each call site: "the helper dies" is not "the
#      caller stops".
#   4. A prefix that cannot be proven provisions nothing (asserted on the az log).
#   5. `sub_claim_prefix` outranks `use_default`, end to end, and the ambiguous
#      branch fails closed.
set -uo pipefail

# A text check that reads all of its input. Under pipefail, `producer | grep -q X`
# fails at random: grep -q exits at its first match, the producer gets SIGPIPE,
# and the pipeline returns 141. `matches` takes grep's arguments, reads to the
# end and returns grep's status.
matches() { grep "$@" >/dev/null; }

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BOOT="$DIR/bootstrap.sh"

# Source first (main is guarded, so nothing runs). This turns errexit on for the
# rest of the file, so calls that may legitimately fail are written
# `|| status=$?`.
# shellcheck disable=SC1090
source "$BOOT"

# The tally helpers are t_ok / t_bad: bootstrap.sh's own ok() is called by the
# functions under test, and redefining it would count their log lines as passes.
t_pass=0; t_fail=0
t_ok()  { t_pass=$((t_pass+1)); printf 'ok   - %s\n' "$1"; }
t_bad() { t_fail=$((t_fail+1)); printf 'FAIL - %s\n' "$1"; }

# ---------------------------------------------------------------------------
# The harness.
# ---------------------------------------------------------------------------
# Runs resolve_oidc_subject_prefix (unless a prefix is posed) and then the named
# identity functions, in one subshell with gh and az stubbed, and reports:
#
#   MG42_STATUS      exit status of the chain
#   MG42_MUTATIONS   every az mutation, one per line, in order
#                    (`CREATE ...` / `DELETE ...` / `AZMUTATE ...`)
#   MG42_LOG         everything the chain printed (stdout+stderr)
#
# Inputs are globals, so a case sets only what it needs:
#   MG42_GH_BODY      body `gh api` prints (stdout on success, stderr on failure)
#   MG42_GH_STATUS    exit status of `gh api`                       (default 0)
#   MG42_GH_AUTH      exit status of `gh auth status`               (default 0)
#   MG42_GH_LINE      the status line `gh api -i` prints ahead of the body
#                     ("" = no response at all)               (default 200)
#   MG42_GH_FAIL_BODY response body on stdout when `gh api` fails  (default "")
#   MG42_EXISTING     subject already on the app's credential, "" = absent
#   MG42_EXISTING_NAMES  credential names already on the app (prune input)
#   MG42_POSE_PREFIX  set: skip resolution and pose this OIDC_SUBJECT_PREFIX
#
# Every local is mg42_-prefixed: bash locals are dynamically scoped, and a bare
# `existing_subject` would shadow ensure_federated_credential's own local.
mg42_reset() {
  MG42_GH_BODY=""; MG42_GH_STATUS=0; MG42_GH_AUTH=0
  MG42_GH_LINE="HTTP/2.0 200 OK"; MG42_GH_FAIL_BODY=""
  MG42_EXISTING=""; MG42_EXISTING_NAMES=""
  unset MG42_POSE_PREFIX 2>/dev/null || true
}

mg42_run() {
  local mg42_muts mg42_log mg42_status=0
  mg42_muts="$(mktemp)"; mg42_log="$(mktemp)"
  (
    # The stub prints a status line and headers ahead of the body, as `gh api -i`
    # does, because the status line decides the fallback. Inputs are MG42_ globals,
    # never locals, for the dynamic-scoping reason above.
    gh() {
      case "${1:-}" in
        auth) return "$MG42_GH_AUTH" ;;
        api)  if [ -n "$MG42_GH_LINE" ]; then
                printf '%s\r\n' "$MG42_GH_LINE"
                printf 'content-type: application/json; charset=utf-8\r\n'
                printf '\r\n'
              fi
              if [ "$MG42_GH_STATUS" -eq 0 ]; then printf '%s' "$MG42_GH_BODY"
              else printf '%s' "$MG42_GH_BODY" >&2; printf '%s' "$MG42_GH_FAIL_BODY"; fi
              return "$MG42_GH_STATUS" ;;
      esac
      return 0
    }
    # The condition the ABAC reconciler finds live, built with bootstrap.sh's own
    # builders, so the RBAC-admin path returns early instead of dying mid-run.
    mg42_cond=""
    az() {
      local mg42_all="$*" mg42_role
      case "$mg42_all" in
        "account show --query id -o tsv")       echo "11111111-1111-1111-1111-111111111111" ;;
        "account show --query tenantId -o tsv") echo "22222222-2222-2222-2222-222222222222" ;;
        *"storage account show"*) echo "/subscriptions/1/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/sa" ;;
        *"ad app list"*)          echo "33333333-3333-3333-3333-333333333333" ;;
        *"ad sp list"*)           echo "44444444-4444-4444-4444-444444444444" ;;
        # The two `federated-credential list` reads differ ONLY by --query: the
        # reconciler asks for one credential's subject, the pruner asks for every
        # credential's name. Matching the pruner's query FIRST keeps them apart.
        *"federated-credential list"*"[].name"*) printf '%s' "$MG42_EXISTING_NAMES" ;;
        *"federated-credential list"*)           printf '%s' "$MG42_EXISTING" ;;
        *"federated-credential create"*) printf 'CREATE %s\n' "$mg42_all" >&3 ;;
        *"federated-credential delete"*) printf 'DELETE %s\n' "$mg42_all" >&3 ;;
        *"role definition list"*)
          mg42_role="${mg42_all#*--name }"; mg42_role="${mg42_role%% --query*}"
          allowlist_committed_guid "$mg42_role" ;;
        *"role assignment list"*"[0].condition"*) printf '%s' "$mg42_cond" ;;
        # The acceptance peer's zero-role check (the only `--all` listing): empty, so it
        # reaches its federation step.
        *"role assignment list --assignee"*"--all"*) printf '' ;;
        *"role assignment list"*) echo "/subscriptions/1/providers/Microsoft.Authorization/roleAssignments/ra-1" ;;
        # Any OTHER az verb that mutates is recorded too, so "nothing was
        # provisioned" can be asserted on the call log rather than on a message.
        *" create "*|*" create"|*" delete "*|*" delete"|*" update "*|*" set "*)
          printf 'AZMUTATE %s\n' "$mg42_all" >&3 ;;
        *) return 0 ;;
      esac
    }

    if [ -n "${MG42_POSE_PREFIX+x}" ]; then
      # shellcheck disable=SC2034  # read by the sourced bootstrap functions
      OIDC_SUBJECT_PREFIX="$MG42_POSE_PREFIX"
    else
      resolve_oidc_subject_prefix
    fi
    mg42_cond="$(build_rbac_admin_condition "$(resolve_allowlist_role_guids)")"
    for mg42_fn in "$@"; do "$mg42_fn" || exit 1; done
  ) 3>"$mg42_muts" >"$mg42_log" 2>&1 || mg42_status=$?

  MG42_STATUS="$mg42_status"
  MG42_MUTATIONS="$(cat "$mg42_muts")"
  MG42_LOG="$(cat "$mg42_log")"
  rm -f "$mg42_muts" "$mg42_log"
}

# The two prefixes MG-42 is about: what this repo's live sub-claim customization
# returns, and what GitHub's default sub claim would return.
MG42_OWNER="${GITHUB_REPO%%/*}"
MG42_REPO="${GITHUB_REPO##*/}"
CUSTOM_PREFIX="repo:${MG42_OWNER}@4857343/${MG42_REPO}@1304558512"
DEFAULT_PREFIX="repo:${GITHUB_REPO}"
CUSTOM_BODY="{\"use_default\": false, \"include_claim_keys\": [\"repo\"], \"sub_claim_prefix\": \"${CUSTOM_PREFIX}\"}"

# The four identities, each as: <function> <github-environment> <credential-name>
# The acceptance peer (HAR-61) shares the app-deploy environment by design.
MG42_IDENTITIES="
bootstrap_oidc_identity|${PLAN_IDENTITY_ENVIRONMENTS}|github-${PLAN_IDENTITY_ENVIRONMENTS}
bootstrap_deploy_identity|${APP_DEPLOY_ENVIRONMENT}|github-appdeploy-${APP_DEPLOY_ENVIRONMENT}
bootstrap_acceptance_peer_identity|${ACCEPTANCE_PEER_ENVIRONMENT}|github-acceptance-peer-${ACCEPTANCE_PEER_ENVIRONMENT}
bootstrap_infra_apply_identity|${INFRA_APPLY_ENVIRONMENT}|github-infra-apply-${INFRA_APPLY_ENVIRONMENT}
"

# The suite asserts against all four identities by name; if the map ever grows a
# fifth, this must be updated rather than silently covering three quarters of it.
mg42_identity_count="$(printf '%s\n' "$MG42_IDENTITIES" | grep -c '|' || true)"
[ "$mg42_identity_count" -eq 4 ] \
  && t_ok "harness covers all FOUR federating identities (plan/read, app-deploy, acceptance peer, infra-apply)" \
  || t_bad "expected 4 identities in the MG-42 map, harness models ${mg42_identity_count}"
# PLAN_IDENTITY_ENVIRONMENTS is a LIST; the row above only models it correctly
# while it holds exactly one environment. Assert that rather than assume it.
[ "$(printf '%s\n' $PLAN_IDENTITY_ENVIRONMENTS | grep -c . || true)" -eq 1 ] \
  && t_ok "PLAN_IDENTITY_ENVIRONMENTS holds exactly one environment (the harness models it as scalar)" \
  || t_bad "PLAN_IDENTITY_ENVIRONMENTS is now a multi-element list ('${PLAN_IDENTITY_ENVIRONMENTS}') — this harness models it as one row"

# The `"subject": "..."` values of a recorded CREATE payload. The payload is
# multi-line JSON, so never grep only the marker line.
mg42_created_subjects() {
  printf '%s\n' "$MG42_MUTATIONS" | grep -oE '"subject": "[^"]*"' | sed 's/"subject": "//; s/"$//'
}

# ===========================================================================
# GROUP 1: gh's answer reaches az's command line
# ===========================================================================
for mg42_row in $MG42_IDENTITIES; do
  mg42_fn="${mg42_row%%|*}"; mg42_rest="${mg42_row#*|}"
  mg42_env="${mg42_rest%%|*}"; mg42_cred="${mg42_rest##*|}"

  # --- the LIVE case: a custom sub_claim_prefix is configured --------------
  mg42_reset
  MG42_GH_BODY="$CUSTOM_BODY"
  mg42_run "$mg42_fn"
  mg42_want="${CUSTOM_PREFIX}:environment:${mg42_env}"
  mg42_got="$(mg42_created_subjects)"

  [ "$MG42_STATUS" -eq 0 ] \
    && t_ok "${mg42_fn}: completes end-to-end against the live custom prefix" \
    || t_bad "${mg42_fn}: must complete against the live custom prefix (exit ${MG42_STATUS}); log: $(printf '%s' "$MG42_LOG" | tail -3)"
  [ "$mg42_got" = "$mg42_want" ] \
    && t_ok "${mg42_fn}: federates the DERIVED subject ${mg42_want}" \
    || t_bad "${mg42_fn}: must federate '${mg42_want}', az was handed '${mg42_got}'"
  # The precise regression: the subject Entra never matched.
  case "$mg42_got" in
    "${DEFAULT_PREFIX}:"*) t_bad "${mg42_fn}: federated the HARDCODED default prefix while a custom one is live — this IS the MG-42 outage (AADSTS700213)" ;;
    *) t_ok "${mg42_fn}: never federates the hardcoded default prefix when a custom one is live" ;;
  esac
  [ "$(printf '%s\n' "$MG42_MUTATIONS" | grep -c '^CREATE' || true)" -eq 1 ] \
    && t_ok "${mg42_fn}: mints exactly ONE federated credential" \
    || t_bad "${mg42_fn}: must mint exactly one federated credential (did: ${MG42_MUTATIONS})"
  printf '%s\n' "$MG42_MUTATIONS" | matches "\"name\": \"${mg42_cred}\"" \
    && t_ok "${mg42_fn}: the credential is named ${mg42_cred}" \
    || t_bad "${mg42_fn}: expected the credential to be named '${mg42_cred}' (did: ${MG42_MUTATIONS})"

  # --- the default case: no customization (HTTP 404) ------------------------
  # Same chain, proving the subject tracks the gh response rather than a constant.
  mg42_reset
  MG42_GH_BODY="gh: Not Found (HTTP 404)"; MG42_GH_STATUS=1
  MG42_GH_LINE="HTTP/2.0 404 Not Found"
  mg42_run "$mg42_fn"
  mg42_want_default="${DEFAULT_PREFIX}:environment:${mg42_env}"
  mg42_got_default="$(mg42_created_subjects)"
  [ "$MG42_STATUS" -eq 0 ] && [ "$mg42_got_default" = "$mg42_want_default" ] \
    && t_ok "${mg42_fn}: on a repo with NO customization, federates ${mg42_want_default}" \
    || t_bad "${mg42_fn}: with no customization must federate '${mg42_want_default}' (exit ${MG42_STATUS}, got '${mg42_got_default}')"
  # ANTI-VACUITY. If the two gh answers produced the SAME subject, every
  # assertion above would pass against a hardcoded composition and prove nothing.
  [ "$mg42_got" != "$mg42_got_default" ] \
    && t_ok "${mg42_fn}: the subject TRACKS the gh response (custom and default answers differ)" \
    || t_bad "${mg42_fn}: two different gh answers produced the same subject '${mg42_got}' — the prefix is not actually derived"
done

# ===========================================================================
# GROUP 2: re-run idempotence
# ===========================================================================
# ensure_federated_credential reconciles on subject, so a wrong desired subject
# deletes the correct credential on every re-run. Here the desired subject comes
# from the chain, not from the test.
for mg42_row in $MG42_IDENTITIES; do
  mg42_fn="${mg42_row%%|*}"; mg42_rest="${mg42_row#*|}"
  mg42_env="${mg42_rest%%|*}"; mg42_cred="${mg42_rest##*|}"
  mg42_live="${CUSTOM_PREFIX}:environment:${mg42_env}"
  mg42_legacy="${DEFAULT_PREFIX}:environment:${mg42_env}"

  # --- a credential ALREADY on the derived subject: ZERO mutations ---------
  mg42_reset
  MG42_GH_BODY="$CUSTOM_BODY"
  MG42_EXISTING="$mg42_live"
  MG42_EXISTING_NAMES="$mg42_cred"
  mg42_run "$mg42_fn"
  # Both halves: zero mutations alone would also be true of a run that died before
  # the reconciler, so the run must also complete and log the no-op.
  if [ "$MG42_STATUS" -eq 0 ] && [ -z "$MG42_MUTATIONS" ] \
     && printf '%s' "$MG42_LOG" | matches -F "subject matches): ${mg42_cred} (${mg42_live})"; then
    t_ok "${mg42_fn}: a RE-RUN over a credential already on the derived subject issues ZERO az mutations"
  else
    t_bad "${mg42_fn}: a re-run must leave the correct credential alone and say so (exit ${MG42_STATUS}, mutations: '${MG42_MUTATIONS}')"
  fi

  # --- the same credential on the old hard-coded subject ---------------------
  # The forward direction, so the no-op above is not a reconciler that never fires.
  mg42_reset
  MG42_GH_BODY="$CUSTOM_BODY"
  MG42_EXISTING="$mg42_legacy"
  MG42_EXISTING_NAMES="$mg42_cred"
  mg42_run "$mg42_fn"
  if [ "$MG42_STATUS" -eq 0 ] \
     && printf '%s\n' "$MG42_MUTATIONS" | matches '^DELETE' \
     && [ "$(mg42_created_subjects)" = "$mg42_live" ]; then
    t_ok "${mg42_fn}: a credential stuck on the old hardcoded subject is reconciled FORWARD to ${mg42_live}"
  else
    t_bad "${mg42_fn}: a stale hardcoded subject must be deleted and recreated on the derived subject (did: ${MG42_MUTATIONS})"
  fi
  printf '%s\n' "$MG42_MUTATIONS" | matches -F "\"subject\": \"${mg42_legacy}\"" \
    && t_bad "${mg42_fn}: recreated the credential on the HARDCODED subject — this is the reversion MG-42 removes" \
    || t_ok "${mg42_fn}: never writes the hardcoded subject back"
done

# The dev infra-apply credential, which a re-run must not revert, asserted on its
# own.
mg42_reset
MG42_GH_BODY="$CUSTOM_BODY"
MG42_EXISTING="${CUSTOM_PREFIX}:environment:${INFRA_APPLY_ENVIRONMENT}"
MG42_EXISTING_NAMES="github-infra-apply-${INFRA_APPLY_ENVIRONMENT}"
mg42_run bootstrap_infra_apply_identity
if [ "$MG42_STATUS" -eq 0 ] && [ -z "$MG42_MUTATIONS" ]; then
  t_ok "MG-42 AC: a bootstrap re-run does NOT revert the hand-corrected ${INFRA_APPLY_ENVIRONMENT} credential"
else
  t_bad "MG-42 AC: a re-run reverted or disturbed the hand-corrected ${INFRA_APPLY_ENVIRONMENT} credential (exit ${MG42_STATUS}, did: ${MG42_MUTATIONS})"
fi

# ===========================================================================
# GROUP 3: `|| exit 1` propagation at each call site
# ===========================================================================
# A die inside `$(federated_environment_subject ...)` runs in a subshell; without
# `|| exit 1` a caller with errexit suppressed would federate an empty subject.
# Each site is driven here, not just grep-counted.
for mg42_row in $MG42_IDENTITIES; do
  mg42_fn="${mg42_row%%|*}"

  mg42_reset
  MG42_POSE_PREFIX=""          # the prefix was never resolved
  mg42_run "$mg42_fn"
  if [ "$MG42_STATUS" -ne 0 ] \
     && printf '%s' "$MG42_LOG" | matches 'before resolve_oidc_subject_prefix' \
     && [ -z "$MG42_MUTATIONS" ]; then
    t_ok "${mg42_fn}: an UNRESOLVED prefix aborts the caller and federates nothing (the subshell die propagates)"
  else
    t_bad "${mg42_fn}: an unresolved prefix must abort the caller with nothing provisioned (exit ${MG42_STATUS}, mutations: '${MG42_MUTATIONS}')"
  fi
done

# The OTHER die inside the composer — an empty GitHub Environment name — driven
# through the three call sites whose environment is a scalar constant.
for mg42_pair in "bootstrap_deploy_identity APP_DEPLOY_ENVIRONMENT" \
                 "bootstrap_acceptance_peer_identity ACCEPTANCE_PEER_ENVIRONMENT" \
                 "bootstrap_infra_apply_identity INFRA_APPLY_ENVIRONMENT"; do
  set -- $mg42_pair
  mg42_fn="$1"; mg42_var="$2"
  # shellcheck disable=SC2034  # read by the eval that restores mg42_var below
  mg42_saved="$(eval "printf '%s' \"\$${mg42_var}\"")"
  mg42_reset
  MG42_POSE_PREFIX="$CUSTOM_PREFIX"
  eval "${mg42_var}=''"
  mg42_run "$mg42_fn"
  eval "${mg42_var}=\"\$mg42_saved\""
  if [ "$MG42_STATUS" -ne 0 ] && [ -z "$MG42_MUTATIONS" ]; then
    t_ok "${mg42_fn}: an EMPTY ${mg42_var} aborts the caller and federates nothing"
  else
    t_bad "${mg42_fn}: an empty ${mg42_var} must abort with nothing provisioned (exit ${MG42_STATUS}, mutations: '${MG42_MUTATIONS}')"
  fi
done

# ===========================================================================
# GROUP 4: an unprovable prefix provisions nothing
# ===========================================================================
# Asserted on the az call log, not on a message. Rows: another repository, a
# near-miss fork name, a 5xx/403/network outage, an unauthenticated CLI (whose
# 404s look like an unconfigured repo), and a non-JSON body.
mg42_case() {
  # usage: mg42_case "<label>" <body> <api-status> <auth-status> \
  #                  [<status-line>] [<stdout-body-on-failure>]
  # <status-line> defaults to a 200 and may be "" to model the no-response case
  # (DNS/proxy), where `gh api -i` prints no headers at all.
  local mg42_label="$1"
  mg42_reset
  MG42_GH_BODY="$2"; MG42_GH_STATUS="$3"; MG42_GH_AUTH="$4"
  MG42_GH_LINE="${5-HTTP/2.0 200 OK}"; MG42_GH_FAIL_BODY="${6-}"
  mg42_run bootstrap_oidc_identity bootstrap_deploy_identity bootstrap_acceptance_peer_identity bootstrap_infra_apply_identity
  if [ "$MG42_STATUS" -ne 0 ] && [ -z "$MG42_MUTATIONS" ]; then
    t_ok "unprovable prefix provisions NOTHING: ${mg42_label}"
  else
    t_bad "unprovable prefix must abort before provisioning: ${mg42_label} (exit ${MG42_STATUS}, mutations: '${MG42_MUTATIONS}')"
  fi
}
mg42_case "a prefix naming ANOTHER repository"        '{"sub_claim_prefix": "repo:attacker/'"${MG42_REPO}"'"}' 0 0
mg42_case "a look-alike fork of this repository"      '{"sub_claim_prefix": "repo:'"${MG42_OWNER}"'/'"${MG42_REPO}"'-fork"}' 0 0
mg42_case "a prefix carrying an extra claim segment"  '{"sub_claim_prefix": "repo:'"${GITHUB_REPO}"':ref:refs/heads/main"}' 0 0
mg42_case "a non-numeric owner id"                    '{"sub_claim_prefix": "repo:'"${MG42_OWNER}"'@abc/'"${MG42_REPO}"'"}' 0 0
mg42_case "HTTP 500 (an outage, not a configuration fact)" 'gh: Server Error (HTTP 500)' 1 0 'HTTP/2.0 500 Internal Server Error'
mg42_case "HTTP 403 (a permission error, not a fact)"      'gh: Forbidden (HTTP 403)' 1 0 'HTTP/2.0 403 Forbidden'
mg42_case "a network failure"                              'error connecting to api.github.com' 1 0 ''
mg42_case "an UNAUTHENTICATED gh (its 404s are ambiguous)" "$CUSTOM_BODY" 0 1
mg42_case "an unparseable response body"                   'not json at all' 0 0

# --- GROUP 4b: stderr text cannot trigger the fallback ----------------------
# Only the anchored `gh api -i` status line decides; a proxy page or a nested
# 404 whose text contains "HTTP 404" must federate nothing (zero CREATE, zero
# DELETE in the az log).
mg42_case "a 502 proxy page whose TEXT contains 'HTTP 404'" \
  '<html><title>Proxy Error</title>upstream said: HTTP 404</html>' 1 0 'HTTP/2.0 502 Bad Gateway'
mg42_case "a 500 whose diagnostic mentions a nested HTTP 404" \
  'gh: Server Error (HTTP 500); a dependent call returned HTTP 404' 1 0 'HTTP/2.0 500 Internal Server Error'
mg42_case "a 403 whose diagnostic mentions HTTP 404" \
  'gh: Forbidden (HTTP 403) — see HTTP 404 handling in the docs' 1 0 'HTTP/2.0 403 Forbidden'
mg42_case "a network failure whose text contains 'HTTP 404' (no status line at all)" \
  'error connecting to api.github.com (captive portal returned HTTP 404)' 1 0 ''
# ...and the BODY cannot spoof the status line either: only the FIRST line of the
# response is ever read as one.
mg42_case "a 500 whose BODY carries a verbatim '404 Not Found' status line" \
  'gh: Server Error (HTTP 500)' 1 0 'HTTP/2.0 500 Internal Server Error' \
  'HTTP/2.0 404 Not Found
{"message":"Not Found"}'
# ...and a near-miss status line is not an exact 404: the code is delimited.
mg42_case "a '4045' status code (not an exact 404)" \
  'gh: failed' 1 0 'HTTP/2.0 4045 Nonsense'
mg42_case "a 500 status line that MENTIONS a 404 mid-line" \
  'gh: failed' 1 0 'HTTP/2.0 500 upstream HTTP/2.0 404 Not Found'

# Control: an exact 404 status still falls back and provisions every identity on
# the default prefix, so the cases above are not passing because fallback is gone.
mg42_reset
MG42_GH_BODY='gh: Not Found (HTTP 404)'; MG42_GH_STATUS=1
MG42_GH_LINE='HTTP/2.0 404 Not Found'
MG42_GH_FAIL_BODY='{"message":"Not Found","documentation_url":"https://docs.github.com/rest"}'
mg42_run bootstrap_oidc_identity bootstrap_deploy_identity bootstrap_acceptance_peer_identity bootstrap_infra_apply_identity
if [ "$MG42_STATUS" -eq 0 ] \
   && [ "$(mg42_created_subjects | grep -c . || true)" -eq 4 ] \
   && [ "$(mg42_created_subjects | grep -cv "^${DEFAULT_PREFIX}:environment:" || true)" -eq 0 ]; then
  t_ok "a GENUINE exact-404 status still falls back and provisions all four identities on '${DEFAULT_PREFIX}' (the anchored check is not over-broad)"
else
  t_bad "an exact 404 status must still fall back to '${DEFAULT_PREFIX}' for all four identities (exit ${MG42_STATUS}, subjects: $(mg42_created_subjects | tr '\n' ' '))"
fi

# ...and a provable prefix does provision, so the cases above are not passing
# because the chain is broken.
mg42_reset
MG42_GH_BODY="$CUSTOM_BODY"
mg42_run bootstrap_oidc_identity bootstrap_deploy_identity bootstrap_acceptance_peer_identity bootstrap_infra_apply_identity
mg42_all_subjects="$(mg42_created_subjects | sort -u | tr '\n' ' ')"
if [ "$MG42_STATUS" -eq 0 ] \
   && [ "$(mg42_created_subjects | grep -c . || true)" -eq 4 ] \
   && [ "$(mg42_created_subjects | grep -cv "^${CUSTOM_PREFIX}:environment:" || true)" -eq 0 ]; then
  t_ok "positive control: a PROVABLE prefix provisions all four identities, every subject on the derived prefix"
else
  t_bad "a provable prefix must provision all four identities on the derived prefix (exit ${MG42_STATUS}, subjects: ${mg42_all_subjects})"
fi
# The three subjects are DISTINCT — one environment per identity, so no two
# identities can be assumed by the same token (MG-23 F8, under the MG-42 prefix).
[ "$(mg42_created_subjects | sort -u | grep -c . || true)" -eq 3 ] \
  && t_ok "the three identities federate three DISTINCT subjects under the derived prefix" \
  || t_bad "the three identities must federate distinct subjects (got: ${mg42_all_subjects})"

# ===========================================================================
# GROUP 5: `sub_claim_prefix` outranks `use_default`; the ambiguous branch dies
# ===========================================================================
# On this repository GitHub returns use_default:true together with a custom
# prefix (use_default describes the claim-key list), so letting use_default win
# resolves the broken `repo:<owner>/<repo>`. use_default:false with no readable
# prefix means a customization exists that could not be read, and dies like the
# GROUP 4 outages. `sub_claim_prefix` is not in GitHub's documented schema, so any
# response that omits it lands in that branch.

# --- the live fixture, end to end -------------------------------------------
# The verbatim body of
#   gh api repos/stevebargelt/meatgeekv2/actions/oidc/customization/sub
# as observed on the real repository; do not tidy it. Asserted through the whole
# chain, so a regression shows as the wrong string on the az command line.
MG42_LIVE_BODY='{"use_default":true,"use_immutable_subject":false,"sub_claim_prefix":"repo:stevebargelt@4857343/meatgeekv2@1304558512"}'
MG42_LIVE_PREFIX='repo:stevebargelt@4857343/meatgeekv2@1304558512'
mg42_reset
MG42_GH_BODY="$MG42_LIVE_BODY"
mg42_run bootstrap_infra_apply_identity
if [ "$MG42_STATUS" -eq 0 ] \
   && [ "$(mg42_created_subjects)" = "${MG42_LIVE_PREFIX}:environment:${INFRA_APPLY_ENVIRONMENT}" ]; then
  t_ok "the VERBATIM live 2026-07-27 response federates ${MG42_LIVE_PREFIX}:environment:${INFRA_APPLY_ENVIRONMENT} (use_default=true does NOT veto a present sub_claim_prefix)"
else
  t_bad "the live response must federate '${MG42_LIVE_PREFIX}:environment:${INFRA_APPLY_ENVIRONMENT}' (exit ${MG42_STATUS}, subject '$(mg42_created_subjects)')"
fi
# The specific regression, stated as its own assertion so the failure message
# names it: the default prefix must NEVER reach az for this body.
if printf '%s\n' "$MG42_MUTATIONS" | matches "${DEFAULT_PREFIX}:environment:"; then
  t_bad "the live response resolved to the DEFAULT prefix — this is the MG-42 outage re-caused by the MG-42 fix (mutations: ${MG42_MUTATIONS})"
else
  t_ok "the live response never federates the default prefix '${DEFAULT_PREFIX}' (the hand-corrected dev apply credential survives a re-run)"
fi
# ...and the idempotence that protects the live credential: a re-run against the
# credential already on the live subject must touch NOTHING.
mg42_reset
MG42_GH_BODY="$MG42_LIVE_BODY"
MG42_EXISTING="${MG42_LIVE_PREFIX}:environment:${INFRA_APPLY_ENVIRONMENT}"
MG42_EXISTING_NAMES="github-infra-apply-${INFRA_APPLY_ENVIRONMENT}"
mg42_run bootstrap_infra_apply_identity
if [ "$MG42_STATUS" -eq 0 ] && ! printf '%s\n' "$MG42_MUTATIONS" | matches -E '^(CREATE|DELETE) '; then
  t_ok "a re-run under the LIVE response leaves the hand-corrected credential untouched (no CREATE, no DELETE)"
else
  t_bad "a re-run under the live response must not touch the credential (exit ${MG42_STATUS}, mutations: '${MG42_MUTATIONS}')"
fi

# --- the ambiguous branch fails closed --------------------------------------
# Asserted as "it created nothing", as in GROUP 4.
mg42_ambiguous() {
  local mg42_label="$1" mg42_body="$2"
  mg42_reset
  MG42_GH_BODY="$mg42_body"
  mg42_run bootstrap_infra_apply_identity
  if [ "$MG42_STATUS" -ne 0 ] && [ -z "$MG42_MUTATIONS" ]; then
    t_ok "use_default=false with an unreadable prefix aborts with NOTHING provisioned: ${mg42_label}"
  else
    t_bad "use_default=false with an unreadable prefix must abort before provisioning: ${mg42_label} (exit ${MG42_STATUS}, mutations: '${MG42_MUTATIONS}')"
  fi
}
mg42_ambiguous "NO sub_claim_prefix key (GitHub's documented response shape)" \
  '{"use_default": false, "include_claim_keys": ["repo","context"]}'
mg42_ambiguous "an EMPTY sub_claim_prefix" \
  '{"use_default": false, "sub_claim_prefix": ""}'
mg42_ambiguous "a NULL sub_claim_prefix" \
  '{"use_default": false, "sub_claim_prefix": null}'

# The genuine default (use_default=true, no prefix) still falls back, so the
# cases above are not passing because every 200 dies.
mg42_reset
MG42_GH_BODY='{"use_default": true, "include_claim_keys": ["repo","context"]}'
mg42_run bootstrap_infra_apply_identity
if [ "$MG42_STATUS" -eq 0 ] \
   && [ "$(mg42_created_subjects)" = "${DEFAULT_PREFIX}:environment:${INFRA_APPLY_ENVIRONMENT}" ]; then
  t_ok "use_default=true with NO sub_claim_prefix still federates the DEFAULT prefix (the fail-closed branch is not over-broad)"
else
  t_bad "a genuine default response must federate '${DEFAULT_PREFIX}:environment:${INFRA_APPLY_ENVIRONMENT}' (exit ${MG42_STATUS}, subject '$(mg42_created_subjects)')"
fi

# --- the operator-visible signal ------------------------------------------
# The ambiguous case dies with a message naming what was seen, not a log line
# claiming the repository uses the default claim.
mg42_reset
MG42_GH_BODY='{"use_default": false, "include_claim_keys": ["repo","context"]}'
mg42_run bootstrap_infra_apply_identity
if printf '%s' "$MG42_LOG" | matches 'use_default=false' \
   && printf '%s' "$MG42_LOG" | matches -i 'NO readable sub_claim_prefix' \
   && ! printf '%s' "$MG42_LOG" | matches "uses GitHub's DEFAULT OIDC sub claim"; then
  t_ok "the ambiguous case dies naming what was read (use_default=false, no readable prefix) and no longer claims the repo uses the default sub claim"
else
  t_bad "the ambiguous-case message must name use_default=false and the unreadable prefix, and must not announce the default sub claim (log: $(printf '%s' "$MG42_LOG" | tail -3))"
fi
# ...and the genuine-default log line no longer overstates either: it reports the
# absent prefix as well as the flag.
mg42_reset
MG42_GH_BODY='{"use_default": true}'
mg42_run bootstrap_infra_apply_identity
if printf '%s' "$MG42_LOG" | matches 'no OIDC sub_claim_prefix'; then
  t_ok "the genuine-default log line reports BOTH halves of the fact (use_default=true AND no prefix returned)"
else
  t_bad "the genuine-default log line must state that no sub_claim_prefix was returned (log: $(printf '%s' "$MG42_LOG" | head -3))"
fi

printf -- '-----------------------------------------\n'
printf 'passed=%d failed=%d\n' "$t_pass" "$t_fail"
[ "$t_fail" -eq 0 ]
