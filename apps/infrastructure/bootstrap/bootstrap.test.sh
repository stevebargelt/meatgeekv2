#!/usr/bin/env bash
# Security and behaviour tests for bootstrap.sh. Pure bash, no Azure: sources
# bootstrap.sh (main is guarded, so it does not run) and asserts the V1-safety
# guard and the safety invariants. Run: bash bootstrap.test.sh
set -uo pipefail

# A text check that reads all of its input. Under pipefail, `producer | grep -q X`
# fails at random: grep -q exits at its first match, the producer gets SIGPIPE,
# and the pipeline returns 141. `matches` takes grep's arguments, reads to the
# end and returns grep's status.
matches() { grep "$@" >/dev/null; }

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BOOT="$DIR/bootstrap.sh"
SETUP="$DIR/../terraform-setup.sh"
pass=0; fail=0

# Source FIRST (main is guarded by BASH_SOURCE==0), then define the test
# helpers with distinct names — bootstrap.sh defines its own ok()/warn()/die(),
# so the tallying helpers must not collide with those.
# shellcheck disable=SC1090
source "$BOOT"

ok()   { pass=$((pass+1)); printf 'ok   - %s\n' "$1"; }
bad()  { fail=$((fail+1)); printf 'FAIL - %s\n' "$1"; }

# --- V1-safety guard: POSITIVE (valid V2 names accepted) --------------------
for name in "meatgeek-v2-tfstate-rg" "meatgeekv2tfstate" "meatgeek-v2-dev-rg"; do
  if assert_v2_name "test" "$name" 2>/dev/null; then ok "accepts V2 name: $name"
  else bad "should accept V2 name: $name"; fi
done

# --- V1-safety guard: NEGATIVE (wrong/legacy names REJECTED) ----------------
# This is the security-critical direction: the guard must refuse anything that
# is not unambiguously V2, and refuse known legacy V1 identifiers outright.
for name in \
  "meatgeekterraformstate" \
  "MeatGeek-Shared" \
  "meatgeek-shared-rg" \
  "meatgeek-dev-rg" \
  "terraformstate" \
  "" ; do
  if assert_v2_name "test" "$name" 2>/dev/null; then bad "should REJECT non-V2/legacy name: '$name'"
  else ok "rejects non-V2/legacy name: '$name'"; fi
done

if assert_v2_name "test" "meatgeek-v2-meatgeekterraformstate" 2>/dev/null; then
  bad "should REJECT name containing a legacy V1 identifier"
else ok "rejects V2-looking name that embeds a legacy V1 identifier"; fi

# --- Hard-safety invariant: NO terraform apply anywhere ---------------------
if grep -Eq 'terraform[[:space:]]+apply' "$BOOT" "$SETUP"; then
  bad "scripts must never invoke 'terraform apply'"
else ok "no 'terraform apply' in bootstrap.sh or terraform-setup.sh"; fi

# --- Least privilege: which identity may hold which write role --------------
# Only the dev infra-apply identity may hold Contributor, and only at its RG.
# Owner and User Access Administrator stay forbidden everywhere: UAA is the
# unconditioned superset of the conditioned RBAC-admin grant.
if grep -Eq '"(Owner|User Access Administrator)"' "$BOOT"; then
  bad "no identity may be granted Owner or User Access Administrator (found a literal role grant)"
else ok "no Owner / User Access Administrator grant anywhere in bootstrap.sh"; fi
if grep -q 'CI_PLAN_ROLE:-Reader' "$BOOT"; then ok "CI plan role defaults to Reader"
else bad "CI plan role should default to Reader"; fi

[ "${INFRA_APPLY_ROLE:-}" = "Contributor" ] \
  && ok "infra-apply role is stock Contributor (not Owner, not a custom superset)" \
  || bad "INFRA_APPLY_ROLE must be Contributor (got '${INFRA_APPLY_ROLE:-}')"
[ "${DEV_WORKLOAD_RG:-}" = "meatgeek-v2-dev-rg" ] \
  && ok "infra-apply blast radius is meatgeek-v2-dev-rg" \
  || bad "DEV_WORKLOAD_RG must be meatgeek-v2-dev-rg (got '${DEV_WORKLOAD_RG:-}')"
if assert_v2_name "resource group" "${DEV_WORKLOAD_RG:-}" 2>/dev/null; then
  ok "the infra-apply workload RG passes assert_v2_name (V1-safety guard)"
else bad "DEV_WORKLOAD_RG must pass assert_v2_name"; fi
if grep -Eq 'rg_scope="/subscriptions/\$\{sub_id\}/resourceGroups/\$\{DEV_WORKLOAD_RG\}"' "$BOOT" \
   && grep -Eq 'ensure_role_assignment[[:space:]]+"\$sp_id"[[:space:]]+ServicePrincipal[[:space:]]+"\$INFRA_APPLY_ROLE"[[:space:]]+"\$rg_scope"' "$BOOT"; then
  ok "Contributor is granted ONLY at the dev resource-group scope"
else bad "the infra-apply Contributor grant must be scoped to /resourceGroups/\${DEV_WORKLOAD_RG}"; fi
# ...and the apply identity gets NO subscription-scoped grant of any kind. The
# ONLY subscription-scoped grant in this file is the plan identity's Reader.
sub_scoped_grants="$(sed -e ':a' -e '/\\$/N; s/\\\n/ /; ta' "$BOOT" \
  | grep -E '^[[:space:]]*ensure_(conditioned_)?role_assignment[[:space:]]' \
  | grep -F '"/subscriptions/${sub_id}"' || true)"
if [ "$(printf '%s' "$sub_scoped_grants" | grep -c 'CI_PLAN_ROLE' || true)" -eq 1 ] \
   && [ "$(printf '%s\n' "$sub_scoped_grants" | grep -c . || true)" -eq 1 ]; then
  ok "exactly ONE subscription-scoped grant exists and it is the plan identity's Reader"
else bad "the only subscription-scoped grant may be the plan identity's \$CI_PLAN_ROLE; found: ${sub_scoped_grants}"; fi

# ===========================================================================
# The recovery-approval environment is created explicitly, not auto-created
# ===========================================================================
# An auto-created environment has no protection rules, so the recovery approval
# would be a no-op that still reads like a gate. Bootstrap must create it with a
# required reviewer and verify that protection.
[ "${RECOVERY_APPROVAL_ENVIRONMENT:-}" = "development-infra-apply-recovery" ] \
  && ok "the recovery-approval environment is named explicitly in bootstrap" \
  || bad "RECOVERY_APPROVAL_ENVIRONMENT must be development-infra-apply-recovery (got '${RECOVERY_APPROVAL_ENVIRONMENT:-}')"
# It is an APPROVAL-ONLY environment: nothing federates it, so it must NOT be in
# the OIDC federation list (that would mint trust for a human-only gate).
case " $GITHUB_ENVIRONMENTS " in
  *" ${RECOVERY_APPROVAL_ENVIRONMENT:-development-infra-apply-recovery} "*)
    bad "the recovery-approval environment must NOT be federated — it holds a human, not an identity";;
  *) ok "the recovery-approval environment is verified, not federated (no OIDC trust)";;
esac
# ===========================================================================
# D1/D2: the apply identity's exact grants and exactly one federated credential
# ===========================================================================
# Exact-set checks: a contains-check would miss a fourth grant or a second
# credential added later.
apply_fn="$(awk '/^bootstrap_infra_apply_identity\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT" \
  | grep -v '^[[:space:]]*#')"

# D1: exactly three grants: Contributor @ RG, RBAC Administrator @ RG
# (conditioned), Storage Blob Data Contributor @ the tfstate-dev container.
# Nothing at subscription scope, nothing touching Graph.
apply_grants="$(printf '%s\n' "$apply_fn" \
  | grep -E '^[[:space:]]*ensure_(conditioned_)?role_assignment[[:space:]]' \
  | sed 's/^[[:space:]]*//' | sed 's/[[:space:]]*\\$//')"
apply_grant_count="$(printf '%s\n' "$apply_grants" | grep -c '[^[:space:]]' || true)"
if [ "$apply_grant_count" -eq 3 ]; then
  ok "D1: the apply identity has EXACTLY 3 role grants (no fourth grant crept in)"
else bad "D1: the apply identity must have exactly 3 role grants, found ${apply_grant_count}: $(printf '%s' "$apply_grants" | tr '\n' '|')"; fi
if printf '%s\n' "$apply_grants" | matches 'ensure_role_assignment "\$sp_id" ServicePrincipal "\$INFRA_APPLY_ROLE" "\$rg_scope"'; then
  ok "D1: Contributor is granted at the dev-RG scope"
else bad "D1: the apply identity must hold \$INFRA_APPLY_ROLE at \$rg_scope"; fi
if printf '%s\n' "$apply_grants" | matches 'ensure_conditioned_role_assignment'; then
  ok "D1: RBAC-Admin is granted through the CONDITIONED helper"
else bad "D1: the apply identity's RBAC-Admin grant must go through ensure_conditioned_role_assignment"; fi
if printf '%s\n' "$apply_grants" | matches 'ensure_role_assignment "\$sp_id" ServicePrincipal "Storage Blob Data Contributor" "\$container_scope"'; then
  ok "D1: Storage Blob Data Contributor is granted at the CONTAINER scope only"
else bad "D1: the apply identity's state role must be container-scoped"; fi
# No subscription-scoped grant anywhere in the apply path (F18: no subscription
# scope is a load-bearing precondition of the whole threat model).
if printf '%s\n' "$apply_grants" | matches '"/subscriptions/\${sub_id}"'; then
  bad "D1: the apply identity must hold NO subscription-scoped grant (F18 closed escalation path)"
else ok "D1: the apply identity holds no subscription-scoped grant (F18)"; fi

# D2: exactly one federated credential, to the apply environment, then pruned.
# The recovery environment is not federated: its job performs no Azure login.
apply_creds="$(printf '%s\n' "$apply_fn" | grep -c 'ensure_federated_credential' || true)"
if [ "$apply_creds" -eq 1 ]; then
  ok "D2: the apply identity creates EXACTLY ONE federated credential"
else bad "D2: the apply identity must create exactly one federated credential (found ${apply_creds})"; fi
# Assert both the `env` binding and the subject shape: the subject alone would
# pass if `env` were rebound.
if printf '%s\n' "$apply_fn" | matches 'local env="\$INFRA_APPLY_ENVIRONMENT"'; then
  ok "D2: the apply identity's environment is bound to \$INFRA_APPLY_ENVIRONMENT"
else bad "D2: bootstrap_infra_apply_identity must bind env to \$INFRA_APPLY_ENVIRONMENT"; fi
# The subject comes from the proven live prefix, never a `repo:${GITHUB_REPO}`
# literal, which reverted this credential on every re-run.
if printf '%s\n' "$apply_fn" | matches 'subject="\$(federated_environment_subject "\$env")"'; then
  ok "D2: the apply credential's subject is composed from the DERIVED prefix for ${INFRA_APPLY_ENVIRONMENT}"
else bad "D2: the apply credential subject must be \$(federated_environment_subject \"\$env\") — MG-42"; fi
if printf '%s\n' "$apply_fn" | matches 'prune_unexpected_federated_credentials'; then
  ok "D2: the apply identity prunes every credential outside its expected set"
else bad "D2: the apply identity must prune unexpected federated credentials"; fi
case " $GITHUB_ENVIRONMENTS " in
  *" ${RECOVERY_APPROVAL_ENVIRONMENT:-development-infra-apply-recovery} "*)
    bad "D2: the recovery environment must NOT be federated — it holds a human, not an identity";;
  *) ok "D2: the recovery environment stays approval-only and unfederated";;
esac

# ===========================================================================
# D7: no blind identity selection
# ===========================================================================
# Display names are not unique in Entra, so `[0]` could attach trust and grants to
# the wrong service principal.
if grep -q '^az_discover_unique()' "$BOOT"; then
  ok "D7: az_discover_unique exists"
else bad "D7: bootstrap must define az_discover_unique"; fi
# The only legitimate `[0]` projections are the two read-backs in
# ensure_conditioned_role_assignment (`[0].condition` -o tsv and `[0]` -o json),
# where the az_discover_unique `[].id` lookup just above has proven uniqueness.
# Two assertions: (a) every `[0]` is one of those two shapes, and (b) every one
# sits inside ensure_conditioned_role_assignment, where the proof is.
zeroth_projections="$(grep -nE -- "--query [\"'][[]0[]]" "$BOOT" || true)"
disallowed_zeroth="$(printf '%s\n' "$zeroth_projections" \
  | grep -v '^[[:space:]]*$' \
  | grep -vE -- '--query "\[0\]\.condition" -o tsv' \
  | grep -vE -- '--query "\[0\]" -o json' || true)"
if [ -n "$disallowed_zeroth" ]; then
  bad "D7: no first-element projection may remain for object lookups — every identity lookup must project ALL matches so ambiguity is visible. Offending: ${disallowed_zeroth}"
else ok "D7: every first-element projection is one of the two uniqueness-proven read-back shapes"; fi

# (b) LOCATION: all of them are inside ensure_conditioned_role_assignment.
d7_cond_fn="$(awk '/^ensure_conditioned_role_assignment\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT")"
d7_total="$(printf '%s\n' "$zeroth_projections" | grep -c . || true)"
d7_in_fn="$(printf '%s\n' "$d7_cond_fn" | grep -cE -- "--query [\"'][[]0[]]" || true)"
if [ "$d7_total" -eq "$d7_in_fn" ]; then
  ok "D7: all ${d7_total} first-element projections sit inside ensure_conditioned_role_assignment (where uniqueness is proven)"
else bad "D7: a first-element projection escaped ensure_conditioned_role_assignment — ${d7_total} in the file but only ${d7_in_fn} in the function, so at least one has no uniqueness proof above it"; fi
UNIQ_LOG="$(mktemp)"
az() { printf 'id-one\nid-two\n'; }
if ( az_discover_unique "duplicate test app" az ad app list --display-name X --query '[].appId' -o tsv ) >"$UNIQ_LOG" 2>&1; then
  bad "D7: az_discover_unique must DIE when more than one object matches (it returned: $(cat "$UNIQ_LOG"))"
else
  if grep -q 'AMBIGUOUS' "$UNIQ_LOG"; then
    ok "D7: az_discover_unique dies on >1 match, naming the duplicates"
  else bad "D7: the >1-match failure must name the ambiguity (got: $(cat "$UNIQ_LOG"))"; fi
fi
# ...and ZERO matches is still a legitimate "absent" that returns empty, so
# create-if-absent callers keep working.
az() { printf ''; }
if [ -z "$(az_discover_unique "absent test app" az ad app list --display-name X --query '[].appId' -o tsv)" ]; then
  ok "D7: az_discover_unique returns empty for zero matches (absent -> caller creates)"
else bad "D7: zero matches must return empty, not an error"; fi
az() { printf 'only-one\n'; }
if [ "$(az_discover_unique "single test app" az ad app list --display-name X --query '[].appId' -o tsv)" = "only-one" ]; then
  ok "D7: az_discover_unique returns the single match unchanged"
else bad "D7: a single match must be returned verbatim"; fi
unset -f az
rm -f "$UNIQ_LOG"

# ===========================================================================
# D8: create paths use the returned id, never a re-lookup by display name
# ===========================================================================
# The id `az ad app create --query appId` / `az ad sp create --query id` returns is
# immune to duplicate names and to replication lag.
if grep -q 'az ad app create --display-name "\$app_name" --query appId -o tsv' "$BOOT"; then
  ok "D8: app creation uses the appId the CREATE returned"
else bad "D8: app creation must use the appId returned by az ad app create"; fi
if grep -q 'az ad sp create --id "\$app_id" --query id -o tsv' "$BOOT"; then
  ok "D8: SP creation uses the object id the CREATE returned"
else bad "D8: SP creation must use the id returned by az ad sp create"; fi
# No create is immediately followed by a display-name re-lookup of the same thing.
if grep -A3 'az ad app create --display-name' "$BOOT" | matches 'az ad app list --display-name'; then
  bad "D8: a create must not be followed by a display-name re-lookup (replication lag + duplicate names)"
else ok "D8: no create path re-lists by display name afterwards"; fi

# --- D5: both environments are explicitly created and verified -------------
if grep -q '^ensure_deployment_environment()' "$BOOT"; then
  ok "D5: bootstrap defines ensure_deployment_environment"
else bad "D5: bootstrap must define ensure_deployment_environment"; fi
if grep -qE '^[[:space:]]+ensure_deployment_environment "\$INFRA_APPLY_ENVIRONMENT" no$' "$BOOT"; then
  ok "D5: main() creates+verifies the APPLY environment with NO required reviewer"
else bad "D5: main() must call ensure_deployment_environment \"\$INFRA_APPLY_ENVIRONMENT\" no"; fi
if grep -qE '^[[:space:]]+ensure_deployment_environment "\$RECOVERY_APPROVAL_ENVIRONMENT" yes$' "$BOOT"; then
  ok "D5: main() creates+verifies the RECOVERY environment WITH a required reviewer"
else bad "D5: main() must call ensure_deployment_environment \"\$RECOVERY_APPROVAL_ENVIRONMENT\" yes"; fi

# Comment lines stripped: the function's comments describe every control, so
# grepping prose would pass a body with the control deleted.
env_fn="$(awk '/^ensure_deployment_environment\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT" \
  | grep -v '^[[:space:]]*#')"
# It must CREATE (PUT is create-or-update, so it also repairs an environment
# GitHub already auto-created without protection) ...
if printf '%s' "$env_fn" | matches -- '--method PUT'; then
  ok "D5: the environment is created/repaired via an explicit PUT"
else bad "D5: ensure_deployment_environment must PUT the environment (create-or-update)"; fi
# ...pin deployments to main ONLY, for BOTH environments...
if printf '%s' "$env_fn" | matches 'deployment-branch-policies' \
   && printf '%s' "$env_fn" | matches 'name=main'; then
  ok "D5: a main-only custom deployment branch policy is applied"
else bad "D5: ensure_deployment_environment must add a main-only deployment branch policy"; fi
# ...verified by READ-BACK as EXACTLY ONE policy named main (a PUT that returned
# 200 is not evidence, and two policies is not "main only").
if printf '%s' "$env_fn" | matches 'EXACTLY ONE deployment branch policy'; then
  ok "D5: the branch policy is read back and required to be exactly one named 'main'"
else bad "D5: ensure_deployment_environment must verify exactly one 'main' branch policy by read-back"; fi
# ...with a REQUIRED REVIEWER on the recovery path only...
if printf '%s' "$env_fn" | matches 'reviewers'; then
  ok "D5: a required reviewer is configured when requested"
else bad "D5: ensure_deployment_environment must configure a required reviewer for want_reviewer=yes"; fi
# ...and the apply environment must have NO reviewer: a stray one silently stops
# automatic reconciliation.
if printf '%s' "$env_fn" | matches 'must have NONE'; then
  ok "D5: the AUTOMATIC apply environment is verified to have NO required reviewer"
else bad "D5: ensure_deployment_environment must FAIL when the automatic apply environment carries a required reviewer"; fi
# An empty reviewer id must FAIL rather than produce an approval gate that
# approves everything.
if printf '%s' "$env_fn" | matches 'EMPTY GitHub reviewer id'; then
  ok "D5: an empty/unresolvable reviewer id fails loud (no reviewer-less approval gate)"
else bad "D5: ensure_deployment_environment must refuse to create an approval environment with no reviewer"; fi
# A verification that cannot run is NOT a pass.
if grep -q 'required_reviewers' "$BOOT"; then
  ok "D5: the protection rules are READ BACK from the live API (required_reviewers)"
else bad "D5: bootstrap must read back the live required_reviewers protection rule"; fi

# --- D6: BOTH statuses gate the DEV_TF_BACKEND_READY banner -----------------
# Reporting only one status would let the other ship unprotected behind a green
# summary.
if grep -q 'APPLY_ENV_STATUS' "$BOOT" && grep -q 'RECOVERY_ENV_STATUS' "$BOOT" \
   && grep -q 'BLOCKING PRE-ACTIVATION CHECK NOT SATISFIED' "$BOOT"; then
  ok "D6: both environment statuses are recorded and surfaced as a BLOCKING pre-activation check"
else bad "D6: bootstrap must record APPLY_ENV_STATUS and RECOVERY_ENV_STATUS and block activation on them"; fi
if grep -qE 'if \[ "\$APPLY_ENV_STATUS" != "PROTECTED" \] \|\| \[ "\$RECOVERY_ENV_STATUS" != "PROTECTED" \]' "$BOOT"; then
  ok "D6: the activation banner requires BOTH statuses to be PROTECTED"
else bad "D6: the DEV_TF_BACKEND_READY banner must require BOTH APPLY_ENV_STATUS and RECOVERY_ENV_STATUS to be PROTECTED"; fi
if printf '%s' "$env_fn" | matches 'DEV_TF_BACKEND_READY'; then
  ok "D6: the failure path names DEV_TF_BACKEND_READY as the thing that must not be set"
else bad "D6: the environment failure path must state that DEV_TF_BACKEND_READY must not be set true"; fi

# --- The RBAC-administrator grant is always conditioned ---------------------
# Unconditioned at RG scope, it lets the apply identity grant itself any role.
# It must be reachable only through the conditioned helper.
[ "${INFRA_APPLY_RBAC_ROLE:-}" = "Role Based Access Control Administrator" ] \
  && ok "the RBAC-admin role name is the stock built-in role" \
  || bad "INFRA_APPLY_RBAC_ROLE must be 'Role Based Access Control Administrator'"
if grep -Eq 'ensure_conditioned_role_assignment[[:space:]]+"\$sp_id"[[:space:]]+ServicePrincipal' "$BOOT" \
   && grep -Eq '"\$INFRA_APPLY_RBAC_ROLE"[[:space:]]+"\$rg_scope"[[:space:]]+"\$condition"' "$BOOT"; then
  ok "RBAC-admin is granted via ensure_conditioned_role_assignment with a condition"
else bad "the RBAC-admin grant must go through ensure_conditioned_role_assignment with a condition argument"; fi
if sed -e ':a' -e '/\\$/N; s/\\\n/ /; ta' "$BOOT" \
   | grep -E '^[[:space:]]*ensure_role_assignment[[:space:]]' | matches 'INFRA_APPLY_RBAC_ROLE'; then
  bad "the RBAC-admin role must never be granted via the UNCONDITIONED ensure_role_assignment"
else ok "RBAC-admin never flows through the unconditioned role-assignment helper"; fi

# --- OIDC: subjects are per GitHub Environment, never branch-scoped -----------
# Assert on federated_environment_subject, the one place a subject is built.
if grep -q '^federated_environment_subject()' "$BOOT" \
   && grep -q "printf '%s:environment:%s'" "$BOOT"; then
  ok "federated subject is scoped per GitHub Environment (composed by federated_environment_subject)"
else bad "federated subject must be environment-scoped, composed by federated_environment_subject"; fi
if grep -Eq 'subject.*:ref:refs/heads' "$BOOT"; then
  bad "federated subject must NOT be a bare branch ref"
else ok "no branch-ref-only federated subject"; fi
# The one repository-claim subject is the zero-role agent-verify identity's
# (#723): `ref:refs/heads` appears in code only in its claim list, its composer
# and its credential-name map, all of which accept main alone.
ref_code_lines="$(grep -vE '^[[:space:]]*#' "$BOOT" | grep -F 'ref:refs/heads' \
  | grep -vE '^AGENT_VERIFY_CLAIMS="ref:refs/heads/main pull_request"$' \
  | grep -vE '^[[:space:]]+ref:refs/heads/main(\|pull_request)?\)' \
  | grep -vE "AGENT_VERIFY_CLAIMS\" = \"ref:refs/heads/main pull_request\"" \
  | grep -vE '^[[:space:]]+\|\| die ' | grep -vE '^[[:space:]]+\*\) die ' || true)"
[ -z "$ref_code_lines" ] \
  && ok "#723: a branch-ref claim appears only in the agent-verify identity's claim list, composer and checks (main alone)" \
  || bad "#723: no code outside the agent-verify identity may name a branch ref (found: ${ref_code_lines})"
# Exact set of subject-building functions: a new ref-scoped helper would gate
# trust by branch instead of by environment protection. The one exception is the
# agent-verify composer, which accepts only main and pull_request (tested below).
subject_fns="$(grep -Eo '^[a-z_]*subject[a-z_]*\(\)' "$BOOT" | sort | tr '\n' ' ')"
expected_subject_fns="assert_oidc_subject_prefix() federated_agent_verify_subject() federated_environment_subject() resolve_oidc_subject_prefix() "
[ "$subject_fns" = "$expected_subject_fns" ] \
  && ok "MG-42: exactly four subject functions exist — validate, resolve, compose per environment, compose the agent-verify claims" \
  || bad "MG-42: subject functions must be exactly '${expected_subject_fns}' (got '${subject_fns}')"

# --- OIDC subject consistency: bootstrap subjects == workflow environments ----
# A subject built for `dev` while the job declares `environment: development`
# never matches. bootstrap.sh is sourced, so GITHUB_ENVIRONMENTS, tf_env_for and
# state_container_for are callable here.

# ===========================================================================
# One GitHub Environment per identity (ADR 0016)
# ===========================================================================
# A shared subject let a one-line client-id edit turn a read-only job into an
# apply. D3: exactly these three environments are federated, as an exact set, so
# a re-added dev plan environment fails. The approval-only recovery environment
# is the fourth and is deliberately absent: adding it would mint it an identity.
expected_envs="development development-infra-apply production"
actual_envs="$(printf '%s\n' $GITHUB_ENVIRONMENTS | sort | tr '\n' ' ' | sed 's/ $//')"
if [ "$actual_envs" = "$expected_envs" ]; then
  ok "D3: GITHUB_ENVIRONMENTS is EXACTLY {development, development-infra-apply, production}"
else bad "D3: GITHUB_ENVIRONMENTS must be exactly '${expected_envs}' (got '${actual_envs}')"; fi
case " $GITHUB_ENVIRONMENTS " in
  *" dev "*) bad "GITHUB_ENVIRONMENTS must not federate bare 'dev' (workflows use long names; subjects would never match)";;
  *) ok "no stale bare-'dev' GitHub Environment federated";;
esac
# There is NO dev plan identity and NO dev plan environment: PR validation is
# credentialless. A re-added one would restore a PR-reachable path to tfstate-dev
# and its live IoT Hub SAS keys.
case " $GITHUB_ENVIRONMENTS $PLAN_IDENTITY_ENVIRONMENTS " in
  *"-infra-plan "*) bad "D3: no dev plan environment may be federated — PR validation is credentialless (re-adding one restores a PR-reachable path to tfstate-dev)";;
  *) ok "D3: no dev plan environment is federated (PR validation holds no identity)";;
esac

# GITHUB_ENVIRONMENTS must be derived from the variables the identity functions
# read, and consumed by a fail-closed check, or the assertions above describe a
# map the bootstrap does not build.
if grep -Eq '^GITHUB_ENVIRONMENTS="\$\(' "$BOOT"; then
  ok "D3: GITHUB_ENVIRONMENTS is DERIVED from the variables federation actually reads (not a drifting literal)"
else bad "D3: GITHUB_ENVIRONMENTS must be derived from PLAN_IDENTITY_ENVIRONMENTS / APP_DEPLOY_ENVIRONMENT / INFRA_APPLY_ENVIRONMENT, not written out by hand"; fi
if grep -q '^assert_federated_environment_map()' "$BOOT" \
   && grep -Eq '^[[:space:]]+assert_federated_environment_map$' "$BOOT"; then
  ok "D3: assert_federated_environment_map exists AND is called from main (the map is enforced, not just declared)"
else bad "D3: the environment/subject map must be enforced by a check that main actually calls"; fi

# Behavioural: two identities on one environment must die. ACCEPTANCE_PEER_ENVIRONMENT
# follows APP_DEPLOY_ENVIRONMENT, so this is the collision check itself, not the
# peer's equality check.
if ( APP_DEPLOY_ENVIRONMENT="$INFRA_APPLY_ENVIRONMENT" \
     ACCEPTANCE_PEER_ENVIRONMENT="$INFRA_APPLY_ENVIRONMENT" \
     assert_federated_environment_map >/dev/null 2>&1 ); then
  bad "D3: two identities federating the SAME environment must DIE (that is the F8 collision)"
else ok "D3: an environment-map COLLISION fails closed (F8 cannot silently return)"; fi
# ...and the un-collided real map passes, so the check is not vacuously failing.
if ( assert_federated_environment_map >/dev/null 2>&1 ); then
  ok "D3: the shipped environment map passes its own collision check"
else bad "D3: the shipped environment map must pass assert_federated_environment_map"; fi
# An EMPTY environment name would build the subject 'repo:<repo>:environment:'.
if ( INFRA_APPLY_ENVIRONMENT="" assert_federated_environment_map >/dev/null 2>&1 ); then
  bad "D3: an EMPTY federated environment name must DIE (it yields a subject matching nothing, or something unintended)"
else ok "D3: an empty federated environment name fails closed"; fi
# The RECOVERY environment holds a human; federating it would make it a machine.
if ( GITHUB_ENVIRONMENTS="$GITHUB_ENVIRONMENTS $RECOVERY_APPROVAL_ENVIRONMENT" \
     assert_federated_environment_map >/dev/null 2>&1 ); then
  bad "D3: federating the RECOVERY approval environment must DIE (it is the human gate on a destructive apply)"
else ok "D3: the recovery approval environment is refused federation (stays human-only)"; fi

# The PLAN identity list is PROD ONLY. The prod plan identity survives because
# infra-deploy-prod.yml still logs in as it under `production`.
if [ "$PLAN_IDENTITY_ENVIRONMENTS" = "production" ]; then
  ok "D3: PLAN_IDENTITY_ENVIRONMENTS is exactly 'production' (no dev plan identity)"
else bad "D3: PLAN_IDENTITY_ENVIRONMENTS must be exactly 'production' (got '${PLAN_IDENTITY_ENVIRONMENTS}')"; fi
case " $PLAN_IDENTITY_ENVIRONMENTS " in
  *" development "*) bad "the plan identity must NOT federate the bare 'development' environment (that is the app-deploy identity's; sharing it re-opens the F8 privilege collapse)";;
  *) ok "plan identity does NOT federate the bare 'development' environment";;
esac
case " $PLAN_IDENTITY_ENVIRONMENTS " in
  *" production "*) ok "plan identity federates 'production' (prod plan/read)";;
  *) bad "the prod plan identity must federate 'production'";;
esac
# The APPLY identity federates its own environment and nothing else...
[ "${INFRA_APPLY_ENVIRONMENT:-}" = "development-infra-apply" ] \
  && ok "apply identity federates 'development-infra-apply'" \
  || bad "INFRA_APPLY_ENVIRONMENT must be development-infra-apply (got '${INFRA_APPLY_ENVIRONMENT:-}')"
case " $PLAN_IDENTITY_ENVIRONMENTS " in
  *" ${INFRA_APPLY_ENVIRONMENT:-development-infra-apply} "*)
    bad "the apply environment must NOT also be federated to the plan identity (a plan job could then apply)";;
  *) ok "the apply environment is federated to the apply identity ALONE";;
esac
# ...and the bare `development` environment belongs to the APP-DEPLOY identity alone.
[ "${APP_DEPLOY_ENVIRONMENT:-}" = "development" ] \
  && ok "app-deploy identity federates the bare 'development' environment" \
  || bad "APP_DEPLOY_ENVIRONMENT must be development (got '${APP_DEPLOY_ENVIRONMENT:-}')"
if [ "${APP_DEPLOY_ENVIRONMENT:-}" != "${INFRA_APPLY_ENVIRONMENT:-}" ]; then
  ok "app-deploy and infra-apply federate DIFFERENT environments (no shared subject)"
else bad "app-deploy and infra-apply must not share a GitHub Environment"; fi
# The two dev identities must get distinct subjects under either prefix: the
# prefix is read at run time, so run the real composer with both.
for probe_prefix in \
  "repo:${GITHUB_REPO}" \
  "repo:${GITHUB_REPO%%/*}@4857343/${GITHUB_REPO##*/}@1304558512"; do
  dev_subjects="$( (
      OIDC_SUBJECT_PREFIX="$probe_prefix"
      federated_environment_subject "$INFRA_APPLY_ENVIRONMENT"; printf '\n'
      federated_environment_subject "$APP_DEPLOY_ENVIRONMENT"; printf '\n'
    ) 2>/dev/null | sort -u | grep -c .)"
  [ "$dev_subjects" -eq 2 ] \
    && ok "the two dev identities present two DISTINCT OIDC subjects under prefix '${probe_prefix}'" \
    || bad "the dev apply / app-deploy identities must present two distinct subjects under '${probe_prefix}' (got $dev_subjects)"
done

# --- GITHUB_REPO is a committed constant, not env-overridable ---------------
# It is the OIDC trust root: an inherited value would re-point every identity.
if grep -Eq 'GITHUB_REPO="\$\{GITHUB_REPO:-' "$BOOT"; then
  bad "GITHUB_REPO must NOT read an env override (it is the OIDC trust root)"
else ok "GITHUB_REPO is a committed constant, not env-overridable (F16)"; fi
if grep -Eq '^GITHUB_REPO="[A-Za-z0-9._-]+/[A-Za-z0-9._-]+"$' "$BOOT"; then
  ok "GITHUB_REPO is a literal owner/repo constant"
else bad "GITHUB_REPO must be a literal owner/repo constant"; fi
# The environment map is likewise not env-overridable.
for v in GITHUB_ENVIRONMENTS STATE_ENVIRONMENTS PLAN_IDENTITY_ENVIRONMENTS; do
  if grep -Eq "${v}=\"\\\$\\{${v}:-" "$BOOT"; then
    bad "${v} must NOT read an env override (an injected environment mints an unreviewed trust)"
  else ok "${v} is a committed constant, not env-overridable"; fi
done

# ===========================================================================
# The OIDC subject prefix is read from GitHub, then proven against GITHUB_REPO
# ===========================================================================
# This org's tokens carry `repo:<owner>@<owner-id>/<repo>@<repo-id>`, so a
# hard-coded `repo:<owner>/<repo>` matches nothing (AADSTS700213). Reading part of
# the trust binding from an API is safe only if every prefix that cannot be proven
# dies, so most tests below are negative.

# The prefix global exists, starts empty, and is not env-overridable, like
# GITHUB_REPO.
if grep -Eq '^OIDC_SUBJECT_PREFIX=""$' "$BOOT"; then
  ok "MG-42: OIDC_SUBJECT_PREFIX starts EMPTY (unresolved until proven)"
else bad "MG-42: OIDC_SUBJECT_PREFIX must be declared empty and resolved at run time"; fi
if grep -Eq 'OIDC_SUBJECT_PREFIX="\$\{OIDC_SUBJECT_PREFIX:-' "$BOOT"; then
  bad "MG-42: OIDC_SUBJECT_PREFIX must NOT read an env override (it is half the OIDC trust binding)"
else ok "MG-42: OIDC_SUBJECT_PREFIX is not env-overridable (F16 applies to it too)"; fi
# Comments stripped for the call-site counts below: the helper's `usage:` line
# quotes the call shape.
boot_code="$(grep -vE '^[[:space:]]*#' "$BOOT")"
# No call site may still interpolate the hardcoded literal — that IS the bug.
if printf '%s\n' "$boot_code" | matches 'subject="repo:${GITHUB_REPO}:environment:'; then
  bad "MG-42: no federated subject may be built from a hardcoded 'repo:\${GITHUB_REPO}' literal"
else ok "MG-42: no hardcoded 'repo:\${GITHUB_REPO}:environment:' subject literal remains"; fi
# ALL FOUR identities compose through the helper — plan/read, app-deploy,
# acceptance peer (HAR-61), apply.
subject_call_sites="$(printf '%s\n' "$boot_code" \
  | grep -c 'subject="\$(federated_environment_subject "\$env")"' || true)"
[ "$subject_call_sites" -eq 4 ] \
  && ok "MG-42: all FOUR federated subjects (plan, app-deploy, acceptance peer, apply) compose from the derived prefix" \
  || bad "MG-42: expected 4 federated_environment_subject call sites, found ${subject_call_sites}"
# A bare assignment would swallow the helper's die inside `$( )` and federate a
# bogus subject anyway.
if [ "$(printf '%s\n' "$boot_code" \
        | grep -c 'subject="\$(federated_environment_subject "\$env")" || exit 1' || true)" -eq 4 ]; then
  ok "MG-42: every subject composition carries '|| exit 1' (a die cannot be swallowed)"
else bad "MG-42: every 'subject=\$(federated_environment_subject …)' must carry '|| exit 1'"; fi
# Resolution happens in main BEFORE any identity is provisioned, so an
# unprovable prefix aborts while nothing has been created.
main_body_mg42="$(awk '/^main\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT" | grep -vE '^[[:space:]]*#')"
resolve_line="$(printf '%s\n' "$main_body_mg42" | grep -n 'resolve_oidc_subject_prefix' | head -1 | cut -d: -f1)"
first_identity="$(printf '%s\n' "$main_body_mg42" | grep -n 'bootstrap_[a-z_]*identity' | head -1 | cut -d: -f1)"
if [ -n "$resolve_line" ] && [ -n "$first_identity" ] && [ "$resolve_line" -lt "$first_identity" ]; then
  ok "MG-42: main() resolves the subject prefix BEFORE provisioning any identity"
else bad "MG-42: main() must call resolve_oidc_subject_prefix before the first bootstrap_*_identity"; fi

# --- assert_oidc_subject_prefix: POSITIVE (shapes that name THIS repo) ------
mg42_owner="${GITHUB_REPO%%/*}"
mg42_repo="${GITHUB_REPO##*/}"
for p in \
  "repo:${GITHUB_REPO}" \
  "repo:${mg42_owner}@4857343/${mg42_repo}@1304558512" \
  "repo:${mg42_owner}@4857343/${mg42_repo}" \
  "repo:${mg42_owner}/${mg42_repo}@1304558512"; do
  if ( assert_oidc_subject_prefix "$p" "test" >/dev/null 2>&1 ); then
    ok "MG-42: accepts a prefix naming this repo: ${p}"
  else bad "MG-42: should ACCEPT the prefix '${p}' (it names ${GITHUB_REPO})"; fi
done

# --- assert_oidc_subject_prefix: negative cases ------------------------------
# Each, if accepted, would federate this stack's identities to a subject the
# committed trust root does not name.
for p in \
  "repo:attacker/${mg42_repo}" \
  "repo:${mg42_owner}/${mg42_repo}-fork" \
  "repo:${mg42_owner}-evil/${mg42_repo}" \
  "repo:attacker@1/${mg42_repo}@2" \
  "repo:${mg42_owner}/${mg42_repo}:ref:refs/heads/main" \
  "repo:${mg42_owner}/${mg42_repo}:job_workflow_ref:x" \
  "repo:${mg42_owner}@abc/${mg42_repo}" \
  "repo:${mg42_owner}/${mg42_repo}@" \
  "repo:${mg42_repo}" \
  "${GITHUB_REPO}" \
  "" ; do
  if ( assert_oidc_subject_prefix "$p" "test" >/dev/null 2>&1 ); then
    bad "MG-42: must REJECT the prefix '${p}' (it does not unambiguously name ${GITHUB_REPO})"
  else ok "MG-42: rejects a prefix that does not name this repo: '${p}'"; fi
done

# --- resolve_oidc_subject_prefix against a stubbed gh ------------------------
# `gh` is a shell function here (no network, no credentials), which
# `command -v gh` also finds.
#
#   usage: mg42_resolve <api-stdout-or-stderr> <api-exit> [<auth-exit>] \
#                       [<status-line>] [<extra-stdout-on-failure>]
# Echoes the resolved prefix, or nothing with a non-zero exit when the resolution
# dies. The stub prints a status line as `gh api -i` does (default 200; "" models
# no response at all). <extra-stdout-on-failure> is the error body, so a case can
# hide a fake status line in it.
#
# Every local is mg42_-prefixed: bash locals are dynamically scoped, and a bare
# `status_line` here would be shadowed by the resolver's own local, so every case
# would "pass" by dying.
mg42_resolve() {
  local mg42_api_out="$1" mg42_api_status="$2" mg42_auth_status="${3:-0}"
  local mg42_status_line="${4-HTTP/2.0 200 OK}" mg42_fail_body="${5-}"
  (
    gh() {
      case "${1:-}" in
        auth) return "$mg42_auth_status" ;;
        api)  if [ -n "$mg42_status_line" ]; then
                printf '%s\r\n' "$mg42_status_line"
                printf 'content-type: application/json; charset=utf-8\r\n'
                printf '\r\n'
              fi
              if [ "$mg42_api_status" -eq 0 ]; then printf '%s' "$mg42_api_out"
              else printf '%s' "$mg42_api_out" >&2; printf '%s' "$mg42_fail_body"; fi
              return "$mg42_api_status" ;;
      esac
      return 0
    }
    resolve_oidc_subject_prefix >/dev/null 2>&1 || exit 1
    printf '%s' "$OIDC_SUBJECT_PREFIX"
  )
}

mg42_custom="repo:${mg42_owner}@4857343/${mg42_repo}@1304558512"
# 1. A CUSTOM prefix is HONOURED — the whole point of MG-42. This is the live
#    2026-07-27 response shape.
got="$(mg42_resolve "{\"use_default\": false, \"include_claim_keys\": [\"repo\"], \"sub_claim_prefix\": \"${mg42_custom}\"}" 0)" || got="DIED"
[ "$got" = "$mg42_custom" ] \
  && ok "MG-42: a CUSTOM sub_claim_prefix is honoured (${got})" \
  || bad "MG-42: a custom sub_claim_prefix must be honoured (expected '${mg42_custom}', got '${got}')"
# ...and the composed subject is the one the workflow job actually presents.
got_subject="$( ( OIDC_SUBJECT_PREFIX="$mg42_custom"; federated_environment_subject "$INFRA_APPLY_ENVIRONMENT" ) 2>/dev/null )"
[ "$got_subject" = "${mg42_custom}:environment:${INFRA_APPLY_ENVIRONMENT}" ] \
  && ok "MG-42: the apply subject composes to ${got_subject} (matches the presented token)" \
  || bad "MG-42: apply subject must be '${mg42_custom}:environment:${INFRA_APPLY_ENVIRONMENT}' (got '${got_subject}')"
# 1b. The live fixture: the verbatim body of
#       gh api repos/stevebargelt/meatgeekv2/actions/oidc/customization/sub
#     as observed on the real repository. Do not tidy it. `use_default` is true
#     AND a custom prefix is present; a resolver that lets use_default veto the
#     prefix would resolve the broken `repo:stevebargelt/meatgeekv2`.
mg42_live_body='{"use_default":true,"use_immutable_subject":false,"sub_claim_prefix":"repo:stevebargelt@4857343/meatgeekv2@1304558512"}'
mg42_live_prefix="repo:stevebargelt@4857343/meatgeekv2@1304558512"
got="$(mg42_resolve "$mg42_live_body" 0)" || got="DIED"
[ "$got" = "$mg42_live_prefix" ] \
  && ok "MG-42: the VERBATIM live 2026-07-27 response resolves to ${mg42_live_prefix} (use_default=true does NOT veto the prefix)" \
  || bad "MG-42: the live response must resolve to '${mg42_live_prefix}' (got '${got}') — use_default must not override a present sub_claim_prefix"
got_subject="$( ( OIDC_SUBJECT_PREFIX="$mg42_live_prefix"; federated_environment_subject "$INFRA_APPLY_ENVIRONMENT" ) 2>/dev/null )"
[ "$got_subject" = "repo:stevebargelt@4857343/meatgeekv2@1304558512:environment:development-infra-apply" ] \
  && ok "MG-42: the live prefix composes the apply subject ${got_subject} (the string the token actually carries)" \
  || bad "MG-42: the live prefix must compose 'repo:stevebargelt@4857343/meatgeekv2@1304558512:environment:development-infra-apply' (got '${got_subject}')"
# 2. use_default=true with no prefix is the default. Both halves are needed: 1b
#    carries a prefix and resolves the other way.
got="$(mg42_resolve '{"use_default": true}' 0)" || got="DIED"
[ "$got" = "repo:${GITHUB_REPO}" ] \
  && ok "MG-42: use_default=true AND no sub_claim_prefix falls back to the DEFAULT prefix (repo:${GITHUB_REPO})" \
  || bad "MG-42: use_default=true with no prefix must fall back to 'repo:${GITHUB_REPO}' (got '${got}')"
# 3. No prefix with use_default=false means a customization exists that could not
#    be read, which dies like a 403 or a 5xx.
for mg42_unreadable in \
  '{"use_default": false, "include_claim_keys": []}' \
  '{"use_default": false, "include_claim_keys": ["repo","context"]}' \
  '{"use_default": false, "sub_claim_prefix": ""}' \
  '{"use_default": false, "sub_claim_prefix": null}'; do
  got="$(mg42_resolve "$mg42_unreadable" 0)" || got="DIED"
  [ "$got" = "DIED" ] \
    && ok "MG-42: use_default=false with an UNREADABLE sub_claim_prefix fails closed: ${mg42_unreadable}" \
    || bad "MG-42: '${mg42_unreadable}' must abort (a customization exists, its prefix is unreadable), not resolve to '${got}'"
done
# 4. An exact 404 status is "no customization", the one failure read as a fact.
#    Kept so the anti-spoof checks below cannot be over-broad.
got="$(mg42_resolve 'gh: Not Found (HTTP 404)' 1 0 'HTTP/2.0 404 Not Found')" || got="DIED"
[ "$got" = "repo:${GITHUB_REPO}" ] \
  && ok "MG-42: an exact 404 STATUS (no customization configured) falls back to the DEFAULT prefix" \
  || bad "MG-42: a 404 status must fall back to 'repo:${GITHUB_REPO}' (got '${got}')"
# 5. Any other gh failure is an outage and dies. Rows are
#    <status-line>|<stderr>; an empty status line is the no-response case.
while IFS='|' read -r mg42_line mg42_err; do
  [ -n "$mg42_err" ] || continue
  got="$(mg42_resolve "$mg42_err" 1 0 "$mg42_line")" || got="DIED"
  [ "$got" = "DIED" ] \
    && ok "MG-42: a non-404 gh failure FAILS CLOSED, never falls back: ${mg42_err}" \
    || bad "MG-42: '${mg42_err}' must abort, not resolve to '${got}'"
done <<'MG42_FAILURES'
HTTP/2.0 500 Internal Server Error|gh: Server Error (HTTP 500)
HTTP/2.0 403 Forbidden|gh: Forbidden (HTTP 403)
|error connecting to api.github.com
HTTP/2.0 429 Too Many Requests|gh: API rate limit exceeded (HTTP 429)
MG42_FAILURES
# 5b. stderr merely containing "HTTP 404" (a proxy page, a nested 404) must not
#     take the fallback: only the anchored status line decides.
#     Rows: <status-line>|<stderr containing "HTTP 404">
while IFS='|' read -r mg42_line mg42_err; do
  [ -n "$mg42_err" ] || continue
  got="$(mg42_resolve "$mg42_err" 1 0 "$mg42_line")" || got="DIED"
  [ "$got" = "DIED" ] \
    && ok "MG-42-R2: a non-404 failure whose TEXT contains 'HTTP 404' fails closed: ${mg42_err}" \
    || bad "MG-42-R2: '${mg42_err}' is not a 404 — it must abort, not resolve to '${got}' (unanchored substring match on gh's diagnostic)"
done <<'MG42_SUBSTRING_404'
HTTP/2.0 502 Bad Gateway|<html><title>Proxy Error</title>upstream said: HTTP 404</html>
HTTP/2.0 500 Internal Server Error|gh: Server Error (HTTP 500); a dependent call returned HTTP 404
HTTP/2.0 403 Forbidden|gh: Forbidden (HTTP 403) — see HTTP 404 handling in the docs
|error connecting to api.github.com (captive portal returned HTTP 404)
MG42_SUBSTRING_404
# 5c. ...and the body cannot spoof the status: a 5xx whose body contains a
#     '404 Not Found' status line still dies.
got="$(mg42_resolve 'gh: Server Error (HTTP 500)' 1 0 'HTTP/2.0 500 Internal Server Error' \
  'HTTP/2.0 404 Not Found
{"message":"Not Found"}')" || got="DIED"
[ "$got" = "DIED" ] \
  && ok "MG-42-R2: a status line inside the response BODY cannot spoof the real status" \
  || bad "MG-42-R2: a body-embedded '404 Not Found' status line must not be read as the response status (got '${got}')"
# 5d. A near-miss status line is not a 404 either: the code is delimited, so
#     '4045' and a 404 mentioned mid-line both fail closed.
for mg42_line in 'HTTP/2.0 4045 Nonsense' 'HTTP/2.0 500 upstream HTTP/2.0 404 Not Found' 'not a status line at all'; do
  got="$(mg42_resolve 'gh: failed' 1 0 "$mg42_line")" || got="DIED"
  [ "$got" = "DIED" ] \
    && ok "MG-42-R2: a near-miss status line fails closed: '${mg42_line}'" \
    || bad "MG-42-R2: '${mg42_line}' is not an exact 404 status — must abort, not resolve to '${got}'"
done
# 6. An UNAUTHENTICATED gh aborts BEFORE the api read — otherwise its 404s are
#    indistinguishable from "no customization configured".
got="$(mg42_resolve "{\"sub_claim_prefix\": \"${mg42_custom}\"}" 0 1)" || got="DIED"
[ "$got" = "DIED" ] \
  && ok "MG-42: an UNAUTHENTICATED gh fails closed (a 404 must not be read as 'no customization')" \
  || bad "MG-42: an unauthenticated gh must abort (got '${got}')"
# 7. A prefix naming ANOTHER REPOSITORY aborts. This is the trust-root attack the
#    validation exists for: it would re-point every identity, dev apply included.
got="$(mg42_resolve '{"sub_claim_prefix": "repo:attacker/meatgeekv2"}' 0)" || got="DIED"
[ "$got" = "DIED" ] \
  && ok "MG-42: a prefix naming ANOTHER repository fails closed (F16 trust root preserved)" \
  || bad "MG-42: a foreign-repo prefix must abort, not resolve to '${got}'"
# 8. Malformed JSON is not "no customization" either.
got="$(mg42_resolve 'not json at all' 0)" || got="DIED"
[ "$got" = "DIED" ] \
  && ok "MG-42: an unparseable customization response fails closed" \
  || bad "MG-42: unparseable JSON must abort, not resolve to '${got}'"

# --- federated_environment_subject fails closed on unusable input ------------
# An unresolved prefix would compose ':environment:<env>'.
if ( OIDC_SUBJECT_PREFIX="" federated_environment_subject "development" >/dev/null 2>&1 ); then
  bad "MG-42: composing a subject before the prefix is resolved must DIE"
else ok "MG-42: composing a subject before the prefix is resolved fails closed"; fi
# An EMPTY environment would compose '<prefix>:environment:'.
if ( OIDC_SUBJECT_PREFIX="repo:${GITHUB_REPO}" federated_environment_subject "" >/dev/null 2>&1 ); then
  bad "MG-42: composing a subject for an EMPTY environment must DIE"
else ok "MG-42: composing a subject for an empty environment fails closed"; fi

# --- State containers stay exactly tfstate-dev / tfstate-prod ---------------
# STATE_ENVIRONMENTS keeps the container loop off the GitHub Environment names, so
# it cannot diverge from backend-{dev,prod}.hcl.
[ "$STATE_ENVIRONMENTS" = "development production" ] \
  && ok "state containers are driven by STATE_ENVIRONMENTS (development production) only" \
  || bad "STATE_ENVIRONMENTS must be exactly 'development production' (got '$STATE_ENVIRONMENTS')"
if grep -q 'for env in $STATE_ENVIRONMENTS; do' "$BOOT"; then
  ok "the state-container loop iterates STATE_ENVIRONMENTS, not GITHUB_ENVIRONMENTS"
else bad "the state-container loop must iterate STATE_ENVIRONMENTS (else new GitHub Environments mint bogus containers)"; fi
if grep -q 'for env in $PLAN_IDENTITY_ENVIRONMENTS; do' "$BOOT"; then
  ok "the plan-identity loop iterates PLAN_IDENTITY_ENVIRONMENTS"
else bad "the plan-identity loop must iterate PLAN_IDENTITY_ENVIRONMENTS"; fi
# Every state environment resolves to exactly one of the two committed containers.
state_containers="$(for e in $STATE_ENVIRONMENTS; do state_container_for "$e"; done | sort -u | tr '\n' ' ')"
[ "$state_containers" = "tfstate-dev tfstate-prod " ] \
  && ok "state containers are exactly tfstate-dev + tfstate-prod (backend-{dev,prod}.hcl)" \
  || bad "state containers must be exactly 'tfstate-dev tfstate-prod' (got '$state_containers')"
# ...and EVERY federated GitHub Environment maps onto one of them, so no
# environment can ever imply a third container.
for e in $GITHUB_ENVIRONMENTS; do
  case "$(state_container_for "$e")" in
    tfstate-dev|tfstate-prod) ok "D4: GitHub Environment '$e' maps to a committed state container ($(state_container_for "$e"))" ;;
    *) bad "D4: GitHub Environment '$e' maps to an UNKNOWN state container '$(state_container_for "$e")'" ;;
  esac
done
[ "$(tf_env_for development)" = "dev" ]  && ok "tf_env_for development -> dev"  || bad "tf_env_for development must map to dev"
[ "$(tf_env_for production)"  = "prod" ] && ok "tf_env_for production -> prod" || bad "tf_env_for production must map to prod"

# Cross-check the workflow YAML: every `environment:` a job declares must be one
# the bootstrap federates. Globbed, so a new workflow is covered automatically.
WF_DIR="$DIR/../../../.github/workflows"
STAGED_WF_DIR="$DIR/../../../.github/staged-workflows"
if [ -d "$WF_DIR" ]; then
  # Per job: a job that calls azure/login must bind a federated environment, or its
  # subject matches nothing; a job that never logs in should not need one. Comment
  # lines are stripped first, so prose cannot flip either verdict.
  wf_pairs="$(
    for wf in "$WF_DIR"/*.yml "$STAGED_WF_DIR"/*.yml; do
      [ -f "$wf" ] || continue
      # #908: a staged copy is the version its merge installs, so it replaces
      # the installed file of the same name. An if, not a case: bash 3.2 cannot
      # parse a case pattern inside this command substitution.
      if [ "${wf%/*}" = "$WF_DIR" ] && [ -f "$STAGED_WF_DIR/${wf##*/}" ]; then
        continue
      fi
      grep -vE '^[[:space:]]*#' "$wf" | awk -v file="$(basename "$wf")" '
        function emit() { if (job != "" && env != "") printf "%s|%s|%s|%d\n", file, job, env, azure }
        /^jobs:/ { injobs = 1; next }
        injobs && /^  [A-Za-z0-9_-]+:[[:space:]]*$/ {
          emit(); job = $1; sub(/:$/, "", job); env = ""; azure = 0; next
        }
        injobs && /^[[:space:]]*environment:[[:space:]]*[A-Za-z0-9_-]+[[:space:]]*$/ { env = $2 }
        injobs && /azure\/login/ { azure = 1 }
        END { emit() }
      '
    done
  )"
  [ -n "$wf_pairs" ] || bad "no workflow environment: declarations found to cross-check"
  while IFS='|' read -r wf_file wf_job e is_azure; do
    [ -z "$e" ] && continue
    federated=0
    case " $GITHUB_ENVIRONMENTS " in *" $e "*) federated=1 ;; esac
    if [ "$is_azure" = "1" ]; then
      [ "$federated" -eq 1 ] \
        && ok "${wf_file}:${wf_job} authenticates to Azure in '$e', which the bootstrap federates" \
        || bad "${wf_file}:${wf_job} calls azure/login in environment '$e', which has NO bootstrap federated credential (the OIDC subject would not match)"
    else
      # A job without azure/login binds an environment only for its protection rules
      # (an approval gate or a pre-flight guard), so whether that environment is also
      # federated is not asserted; it is only reported.
      if [ "$federated" -eq 1 ]; then
        ok "${wf_file}:${wf_job} binds federated environment '$e' for its protection rules only (no azure/login in this job)"
      else
        ok "${wf_file}:${wf_job} binds '$e' as an approval-only gate (no federated credential, no Azure identity)"
      fi
    fi
  done <<< "$wf_pairs"
  # --- D9: ci.yml is credentialless --------------------------------------------
  # The PR-reachable workflow binds no environment, holds no id-token permission
  # and performs no Azure login. #908: the staged ci.yml while one exists, the
  # version its pull request's merge installs.
  CI_WF="$WF_DIR/ci.yml"
  [ -f "$STAGED_WF_DIR/ci.yml" ] && CI_WF="$STAGED_WF_DIR/ci.yml"
  if grep -qE '^[[:space:]]*environment:' "$CI_WF"; then
    bad "D9: ci.yml must declare NO environment at all — PR validation is credentialless (found: $(grep -nE '^[[:space:]]*environment:' "$CI_WF" | tr '\n' ' '))"
  else
    ok "D9: ci.yml binds NO GitHub Environment (PR validation is credentialless)"
  fi
  if grep -q 'id-token' "$CI_WF"; then
    bad "D9: ci.yml must contain no id-token permission — without it GitHub cannot mint an OIDC token for any job in this workflow"
  else
    ok "D9: ci.yml grants no OIDC token permission anywhere"
  fi
  if grep -q 'azure/login' "$CI_WF"; then
    bad "D9: ci.yml must not call azure/login — the PR path authenticates to nothing"
  else
    ok "D9: ci.yml never calls azure/login"
  fi
  # The runtime counterpart: the credentialless property is also PROVEN at job
  # runtime, not merely absent from the YAML.
  if grep -q 'assert-credentialless.sh' "$CI_WF"; then
    ok "D9: ci.yml runs the runtime credentialless assertion"
  else
    bad "D9: ci.yml must run scripts/assert-credentialless.sh to prove the property at runtime"
  fi
else
  bad "workflow dir not found for OIDC subject cross-check: $WF_DIR"
fi

# --- No client secret is created (OIDC = no long-lived secret) --------------
if grep -Eq 'az ad (app|sp) credential (reset|create)' "$BOOT"; then
  bad "must not mint a client secret for the OIDC identity"
else ok "no client secret minted for the OIDC identity"; fi

# --- One AAD app per environment ---------------------------------------------
# Per-environment display names, so dev and prod never share a service principal.
if grep -q 'app_name="${AAD_APP_NAME}-${tfenv}"' "$BOOT"; then
  ok "per-environment AAD application (separate SP per env)"
else bad "AAD application must be per-environment (…-\${tfenv}), not shared"; fi

# --- State RBAC is container-scoped, not whole-account -----------------------
# Otherwise one environment's identity could reach the other's state.
if grep -q '/blobServices/default/containers/${container}' "$BOOT"; then
  ok "state blob role is scoped to the env's container only"
else bad "state blob role must be scoped per-env container, not whole account"; fi
# Exactly one whole-account blob-role grant: the operator's User grant, because
# creating a container is an account-level data-plane operation. No SP gets one.
whole_acct_scopes="$(grep -Ec 'ensure_role_assignment[[:space:]].*[[:space:]]"\$state_sa_id"([[:space:]]|$|\\)' "$BOOT" || true)"
if [ "${whole_acct_scopes:-0}" -eq 1 ] \
   && grep -Eq 'ensure_role_assignment[[:space:]]+"\$operator_oid"[[:space:]]+User[[:space:]]+"Storage Blob Data Contributor"[[:space:]]+"\$state_sa_id"' "$BOOT" \
   && grep -q 'signed-in-user' "$BOOT"; then
  ok "only the operator holds a whole-account blob grant (item 2); SP grants stay container-scoped"
else bad "the only whole-account blob-role grant may be the operator's User grant (item 2); SP state grants must be container-scoped"; fi

# --- Per-env state CONTAINERS (isolation): tfstate-<env> ---------------------
if grep -q 'state_container_for() { echo "tfstate-' "$BOOT"; then
  ok "per-environment state containers (tfstate-<env>)"
else bad "state containers must be per-environment (tfstate-<env>)"; fi

# --- No storage account key on argv (process listings would show it) -----------
# Container calls use `--auth-mode login`, backed by the operator's Storage Blob
# Data grant. Searched with comments stripped, through a here-string rather than a
# `grep -v | grep -q` pipe, which can SIGPIPE under pipefail.
BOOT_NONCOMMENT="$(grep -vE '^[[:space:]]*#' "$BOOT")"
if grep -q -- '--account-key' <<<"$BOOT_NONCOMMENT"; then
  bad "no storage account key may appear on the command line (leaks via argv)"
else ok "no storage account key on argv (no --account-key)"; fi
if grep -q 'az storage account keys list' <<<"$BOOT_NONCOMMENT"; then
  bad "bootstrap must not fetch a storage account key for container ops"
else ok "bootstrap does not fetch a storage account key"; fi
if grep -q -- '--auth-mode login' <<<"$BOOT_NONCOMMENT"; then
  ok "container ops use AAD data-plane auth (--auth-mode login), no secret on argv"
else bad "container ops must use --auth-mode login (no account key on argv)"; fi
# The operator's Storage Blob Data grant, so --auth-mode login works: a
# User-principal assignment through ensure_role_assignment.
if grep -q 'signed-in-user' "$BOOT" \
   && grep -Eq 'ensure_role_assignment[[:space:]]+"\$operator_oid"[[:space:]]+User[[:space:]]+"Storage Blob Data Contributor"' "$BOOT"; then
  ok "operator granted Storage Blob Data Contributor for AAD container ops"
else bad "operator must get a Storage Blob DATA role so --auth-mode login can create containers"; fi

# --- terraform-setup.sh: no 'local backend' guidance, points to bootstrap ---
if grep -Eqi 'local backend' "$SETUP"; then bad "terraform-setup.sh still advertises a local backend"
else ok "terraform-setup.sh has no local-backend guidance"; fi
if grep -q 'backend-config=environments/backend-' "$SETUP"; then
  ok "terraform-setup.sh directs to a -backend-config init"
else bad "terraform-setup.sh must direct to -backend-config init"; fi
if grep -q 'bootstrap.sh' "$SETUP" && grep -q 'bootstrap-runbook.md' "$SETUP"; then
  ok "terraform-setup.sh points at bootstrap.sh + the runbook"
else bad "terraform-setup.sh must point at bootstrap.sh + the runbook"; fi
if grep -Eq '(Run|run):[[:space:]]*terraform init[[:space:]]*$' "$SETUP"; then
  bad "terraform-setup.sh still recommends a bare 'terraform init'"
else ok "no bare 'terraform init' recommendation in terraform-setup.sh"; fi

# ===========================================================================
# The subscription-derived state-account name helper
# ===========================================================================
HELPER="$DIR/../scripts/state-account-name.sh"
if [ -f "$HELPER" ]; then
  # EXERCISE the helper: a sample uuid must yield a <=24-char lowercase-alnum
  # storage-account name that also passes the V1-safety guard.
  san="$(bash "$HELPER" "12345678-1234-1234-1234-123456789abc" 2>/dev/null || true)"
  if [ -n "$san" ] && [ "${#san}" -le 24 ] && printf '%s' "$san" | matches -E '^[a-z0-9]{3,24}$'; then
    ok "state-account-name.sh emits a <=24-char lowercase-alnum name ($san)"
  else
    bad "state-account-name.sh must emit a <=24-char lowercase-alnum name (got '$san')"
  fi
  if assert_v2_name "state account" "$san" 2>/dev/null; then
    ok "derived state-account name passes assert_v2_name (V1-safety guard)"
  else
    bad "derived state-account name must pass assert_v2_name"
  fi
  # Determinism: the SAME subscription id must always derive the SAME name
  # (single source of truth — no drift between bootstrap, workflows, runbook).
  san2="$(bash "$HELPER" "12345678-1234-1234-1234-123456789abc" 2>/dev/null || true)"
  if [ "$san" = "$san2" ]; then ok "state-account name derivation is deterministic (no drift)"
  else bad "state-account name derivation must be deterministic"; fi
  # The prefix is a fixed committed constant: an inherited STATE_ACCOUNT_PREFIX must
  # be ignored, or bootstrap and the workflows could derive different names.
  san_env="$(STATE_ACCOUNT_PREFIX="somethingelse00" \
       bash "$HELPER" "12345678-1234-1234-1234-123456789abc" 2>/dev/null || true)"
  if [ "$san_env" = "$san" ]; then
    ok "state-account-name.sh prefix is NOT env-overridable (STATE_ACCOUNT_PREFIX ignored)"
  else
    bad "state-account-name.sh prefix must be fixed, not env-overridable (env-set derived '$san_env' != '$san')"
  fi
  # The fixed prefix must be exactly the committed literal.
  if printf '%s' "$san" | matches '^meatgeekv2tf'; then
    ok "derived state-account name uses the fixed 'meatgeekv2tf' prefix"
  else
    bad "derived state-account name must start with the fixed 'meatgeekv2tf' prefix (got '$san')"
  fi
else
  bad "state-account-name.sh helper not found: $HELPER"
fi

# bootstrap.sh must DERIVE the state-account name via the single helper, not a
# hardcoded literal (the old always-taken 'meatgeekv2tfstate').
if grep -q 'scripts/state-account-name.sh' "$BOOT"; then
  ok "bootstrap sources the single state-account-name helper"
else bad "bootstrap must source scripts/state-account-name.sh"; fi
if grep -q 'STATE_STORAGE_ACCOUNT="$(state_account_name' "$BOOT"; then
  ok "state-account name is subscription-derived (state_account_name)"
else bad "state-account name must be derived via state_account_name"; fi
if grep -q 'STATE_STORAGE_ACCOUNT:-meatgeekv2tfstate' "$BOOT"; then
  bad "state-account default must not be the hardcoded meatgeekv2tfstate literal"
else ok "no hardcoded meatgeekv2tfstate default (derived instead)"; fi

# No STATE_STORAGE_ACCOUNT override path: no env-seeded default and no
# `if [ -z ... ]` that would keep an inherited value.
if grep -Eq 'STATE_STORAGE_ACCOUNT="\$\{STATE_STORAGE_ACCOUNT:-' "$BOOT"; then
  bad "STATE_STORAGE_ACCOUNT must not read an env override (single-source derivation)"
else ok "no STATE_STORAGE_ACCOUNT env override (name is always derived)"; fi
if grep -Eq 'if \[ -z "\$\{STATE_STORAGE_ACCOUNT' "$BOOT"; then
  bad "state-account derivation must be unconditional (no override-preserving guard)"
else ok "state-account name is derived unconditionally (no override guard)"; fi

# ===========================================================================
# Two distinct dev identities: plan/read vs deploy
# ===========================================================================
if grep -q 'app_name="${AAD_DEPLOY_APP_NAME}-${tfenv}"' "$BOOT"; then
  ok "dev app-deployment identity is a separate AAD app (distinct SP)"
else bad "dev app-deployment identity must be a separate AAD app (…-\${tfenv})"; fi
# The base display names of plan vs deploy identities must differ (globals are
# in scope because bootstrap.sh is sourced above).
if [ "${AAD_APP_NAME:-}" != "${AAD_DEPLOY_APP_NAME:-}" ] && [ -n "${AAD_DEPLOY_APP_NAME:-}" ]; then
  ok "plan vs deploy identity base names differ (${AAD_APP_NAME} != ${AAD_DEPLOY_APP_NAME})"
else bad "plan and deploy identities must use distinct base display names"; fi

# The deploy identity's publish role (Website Contributor, scoped to the Function
# App alone) is created by Terraform in root main.tf, in the apply that creates the
# app, so assert it there; the bootstrap must emit the SP object id.
ROOT_MAIN="$DIR/../main.tf"
ROOT_VARS="$DIR/../variables.tf"
if grep -q 'DEPLOY_APP_ROLE:-Website Contributor' "$BOOT"; then
  ok "deploy identity role defaults to Website Contributor (publish-scoped)"
else bad "deploy identity role must default to Website Contributor"; fi
# The Terraform publish role assignment targets the Function App id with the
# Website Contributor role.
if grep -q 'functions_app_deploy_publisher' "$ROOT_MAIN" \
   && grep -A6 'functions_app_deploy_publisher' "$ROOT_MAIN" | matches 'role_definition_name = "Website Contributor"' \
   && grep -A6 'functions_app_deploy_publisher' "$ROOT_MAIN" | matches 'scope *= module.azure_functions.function_app_id'; then
  ok "Terraform grants Website Contributor scoped to the Function App id ONLY"
else bad "Terraform must grant Website Contributor scoped to module.azure_functions.function_app_id"; fi
# The Terraform publish assignment is GUARDED by the object-id var so an empty
# value still validates/plans (count → 0).
if grep -A6 'functions_app_deploy_publisher' "$ROOT_MAIN" | matches 'count .*app_deploy_principal_object_id != ""'; then
  ok "Terraform publish assignment guarded by app_deploy_principal_object_id (empty → skipped)"
else bad "Terraform publish assignment must be guarded (count) on app_deploy_principal_object_id being non-empty"; fi
if grep -A6 'functions_app_deploy_publisher' "$ROOT_MAIN" | matches '/subscriptions/'; then
  bad "publish role must not be scoped to a subscription"
else ok "no subscription-scoped grant for the deploy publish role"; fi
# The object-id variable exists and defaults to empty (so a bare plan validates).
if grep -q 'variable "app_deploy_principal_object_id"' "$ROOT_VARS" \
   && grep -A5 'variable "app_deploy_principal_object_id"' "$ROOT_VARS" | matches 'default *= ""'; then
  ok "app_deploy_principal_object_id variable exists and defaults to empty"
else bad "app_deploy_principal_object_id variable must exist with an empty default"; fi
# The deploy identity's state access is read-only: Storage Blob Data Reader on the
# dev container, not the whole account.
if grep -Eq 'ensure_role_assignment[[:space:]]+"\$sp_id"[[:space:]]+ServicePrincipal[[:space:]]+"Storage Blob Data Reader"[[:space:]]+"\$container_scope"' "$BOOT"; then
  ok "deploy identity gets Storage Blob Data READER on state (read-only, container-scoped)"
else bad "deploy identity must get read-only state access (Storage Blob Data Reader) via ensure_role_assignment, container-scoped"; fi
if grep -q 'AZURE_APP_DEPLOY_CLIENT_ID' "$BOOT"; then
  ok "bootstrap emits AZURE_APP_DEPLOY_CLIENT_ID for the app-deploy job"
else bad "bootstrap must emit AZURE_APP_DEPLOY_CLIENT_ID"; fi
# The SP object id is emitted as a labelled coordinate, so the operator sets
# app_deploy_principal_object_id in dev.tfvars before the apply.
if grep -q 'AZURE_APP_DEPLOY_PRINCIPAL_OBJECT_ID' "$BOOT" \
   && grep -q 'app_deploy_principal_object_id' "$BOOT"; then
  ok "bootstrap emits AZURE_APP_DEPLOY_PRINCIPAL_OBJECT_ID + names the tfvars key"
else bad "bootstrap must emit the app-deploy SP object id coordinate (AZURE_APP_DEPLOY_PRINCIPAL_OBJECT_ID)"; fi
# Prod deployment identity is an EXPLICIT MG-25 gap, not silently created here.
if grep -q 'MG-25' "$BOOT"; then
  ok "prod app-deployment identity is documented as an explicit MG-25 gap"
else bad "prod app-deployment identity must be documented as an MG-25 gap"; fi

# ===========================================================================
# The dev API auth registration (access_as_user)
# ===========================================================================
if grep -q 'DEV_API_SCOPE_NAME:-access_as_user' "$BOOT"; then
  ok "dev API registration exposes the access_as_user delegated scope"
else bad "dev API registration must expose access_as_user"; fi
if grep -q 'oauth2PermissionScopes' "$BOOT" && grep -q '"value": "${DEV_API_SCOPE_NAME}"' "$BOOT"; then
  ok "delegated scope is written into the Graph application manifest"
else bad "dev API registration must write the delegated scope into the app manifest"; fi
if [ "${DEV_API_APP_NAME:-}" != "${AAD_APP_NAME:-}" ] && [ "${DEV_API_APP_NAME:-}" != "${AAD_DEPLOY_APP_NAME:-}" ] && [ -n "${DEV_API_APP_NAME:-}" ]; then
  ok "dev API registration is a separate app from the OIDC/deployment apps"
else bad "dev API registration must be separate from the OIDC/deployment apps"; fi
if grep -E 'az ad app create' "$BOOT" | matches -- '--password'; then
  bad "no az ad app create may mint a client secret (--password)"
else ok "no --password on any az ad app create (no client secret minted)"; fi
if grep -q -- '--sign-in-audience AzureADMyOrg' "$BOOT"; then
  ok "dev API registration is single-tenant (AzureADMyOrg)"
else bad "dev API registration must be single-tenant (AzureADMyOrg)"; fi
if grep -q 'passwordCredential' "$BOOT"; then
  bad "dev API registration Graph manifest must not include a passwordCredential"
else ok "no passwordCredential in the dev API registration manifest"; fi
# The App ID URI is emitted with the client id and tenant: the registration is
# bootstrap-created, so there is no `terraform output` for it.
if grep -q 'DEV_API_APP_ID_URI' "$BOOT"; then
  ok "bootstrap emits the dev API App ID URI as a labeled coordinate (DEV_API_APP_ID_URI)"
else bad "bootstrap must emit the dev API App ID URI coordinate (DEV_API_APP_ID_URI)"; fi
# ...and a retrieval command for an already-bootstrapped env (no re-run needed).
if grep -Fq "identifierUris[0]" "$BOOT"; then
  ok "bootstrap prints the App ID URI retrieval command (az ad app show … identifierUris[0])"
else bad "bootstrap must print an App ID URI retrieval command (identifierUris[0])"; fi

# ===========================================================================
# The tfvars the bootstrap emits must be valid HCL
# ===========================================================================
# Unquoted GUIDs in a list are rejected by Terraform.
#
# 1) The renderer quotes every element and brackets the list.
hcl_list_out="$(hcl_string_list "04b07795-8ddb-461a-bbee-02f9e1bf7b46 33333333-3333-3333-3333-333333333333")"
if [ "$hcl_list_out" = '["04b07795-8ddb-461a-bbee-02f9e1bf7b46", "33333333-3333-3333-3333-333333333333"]' ]; then
  ok "hcl_string_list quotes every element (valid HCL list literal)"
else
  bad "hcl_string_list must emit a quoted HCL list (got '$hcl_list_out')"
fi
# 2) Empty input renders as [] (valid HCL), not a syntax error.
[ "$(hcl_string_list "")" = "[]" ] && ok "hcl_string_list renders empty input as []" \
  || bad "hcl_string_list of empty input must be []"

# 3) The exact functions_auth_* block, with sample values, must parse: terraform
#    fmt when available, else a check that no bare GUID survives.
gen_block="$(cat <<TFVARS
functions_auth_client_id          = "11111111-1111-1111-1111-111111111111"
functions_auth_tenant_id          = "22222222-2222-2222-2222-222222222222"
functions_auth_allowed_audiences  = ["api://11111111-1111-1111-1111-111111111111"]
functions_auth_allowed_client_app_ids = $(hcl_string_list "04b07795-8ddb-461a-bbee-02f9e1bf7b46 33333333-3333-3333-3333-333333333333")
TFVARS
)"
if command -v terraform >/dev/null 2>&1; then
  if printf '%s\n' "$gen_block" | terraform fmt - >/dev/null 2>&1; then
    ok "emitted functions_auth_* tfvars block is valid HCL (terraform fmt parsed it)"
  else
    bad "emitted functions_auth_* tfvars block is INVALID HCL (terraform fmt failed to parse it)"
  fi
else
  # Portable fallback: strip every "quoted" segment from the client-app-ids list;
  # anything alphanumeric left inside the brackets is an UNQUOTED (invalid) token.
  list_rhs="$(printf '%s\n' "$gen_block" | grep 'functions_auth_allowed_client_app_ids')"
  list_rhs="${list_rhs#*=}"
  residue="$(printf '%s' "$list_rhs" | sed 's/"[^"]*"//g')"
  if printf '%s' "$residue" | matches -E '[0-9A-Za-z_-]'; then
    bad "emitted client-app-ids list contains an UNQUOTED token (invalid HCL): residue='$residue'"
  else
    ok "emitted client-app-ids list has every element quoted (portable HCL check; terraform not installed)"
  fi
fi

# ===========================================================================
# hcl_string_list rejects non-GUID and HCL-breaking tokens
# ===========================================================================
# Each rejecting call runs in a subshell, so die's `exit 1` cannot end the runner.
if (hcl_string_list "not-a-uuid" SMOKE_TEST_CLIENT_IDS >/dev/null 2>&1); then
  bad "hcl_string_list must REJECT a non-UUID token (emitted a value instead of dying)"
else ok "hcl_string_list rejects a non-UUID token (fail-loud)"; fi
if (hcl_string_list '11111111-1111-1111-1111-11111111111"' SMOKE_TEST_CLIENT_IDS >/dev/null 2>&1); then
  bad "hcl_string_list must REJECT a token containing a quote (HCL-breaking)"
else ok "hcl_string_list rejects a token containing an embedded quote"; fi
if (hcl_string_list "04b07795-8ddb-461a-bbee-02f9e1bf7b46 not a uuid" X >/dev/null 2>&1); then
  bad "hcl_string_list must REJECT a space-split non-UUID token"
else ok "hcl_string_list rejects a space-embedded non-UUID token"; fi
if [ "$(hcl_string_list '04b07795-8ddb-461a-bbee-02f9e1bf7b46')" = '["04b07795-8ddb-461a-bbee-02f9e1bf7b46"]' ]; then
  ok "hcl_string_list still renders valid GUIDs as a quoted HCL list"
else bad "hcl_string_list must still render valid GUIDs"; fi
# assert_uuid is the shared validator (used by the preauth loop too).
if (assert_uuid "not-a-uuid" X 2>/dev/null); then
  bad "assert_uuid must reject a non-UUID"
else ok "assert_uuid rejects a non-UUID token"; fi
if assert_uuid "04b07795-8ddb-461a-bbee-02f9e1bf7b46" X 2>/dev/null; then
  ok "assert_uuid accepts a bare GUID"
else bad "assert_uuid must accept a bare GUID"; fi

# ===========================================================================
# az discovery tells not-found from a real error
# ===========================================================================
# A `|| true` discovery reads a transient error as absence and creates a
# duplicate; az_discover must exist and be used.
if grep -q '^az_discover()' "$BOOT"; then
  ok "az_discover helper exists (distinguishes absent from real error)"
else bad "bootstrap must define an az_discover helper (distinguish absent from error)"; fi
if [ "$(az_discover "clean" printf 'hello')" = "hello" ]; then
  ok "az_discover passes through stdout on a clean exit"
else bad "az_discover must pass through stdout on a clean (exit-0) discovery"; fi
if (az_discover "boom" bash -c 'exit 3' >/dev/null 2>&1); then
  bad "az_discover must die on a non-zero discovery exit"
else ok "az_discover dies on a non-zero discovery exit (real error, not absence)"; fi
# The create-if-absent discoveries route through az_discover, not `|| true`.
if grep -q 'az_discover .*az ad app list' "$BOOT"; then
  ok "AAD app discovery routes through az_discover"
else bad "AAD app discovery must route through az_discover"; fi
# SP discovery uses `sp list --filter` (absent = empty, exit 0), never `sp show`.
if grep -q "az ad sp list --filter \"appId eq" "$BOOT" && ! grep -q 'az ad sp show' "$BOOT"; then
  ok "service-principal discovery uses 'sp list --filter' (absent = empty/exit-0), no 'sp show'"
else bad "SP discovery must use 'az ad sp list --filter' (not 'sp show', which can't distinguish absent from error)"; fi
# No blanket `|| true` may remain on these discovery calls (the masking hazard).
for pat in 'az ad app list .*\|\| true' \
           'az ad sp show .*\|\| true' \
           'az ad app federated-credential list .*\|\| true' \
           'az role assignment list .*\|\| true' ; do
  if grep -Eq "$pat" "$BOOT"; then
    bad "blanket '|| true' still masks a real error on discovery: /$pat/"
  else ok "no blanket '|| true' masking on discovery: /$pat/"; fi
done

# ===========================================================================
# Every `az ad sp create` fails loud (`|| die`, possibly on the next line)
# ===========================================================================
sp_create_lines="$(grep -c 'az ad sp create' "$BOOT" || true)"
sp_create_guarded="$(grep -A2 'az ad sp create' "$BOOT" | grep -c '|| die' || true)"
if [ "${sp_create_lines:-0}" -ge 3 ] && [ "${sp_create_guarded:-0}" -eq "${sp_create_lines:-0}" ]; then
  ok "every 'az ad sp create' is guarded by || die (${sp_create_guarded}/${sp_create_lines} fail-loud)"
else bad "each 'az ad sp create' must fail loud (|| die); guarded=${sp_create_guarded} total=${sp_create_lines}"; fi
# App creates too. -A2 covers the dev-API create, whose `|| die` is two lines
# down.
app_create_lines="$(grep -c 'az ad app create' "$BOOT" || true)"
app_create_guarded="$(grep -A2 'az ad app create' "$BOOT" | grep -c '|| die' || true)"
if [ "${app_create_lines:-0}" -ge 3 ] && [ "${app_create_guarded:-0}" -eq "${app_create_lines:-0}" ]; then
  ok "every 'az ad app create' is guarded by || die (${app_create_guarded}/${app_create_lines} fail-loud)"
else bad "each 'az ad app create' must fail loud (|| die); guarded=${app_create_guarded} total=${app_create_lines}"; fi

# ===========================================================================
# `az ... show` existence checks tell not-found from a real error
# ===========================================================================
# resource_absent_or_die: exit 3 or a not-found marker is absent (create); any
# other non-zero dies.
if grep -q '^resource_absent_or_die()' "$BOOT"; then
  ok "resource_absent_or_die helper exists (distinguishes not-found from a real 'show' error)"
else bad "bootstrap must define resource_absent_or_die for 'az … show' existence checks"; fi

if resource_absent_or_die "present" true; then
  bad "resource_absent_or_die must report PRESENT (non-absent) on a clean exit-0 show"
else ok "resource_absent_or_die reports present on exit-0 (caller skips create)"; fi
if resource_absent_or_die "absent-exit3" bash -c 'exit 3'; then
  ok "resource_absent_or_die reports ABSENT on az not-found exit 3 (caller creates)"
else bad "resource_absent_or_die must report absent on a not-found exit 3"; fi
# A ContainerNotFound marker on a NON-3 exit -> ABSENT (container show can exit 1).
if resource_absent_or_die "absent-marker" bash -c 'echo "ErrorCode:ContainerNotFound" >&2; exit 1'; then
  ok "resource_absent_or_die treats a ContainerNotFound marker (exit 1) as ABSENT"
else bad "resource_absent_or_die must treat a not-found marker as absent even on a non-3 exit"; fi
if resource_absent_or_die "absent-rnf" bash -c 'echo "(ResourceNotFound) not found" >&2; exit 1'; then
  ok "resource_absent_or_die treats a ResourceNotFound marker as ABSENT"
else bad "resource_absent_or_die must treat a ResourceNotFound marker as absent"; fi
# A REAL error (non-3 exit, NO not-found marker) -> DIE (fail loud, not "absent").
# Run in a SUBSHELL so die's `exit 1` cannot abort the runner.
if (resource_absent_or_die "authfail" bash -c 'echo "(AuthorizationFailed) forbidden" >&2; exit 1' >/dev/null 2>&1); then
  bad "resource_absent_or_die must DIE on a real auth error, not treat it as absent"
else ok "resource_absent_or_die dies on a real auth error (not mistaken for absence)"; fi
if (resource_absent_or_die "netfail" bash -c 'exit 4' >/dev/null 2>&1); then
  bad "resource_absent_or_die must DIE on an unrecognized non-zero exit (real error)"
else ok "resource_absent_or_die dies on an unrecognized non-zero exit (real error)"; fi

# WIRING: the storage-account + state-container create-deciders route through the
# helper, and NO bare `if az storage … show` create-decider remains.
if grep -Eq 'resource_absent_or_die "storage account' "$BOOT" \
   && grep -A2 'resource_absent_or_die "storage account' "$BOOT" | matches 'az storage account show'; then
  ok "storage-account existence check routes through resource_absent_or_die"
else bad "storage-account create-vs-skip must route through resource_absent_or_die"; fi
if grep -Eq 'resource_absent_or_die "state container' "$BOOT" \
   && grep -A3 'resource_absent_or_die "state container' "$BOOT" | matches 'az storage container show'; then
  ok "state-container existence check routes through resource_absent_or_die"
else bad "state-container create-vs-skip must route through resource_absent_or_die"; fi
if grep -Eq 'if az storage (account|container) show' "$BOOT"; then
  bad "a bare 'if az storage … show' create-decider remains (treats every non-zero as absent)"
else ok "no bare 'if az storage … show' create-decider (all route through resource_absent_or_die)"; fi

# ===========================================================================
# The operator's Storage Blob Data grant: SP session skips, user session fails loud
# ===========================================================================
# A service-principal session has no signed-in user, so the grant is skipped by
# design; a user session whose lookup fails must die, never silently skip. Tests
# stub `az`.

if grep -q '^operator_state_grant_oid()' "$BOOT"; then
  ok "operator_state_grant_oid helper exists (branches SP-skip vs user-fail-loud)"
else bad "bootstrap must define operator_state_grant_oid (branch SP-skip vs user-fail-loud)"; fi

if grep -q 'az account show --query user.type' "$BOOT"; then
  ok "bootstrap detects the signed-in principal type (user vs servicePrincipal) before the operator grant"
else bad "bootstrap must detect the principal type (az account show --query user.type) to branch SP vs user"; fi

if grep -Eq 'signed-in-user show[^\n]*\|\| true' "$BOOT"; then
  bad "the signed-in-user object-id lookup must NOT be masked by '|| true' (collapses SP-skip and a real Graph/auth failure)"
else ok "no '|| true' masking on the signed-in-user object-id lookup (F4 fixed)"; fi
if grep -q 'signed-in-user show --query id -o tsv 2>/dev/null || true' "$BOOT"; then
  bad "the old masked 'signed-in-user … 2>/dev/null || true' resolution is still present"
else ok "old masked signed-in-user resolution removed"; fi

if grep -Eiq 'SERVICE PRINCIPAL.*skipping.*Storage Blob Data' "$BOOT"; then
  ok "SP session logs a clear 'skipping the per-operator Storage Blob Data grant (by design)' message"
else bad "SP session must LOG a clear by-design skip of the operator Storage Blob Data grant"; fi

# The `az` mocks are defined at top level, never inside `$( )` or `( )`: bash 3.2
# (macOS) aborts with a parse error on a function definition inside a command
# substitution. Each block redefines `az`.

# BEHAVIOUR (1): a SERVICE PRINCIPAL session yields SKIP_SP and does NOT die, and
# does NOT even call 'signed-in-user show' (which legitimately fails for an SP).
az() {
  case "$*" in
    "account show --query user.type -o tsv") echo "servicePrincipal" ;;
    "ad signed-in-user show --query id -o tsv") echo "SHOULD-NOT-BE-CALLED"; return 0 ;;
    *) return 0 ;;
  esac
}
sp_out="$(operator_state_grant_oid 2>/dev/null)"
if [ "$sp_out" = "SKIP_SP" ]; then
  ok "SP session -> operator_state_grant_oid emits SKIP_SP (deliberate fail-soft, no die, no signed-in-user call)"
else bad "SP session must yield SKIP_SP (got '$sp_out')"; fi

# (2) A user session whose lookup fails must die, never skip. In a subshell, so
# die's `exit 1` cannot end the runner.
az() {
  case "$*" in
    "account show --query user.type -o tsv") echo "user" ;;
    "ad signed-in-user show --query id -o tsv") return 1 ;;
    *) return 0 ;;
  esac
}
if ( operator_state_grant_oid >/dev/null 2>&1 ); then
  bad "USER session with a FAILED signed-in-user lookup must DIE (Graph/auth/network), not silently skip the operator grant"
else ok "USER session + failed signed-in-user lookup -> operator_state_grant_oid dies loudly (no masked skip)"; fi

# BEHAVIOUR (3): a USER session that resolves an object id returns it verbatim so
# the caller proceeds to the existing fail-loud role assignment.
az() {
  case "$*" in
    "account show --query user.type -o tsv") echo "user" ;;
    "ad signed-in-user show --query id -o tsv") echo "11111111-2222-3333-4444-555555555555" ;;
    *) return 0 ;;
  esac
}
usr_out="$(operator_state_grant_oid 2>/dev/null)"
if [ "$usr_out" = "11111111-2222-3333-4444-555555555555" ]; then
  ok "USER session -> operator_state_grant_oid returns the resolved object id (proceeds to the grant)"
else bad "USER session must yield the resolved object id (got '$usr_out')"; fi

# BEHAVIOUR (4): a USER session that returns an EMPTY id (Graph success, no id) is
# an anomaly -> DIE, not a silent skip.
az() {
  case "$*" in
    "account show --query user.type -o tsv") echo "user" ;;
    "ad signed-in-user show --query id -o tsv") echo "" ;;
    *) return 0 ;;
  esac
}
if ( operator_state_grant_oid >/dev/null 2>&1 ); then
  bad "USER session returning an EMPTY object id must DIE (Graph/auth anomaly), not silently skip"
else ok "USER session + empty object id -> operator_state_grant_oid dies loudly"; fi

# BEHAVIOUR (5): a REAL error fetching the principal TYPE itself (auth/throttle/
# network) must fail loud (via az_discover) rather than be mistaken for non-SP.
az() {
  case "$*" in
    "account show --query user.type -o tsv") return 1 ;;
    *) return 0 ;;
  esac
}
if ( operator_state_grant_oid >/dev/null 2>&1 ); then
  bad "a real error fetching the principal type must DIE (az_discover), not be treated as a non-SP user"
else ok "principal-type query error -> operator_state_grant_oid dies loudly (via az_discover)"; fi
unset -f az

# ===========================================================================
# The deploy-identity summary prints the literal `func publish`
# ===========================================================================
# The backticks in the unquoted heredoc must be escaped, or emitting the summary
# runs `func publish`. A stubbed `func` would print Functions Core Tools
# signatures if called, so they must be absent and the literal present. Mocks at
# top level (bash 3.2, above).
az() {
  case "$*" in
    "account show --query id -o tsv")        echo "11111111-1111-1111-1111-111111111111" ;;
    "account show --query tenantId -o tsv")  echo "22222222-2222-2222-2222-222222222222" ;;
    *"ad app list"*) echo "33333333-3333-3333-3333-333333333333" ;;
    *"ad sp list"*)  echo "44444444-4444-4444-4444-444444444444" ;;
    *) return 0 ;;
  esac
}
# If the heredoc backticks were live, this stub's output would replace the
# literal `func publish` with these Core Tools signatures.
func() {
  echo "Azure Functions Core Tools"
  echo "Core Tools Version 4.0.0"
  echo "unknown argument publish"
  return 0
}
# main() resolves OIDC_SUBJECT_PREFIX before any identity runs, so the harness
# sets it; otherwise the identity dies at the subject and never reaches the
# summary.
deploy_summary="$( OIDC_SUBJECT_PREFIX="repo:${GITHUB_REPO}" bootstrap_deploy_identity 2>/dev/null || true )"
# ...and the converse: with the prefix unresolved the identity must abort, not
# federate ':environment:<env>'. Asserted on the message, because an incomplete
# stub would die earlier for another reason and pass vacuously. Stub at top level
# (bash 3.2).
az() {
  case "$*" in
    "account show --query id -o tsv")       echo "11111111-1111-1111-1111-111111111111" ;;
    "account show --query tenantId -o tsv") echo "22222222-2222-2222-2222-222222222222" ;;
    *"storage account show"*)  echo "/subscriptions/1/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/sa" ;;
    *"ad app list"*)           echo "33333333-3333-3333-3333-333333333333" ;;
    *"ad sp list"*)            echo "44444444-4444-4444-4444-444444444444" ;;
    *) return 0 ;;
  esac
}
mg42_unresolved_err="$(
  ( OIDC_SUBJECT_PREFIX="" bootstrap_deploy_identity 2>&1 >/dev/null )
)" || true
# `|| true` outside the substitution: the call site's `|| exit 1` ends the
# subshell outright, so the capture must absorb the status or errexit ends this
# suite.
if printf '%s' "$mg42_unresolved_err" | matches 'before resolve_oidc_subject_prefix'; then
  ok "MG-42: an identity aborts AT the subject step when the prefix is unresolved (no bogus subject federated)"
else bad "MG-42: bootstrap_deploy_identity must abort naming the unresolved subject prefix (got: ${mg42_unresolved_err})"; fi

# ===========================================================================
# ensure_federated_credential reconciles to the derived subject
# ===========================================================================
# It reconciles on subject, so reconciling toward a hard-coded subject deleted the
# correct credential on every re-run. fd 3 carries the az mutations past the
# function's logging, so assertions are about what it did.
#   usage: mg42_fc_calls <existing-subject-on-the-app> <desired-subject>
mg42_fc_calls() {
  local existing="$1" desired="$2"
  (
    az() {
      case "$*" in
        *"federated-credential list"*)   printf '%s' "$existing" ;;
        *"federated-credential create"*) printf 'CREATE %s\n' "$*" >&3 ;;
        *"federated-credential delete"*) printf 'DELETE %s\n' "$*" >&3 ;;
        *) return 0 ;;
      esac
    }
    ensure_federated_credential app-1 cred-1 "$desired" "desc" >/dev/null 2>&1
  ) 3>&1
}
mg42_custom_subject="repo:${GITHUB_REPO%%/*}@4857343/${GITHUB_REPO##*/}@1304558512:environment:${INFRA_APPLY_ENVIRONMENT}"
mg42_legacy_subject="repo:${GITHUB_REPO}:environment:${INFRA_APPLY_ENVIRONMENT}"

# 1. THE REGRESSION ITSELF: the credential is already on the manually-corrected
#    custom subject and the derived subject agrees — a re-run must do NOTHING.
mg42_calls="$(mg42_fc_calls "$mg42_custom_subject" "$mg42_custom_subject")"
if [ -z "$mg42_calls" ]; then
  ok "MG-42: a re-run leaves the hand-corrected credential ALONE when the derived subject matches (the dev apply loop survives)"
else bad "MG-42: a re-run must not touch a credential already on the derived subject (did: ${mg42_calls})"; fi

# 2. A stale hard-coded subject is reconciled forward: delete, then a create
#    carrying the derived subject. The payload is multi-line JSON, so grep the
#    whole capture, not the CREATE line.
mg42_calls="$(mg42_fc_calls "$mg42_legacy_subject" "$mg42_custom_subject")"
if printf '%s\n' "$mg42_calls" | matches '^DELETE' \
   && printf '%s\n' "$mg42_calls" | matches '^CREATE' \
   && printf '%s\n' "$mg42_calls" | matches -F "\"subject\": \"${mg42_custom_subject}\""; then
  ok "MG-42: a credential stuck on the old hardcoded subject is reconciled to the DERIVED subject"
else bad "MG-42: a stale hardcoded subject must be deleted and recreated on the derived subject (did: ${mg42_calls})"; fi
# ...and it must NEVER recreate on the hardcoded subject — that is the reversion.
if printf '%s\n' "$mg42_calls" | matches -F "\"subject\": \"${mg42_legacy_subject}\""; then
  bad "MG-42: the reconciler must never write the hardcoded subject back (that is the reversion this ticket removes)"
else ok "MG-42: the reconciler never writes the hardcoded subject back"; fi

# 3. An ABSENT credential is created directly on the derived subject.
mg42_calls="$(mg42_fc_calls "" "$mg42_custom_subject")"
if printf '%s\n' "$mg42_calls" | matches '^CREATE' \
   && printf '%s\n' "$mg42_calls" | matches -F "\"subject\": \"${mg42_custom_subject}\"" \
   && ! printf '%s\n' "$mg42_calls" | matches '^DELETE'; then
  ok "MG-42: an absent credential is created directly on the derived subject"
else bad "MG-42: an absent credential must be created on the derived subject with no delete (did: ${mg42_calls})"; fi
unset -f az func

case "$deploy_summary" in
  *"func publish"*) ok "deploy summary renders the LITERAL 'func publish' (heredoc backticks are escaped)" ;;
  *) bad "deploy summary must contain the literal 'func publish' (escaped backticks); command substitution ate it" ;;
esac
# No Functions Core Tools signature may appear — that would prove `func` actually
# ran (live backticks / command substitution in the heredoc).
for sig in "unknown argument publish" "Core Tools Version" "Azure Functions Core Tools"; do
  case "$deploy_summary" in
    *"$sig"*) bad "deploy summary contains Core Tools signature '$sig' — the heredoc executed \`func publish\` (unescaped backticks)" ;;
    *) ok "deploy summary has no Core Tools signature '$sig' (no command substitution in the heredoc)" ;;
  esac
done

# ===========================================================================
# The dev API registration sends scope and preauth as two separate PATCHes
# ===========================================================================
# Graph checks preAuthorizedApplications against scopes already on the app, so
# one combined PATCH returns 400. The second PATCH is skipped when there are no
# client ids. A stubbed `az` writes each PATCH body to disk, in order.
PATCH_DIR="$(mktemp -d)"
# az mock: record each PATCH --body to patch-<n>.json in call order; serve the
# reads the function makes so it reaches BOTH PATCHes.
az() {
  if [ "${1:-}" = "rest" ]; then
    local a prev="" body="" n=0
    for a in "$@"; do
      [ "$prev" = "--body" ] && body="$a"
      prev="$a"
    done
    [ -f "$PATCH_DIR/count" ] && n="$(cat "$PATCH_DIR/count")"
    n=$((n+1))
    printf '%s' "$n" > "$PATCH_DIR/count"
    printf '%s' "$body" > "$PATCH_DIR/patch-$n.json"
    return 0
  fi
  case "$*" in
    "account show --query tenantId -o tsv") echo "22222222-2222-2222-2222-222222222222" ;;
    *"ad app list"*) echo "55555555-5555-5555-5555-555555555555" ;;
    *"ad sp list"*)  echo "66666666-6666-6666-6666-666666666666" ;;
    *) return 0 ;;
  esac
}

# --- Scenario 1: one calling client id -> exactly TWO PATCHes, split correctly.
( SMOKE_TEST_CLIENT_IDS="04b07795-8ddb-461a-bbee-02f9e1bf7b46"; bootstrap_dev_api_registration ) >/dev/null 2>&1 || true
patch_n="$(ls "$PATCH_DIR"/patch-*.json 2>/dev/null | wc -l | tr -d ' ')"
if [ "${patch_n:-0}" -eq 2 ]; then
  ok "dev API registration issues exactly TWO sequential Graph PATCHes (scope, then preauth)"
else bad "dev API registration must issue exactly two PATCHes (scope + preauth); got ${patch_n:-0}"; fi

if [ -f "$PATCH_DIR/patch-1.json" ] \
   && grep -q 'oauth2PermissionScopes' "$PATCH_DIR/patch-1.json" \
   && ! grep -q 'preAuthorizedApplications' "$PATCH_DIR/patch-1.json"; then
  ok "PATCH 1 defines oauth2PermissionScopes and carries NO preAuthorizedApplications (scope-first)"
else bad "PATCH 1 must define oauth2PermissionScopes without preAuthorizedApplications"; fi

if [ -f "$PATCH_DIR/patch-2.json" ] \
   && grep -q 'preAuthorizedApplications' "$PATCH_DIR/patch-2.json" \
   && ! grep -q 'oauth2PermissionScopes' "$PATCH_DIR/patch-2.json"; then
  ok "PATCH 2 sets preAuthorizedApplications and carries NO oauth2PermissionScopes (preauth-second)"
else bad "PATCH 2 must set preAuthorizedApplications without oauth2PermissionScopes"; fi

# The core invariant: no single PATCH body ever contains BOTH keys (the 400 bug).
both_in_one=0
for f in "$PATCH_DIR"/patch-*.json; do
  [ -f "$f" ] || continue
  if grep -q 'oauth2PermissionScopes' "$f" && grep -q 'preAuthorizedApplications' "$f"; then
    both_in_one=1
  fi
done
if [ "$both_in_one" -eq 0 ]; then
  ok "no Graph PATCH body ever combines oauth2PermissionScopes with preAuthorizedApplications"
else bad "a Graph PATCH body combined oauth2PermissionScopes AND preAuthorizedApplications (atomic-400 regression)"; fi

# --- Scenario 2: EMPTY calling-client list -> preauth PATCH SKIPPED (only scope).
rm -f "$PATCH_DIR"/patch-*.json "$PATCH_DIR"/count 2>/dev/null
( SMOKE_TEST_CLIENT_IDS=""; bootstrap_dev_api_registration ) >/dev/null 2>&1 || true
patch_n_empty="$(ls "$PATCH_DIR"/patch-*.json 2>/dev/null | wc -l | tr -d ' ')"
if [ "${patch_n_empty:-0}" -eq 1 ]; then
  ok "empty SMOKE_TEST_CLIENT_IDS -> only the scope PATCH is issued (preauth PATCH skipped)"
else bad "empty SMOKE_TEST_CLIENT_IDS must skip the preauth PATCH (expect 1 PATCH); got ${patch_n_empty:-0}"; fi
if [ -f "$PATCH_DIR/patch-1.json" ] \
   && grep -q 'oauth2PermissionScopes' "$PATCH_DIR/patch-1.json" \
   && ! grep -q 'preAuthorizedApplications' "$PATCH_DIR/patch-1.json"; then
  ok "empty-list scope PATCH still defines oauth2PermissionScopes and no preAuthorizedApplications"
else bad "empty-list run must still issue the scope PATCH (oauth2PermissionScopes, no preauth)"; fi

unset -f az
rm -rf "$PATCH_DIR" 2>/dev/null

# ===========================================================================
# The out-of-RG grant inventory
# ===========================================================================
# tf-static-checks.sh guards the Terraform graph; every out-of-RG grant is
# bootstrap-managed and lives here. The full set of grants is pinned exactly, so a
# new one fails until review decides whether it escapes the boundary.
# Continuation lines are joined first.
grant_calls="$(sed -e ':a' -e '/\\$/N; s/\\\n/ /; ta' "$BOOT" \
  | grep -E '^[[:space:]]*ensure_(conditioned_)?role_assignment[[:space:]]' \
  | sed -E 's/[[:space:]]+/ /g; s/^ //; s/ $//; s/ \|\| die .*$//' | sort -u)"
# The container-scoped grants belong to three identities:
#   "$state_role"                   -> the prod plan identity
#   "Storage Blob Data Contributor" -> the infra-apply identity (writes state)
#   "Storage Blob Data Reader"      -> the app-deploy identity (reads outputs)
expected_grants="$(printf '%s\n' \
  'ensure_conditioned_role_assignment "$sp_id" ServicePrincipal "$INFRA_APPLY_RBAC_ROLE" "$rg_scope" "$condition"' \
  'ensure_role_assignment "$operator_oid" User "Storage Blob Data Contributor" "$state_sa_id"' \
  'ensure_role_assignment "$sp_id" ServicePrincipal "$CI_PLAN_ROLE" "/subscriptions/${sub_id}"' \
  'ensure_role_assignment "$sp_id" ServicePrincipal "$INFRA_APPLY_ROLE" "$rg_scope"' \
  'ensure_role_assignment "$sp_id" ServicePrincipal "$state_role" "$container_scope"' \
  'ensure_role_assignment "$sp_id" ServicePrincipal "Storage Blob Data Contributor" "$container_scope"' \
  'ensure_role_assignment "$sp_id" ServicePrincipal "Storage Blob Data Reader" "$container_scope"' \
  | sort -u)"
if [ "$grant_calls" = "$expected_grants" ]; then
  ok "the bootstrap-managed role-grant inventory is exactly the expected set (7 distinct grants)"
else
  bad "the bootstrap role-grant inventory CHANGED. Every grant here is a deliberate boundary decision — review the diff, then update this expectation.
--- expected ---
${expected_grants}
--- actual ---
${grant_calls}"
fi

# ===========================================================================
# The condition derives from the allowlist file, with live GUIDs
# ===========================================================================
ALLOWLIST="$DIR/tf-managed-role-allowlist.tsv"
if [ -f "$ALLOWLIST" ]; then
  ok "the Terraform-managed role allowlist file exists"
else
  bad "missing $ALLOWLIST — bootstrap builds the ABAC condition from it"
fi
if grep -q 'ROLE_ALLOWLIST_FILE=' "$BOOT" && grep -q 'allowlist_role_names()' "$BOOT"; then
  ok "bootstrap reads the role allowlist from the committed file"
else bad "bootstrap must read the role allowlist from tf-managed-role-allowlist.tsv"; fi
if grep -q 'az role definition list --name' "$BOOT"; then
  ok "role-definition GUIDs are resolved LIVE from the tenant"
else bad "bootstrap must resolve role-definition GUIDs live (az role definition list --name)"; fi
# ...and the condition builder itself contains NO literal GUID.
cond_fn="$(awk '/^build_rbac_admin_condition\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT")"
if printf '%s' "$cond_fn" | matches -E '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'; then
  bad "build_rbac_admin_condition contains a HARDCODED role-definition GUID (remembered GUIDs are a classic silent-authz-bug source)"
else ok "build_rbac_admin_condition contains no hardcoded GUID"; fi
# A committed GUID that disagrees with the live one must FAIL CLOSED, not be
# silently preferred in either direction.
if grep -q 'GUID MISMATCH' "$BOOT"; then
  ok "a committed-vs-live GUID disagreement fails closed"
else bad "bootstrap must fail closed when a committed GUID disagrees with the live one"; fi
# Allowlisted role names must not be inlined in bootstrap.sh. 'Storage Blob Data
# Contributor' and 'Storage Blob Data Owner' may appear because bootstrap also
# handles blob data-plane roles on the state account, a separate concern whose
# names happen to collide.
if [ -f "$ALLOWLIST" ]; then
  inlined=""
  while IFS= read -r r; do
    [ -z "$r" ] && continue
    [ "$r" = "Storage Blob Data Contributor" ] && continue
    [ "$r" = "Storage Blob Data Owner" ] && continue
    grep -qF "\"$r\"" "$BOOT" && inlined="${inlined}${r}; "
  done <<< "$(allowlist_role_names)"
  if [ -z "$inlined" ]; then
    ok "no allowlisted role name is inlined in bootstrap.sh (single source of truth is the .tsv)"
  else
    bad "allowlisted role name(s) inlined in bootstrap.sh — the condition must derive from the file: ${inlined}"
  fi
fi

# ===========================================================================
# The emitted condition: both clauses, no tolerance escape hatch
# ===========================================================================
# Run the real builder with sample GUIDs, so a bypass assembled at run time is
# still caught.
sample_resolved="$(printf 'Role A\t11111111-1111-1111-1111-111111111111\nRole B\t22222222-2222-2222-2222-222222222222\n')"
emitted_condition="$(build_rbac_admin_condition "$sample_resolved")"

if printf '%s' "$emitted_condition" | matches "roleAssignments/write" \
   && printf '%s' "$emitted_condition" | matches "@Request\[Microsoft.Authorization/roleAssignments:RoleDefinitionId\]"; then
  ok "condition constrains roleAssignments/WRITE on @Request RoleDefinitionId"
else bad "condition must constrain roleAssignments/write via @Request RoleDefinitionId"; fi
if printf '%s' "$emitted_condition" | matches "PrincipalType\] ForAnyOfAnyValues:StringEqualsIgnoreCase{'ServicePrincipal'}"; then
  ok "write clause requires PrincipalType ServicePrincipal"
else bad "the write clause must require PrincipalType ServicePrincipal"; fi
# The delete clause via @Resource: without it the identity could revoke any role
# assignment in the RG, the Function App's included.
if printf '%s' "$emitted_condition" | matches "roleAssignments/delete" \
   && printf '%s' "$emitted_condition" | matches "@Resource\[Microsoft.Authorization/roleAssignments:RoleDefinitionId\]"; then
  ok "condition ALSO constrains roleAssignments/DELETE on @Resource RoleDefinitionId (not write-only)"
else bad "condition must constrain DELETE too — a write-only condition leaves delete unconstrained at RG scope (outage primitive)"; fi
if printf '%s' "$emitted_condition" | matches '11111111-1111-1111-1111-111111111111' \
   && printf '%s' "$emitted_condition" | matches '22222222-2222-2222-2222-222222222222'; then
  ok "the emitted condition allowlists the resolved role-definition GUIDs"
else bad "the emitted condition must carry the resolved role-definition GUIDs"; fi
# NO `!(Exists ...)` tolerance anywhere — that shape is a ONE-FIELD BYPASS: any
# caller that simply omits the attribute satisfies the clause unconditionally.
if printf '%s' "$emitted_condition" | matches '!(Exists'; then
  bad "the condition contains an '!(Exists …)' tolerance — a one-field bypass (omit the attribute, satisfy the clause)"
else ok "no '!(Exists …)' tolerance in the emitted condition"; fi
# Comments stripped: the prose explaining why the tolerance is forbidden contains
# the string.
if grep -vE '^[[:space:]]*#' "$BOOT" | matches '!(Exists'; then
  bad "bootstrap.sh contains an '!(Exists …)' condition tolerance in live code"
else ok "no '!(Exists …)' tolerance in bootstrap.sh live code"; fi
# The condition is authored at condition-version 2.0 (v1.0 lacks these operators).
if grep -q -- '--condition-version "2.0"' "$BOOT"; then
  ok "the condition is authored at condition-version 2.0"
else bad "the ABAC condition must be authored at --condition-version 2.0"; fi
# An EMPTY allowlist must abort, not emit a condition that denies everything
# silently (or, worse, an empty condition that denies nothing).
if (build_rbac_admin_condition "" >/dev/null 2>&1); then
  bad "build_rbac_admin_condition must REFUSE an empty allowlist"
else ok "build_rbac_admin_condition refuses an empty allowlist (fail-loud)"; fi

# ===========================================================================
# ensure_conditioned_role_assignment reconciles the live condition
# ===========================================================================
# A tuple-only check would freeze the first condition, and the next apply would
# fail mid-run. Behavioural tests against a mocked `az`.
COND_LOG="$(mktemp)"
LIVE_ID=""
LIVE_COND=""
# The live assignment object the in-place reconcile reads back, with the fields
# that must survive verbatim, so the PUT can be shown to change only the condition.
LIVE_OBJ='{"id":"/ra/1","name":"ra1","principalId":"oid","principalType":"ServicePrincipal","roleDefinitionId":"/subscriptions/s/providers/Microsoft.Authorization/roleDefinitions/RBAC-ADMIN-GUID","scope":"/scope","condition":"COND-OLD","conditionVersion":"2.0"}'
# Records every create, update and delete; serves the discovery queries from
# LIVE_ID / LIVE_COND / LIVE_OBJ, so each scenario poses its own live state.
az() {
  case "$*" in
    # The id lookup projects all matches (`[].id`). Matched strictly: narrowed to
    # `[0].id`, this arm stops matching and scenario (2) fails.
    *"role assignment list"*"[].id"*) printf '%s' "$LIVE_ID" ;;
    # The whole-object read the in-place reconcile does. Matched on `-o json`,
    # which is what distinguishes it from the `-o tsv` condition read below.
    *"role assignment list"*"-o json"*) printf '%s' "$LIVE_OBJ" ;;
    # The condition read is matched loosely, so the multi-line scenario (2c) tests
    # whatever query shape the helper uses.
    # Replica lag (only with LAG_STALE_READS=N): the first N condition reads return
    # LAG_STALE_COND, later ones the stored value. The counter is a file because each
    # read runs inside `$( )`.
    *"role assignment list"*condition*)
      if [ -n "${LAG_STALE_READS:-}" ] && [ -f "${LAG_COUNT_FILE:-}" ]; then
        _lag="$(cat "$LAG_COUNT_FILE")"
        _lag=$((_lag + 1))
        printf '%s' "$_lag" > "$LAG_COUNT_FILE"
        if [ "$_lag" -le "$LAG_STALE_READS" ]; then
          printf '%s' "$LAG_STALE_COND"
          return 0
        fi
      fi
      printf '%s' "$LIVE_COND"
      ;;
    # The in-place update: record the @file contents, so assertions see what was sent.
    # Durable by default (UPDATE_DURABLE=1), storing the new condition for later
    # reads; UPDATE_DURABLE=0 models an accepted-but-not-stored PUT.
    *"role assignment update"*)
      echo "UPDATE $*" >> "$COND_LOG"
      for _a in "$@"; do
        case "$_a" in
          @*) [ -f "${_a#@}" ] && {
                cat "${_a#@}" >> "$COND_LOG"; echo >> "$COND_LOG"
                if [ "${UPDATE_DURABLE:-1}" = "1" ]; then
                  LIVE_OBJ="$(cat "${_a#@}")"
                  LIVE_COND="$(printf '%s' "$LIVE_OBJ" | jq -r '.condition // ""')"
                fi
              } ;;
        esac
      done
      ;;
    # The create is durable by default (CREATE_DURABLE=1), because the helper reads
    # the grant back: it stores the --condition value and mints an id.
    # CREATE_STORES_COND overrides what it claims to store; CREATE_DURABLE=0 models a
    # create that never becomes readable.
    *"role assignment create"*)
      echo "CREATE $*" >> "$COND_LOG"
      if [ "${CREATE_DURABLE:-1}" = "1" ]; then
        _next=""; _cond=""
        for _a in "$@"; do
          if [ "$_next" = "cond" ]; then _cond="$_a"; _next=""; continue; fi
          if [ "$_a" = "--condition" ]; then _next="cond"; fi
        done
        LIVE_COND="${CREATE_STORES_COND-$_cond}"
        LIVE_ID="/ra/created"
      fi
      ;;
    *"role assignment delete"*) echo "DELETE $*" >> "$COND_LOG" ;;
    *) return 0 ;;
  esac
}

# (1) No existing assignment -> CREATE carrying the condition + version 2.0.
: > "$COND_LOG"; LIVE_ID=""; LIVE_COND=""
ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "COND-NEW" >/dev/null 2>&1
if grep -q '^CREATE' "$COND_LOG" && grep -q 'COND-NEW' "$COND_LOG" \
   && grep -q 'condition-version 2.0' "$COND_LOG" && ! grep -q '^DELETE' "$COND_LOG"; then
  ok "conditioned grant: absent -> creates WITH the condition at version 2.0"
else bad "conditioned grant must create with the condition (log: $(cat "$COND_LOG"))"; fi

# (1b) The create is verified by read-back and must also succeed when the grant
#      reads back right. Asserted on the exit status.
: > "$COND_LOG"; LIVE_ID=""; LIVE_COND=""
create_status=0
create_out="$(ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "COND-NEW" 2>&1)" \
  || create_status=$?
if [ "$create_status" -eq 0 ] && printf '%s' "$create_out" | matches -i 'read-back'; then
  ok "conditioned grant: a create that reads back correctly VERIFIES and succeeds"
else bad "a durable create must verify by read-back and succeed (exit=${create_status}, out: ${create_out})"; fi

# (1c) A create stored without its condition (ARM stores something else) is an
#      unconditioned RBAC administrator at RG scope, so it must fail. In a
#      subshell: the helper dies.
: > "$COND_LOG"; LIVE_ID=""; LIVE_COND=""
if ( CREATE_STORES_COND="COND-SOMETHING-ELSE" \
     ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "COND-NEW" >/dev/null 2>&1 ); then
  bad "a create whose read-back returns a DIFFERENT condition MUST fail — the grant is live carrying a condition this bootstrap did not author (log: $(cat "$COND_LOG"))"
elif grep -q '^CREATE' "$COND_LOG"; then
  ok "conditioned grant: a create whose read-back differs is CAUGHT and FAILS (no false success)"
else bad "the helper failed, but never issued the CREATE — it failed for the wrong reason, so the create read-back is not what was tested (log: $(cat "$COND_LOG"))"; fi
# ...and print no success line while failing. Captured with `if ( ... ) >file`,
# not `out="$( ... || true )"`: die exits the substitution, the `|| true` never
# runs, and errexit (from sourcing bootstrap.sh) would end the suite.
: > "$COND_LOG"; LIVE_ID=""; LIVE_COND=""
MISMATCH_OUT="$(mktemp)"
if ( CREATE_STORES_COND="COND-SOMETHING-ELSE" \
     ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "COND-NEW" ) \
     >"$MISMATCH_OUT" 2>&1; then :; fi
if ! grep -q '✅' "$MISMATCH_OUT"; then
  ok "conditioned grant: the failing create prints NO success line"
else bad "a create whose read-back differs must not print a success line (out: $(cat "$MISMATCH_OUT"))"; fi
rm -f "$MISMATCH_OUT"

# (1d) Absence is retried, but the retry is bounded and ends in failure, never
#      assumed success. COND_READBACK_* keep this fast; production uses 5 x 3s.
: > "$COND_LOG"; LIVE_ID=""; LIVE_COND=""
if ( CREATE_DURABLE=0 COND_READBACK_ATTEMPTS=2 COND_READBACK_DELAY=0 \
     ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "COND-NEW" >/dev/null 2>&1 ); then
  bad "a create that never becomes readable must FAIL after the bounded retry, not be assumed good (log: $(cat "$COND_LOG"))"
else ok "conditioned grant: an unreadable create fails after a BOUNDED retry (absence is retried, never assumed)"; fi

# (1e) Code shape: the create path re-establishes uniqueness with a `[].id` read
#      through az_discover_unique before `[0].condition` (extracted locally).
create_branch="$(awk '/^ensure_conditioned_role_assignment\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT" \
  | sed -n '/Creating CONDITIONED role assignment/,/^    return 0$/p')"
if printf '%s\n' "$create_branch" | grep -vE '^[[:space:]]*#' | matches 'az_discover_unique' \
   && printf '%s\n' "$create_branch" | grep -vE '^[[:space:]]*#' | matches '\[0\].condition'; then
  ok "conditioned grant: the create path re-reads [].id via az_discover_unique and [0].condition via az_discover"
else bad "the create path must re-establish uniqueness with an az_discover_unique [].id read and verify with a single-value [0].condition read"; fi

# (2) Existing assignment whose live condition MATCHES -> no-op (no churn).
: > "$COND_LOG"; LIVE_ID="/ra/1"; LIVE_COND="COND-SAME"
ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "COND-SAME" >/dev/null 2>&1
if [ ! -s "$COND_LOG" ]; then
  ok "conditioned grant: live condition matches -> no create, no delete (idempotent)"
else bad "a matching live condition must be a no-op (log: $(cat "$COND_LOG"))"; fi

# (2b) The match tolerates whitespace and case, or the grant would be reconciled
# on every run.
: > "$COND_LOG"; LIVE_ID="/ra/1"; LIVE_COND="  cond-same
"
ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "COND-SAME" >/dev/null 2>&1
if [ ! -s "$COND_LOG" ]; then
  ok "conditioned grant: match is whitespace/case-insensitive (no spurious re-grant churn)"
else bad "condition comparison must normalize whitespace/case (log: $(cat "$COND_LOG"))"; fi

# (2c) A multi-line live condition, the shape Azure stores. Counting output lines
#      would read it as several objects and die AMBIGUOUS on every re-run. Both
#      directions: no-op on match, reconcile on drift. Uniqueness stays enforced
#      on the id read (scenario 5).
multiline_cond="(
 (
  !(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})
 )
 OR
 (
  @Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals{11111111-1111-1111-1111-111111111111}
 )
)"
: > "$COND_LOG"; LIVE_ID="/ra/1"; LIVE_COND="$multiline_cond"
cond_status=0
ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "$multiline_cond" \
  >/dev/null 2>&1 || cond_status=$?
if [ "$cond_status" -eq 0 ] && [ ! -s "$COND_LOG" ]; then
  ok "conditioned grant: MULTI-LINE live condition that MATCHES -> compares and no-ops (does not die AMBIGUOUS)"
else bad "a multi-line live condition must be COMPARED as one value, not counted as N matches (exit=${cond_status}, log: $(cat "$COND_LOG"))"; fi

# ...and a multi-line live condition that DIFFERS still reconciles — IN PLACE.
: > "$COND_LOG"; LIVE_ID="/ra/1"; LIVE_COND="$multiline_cond"
cond_status=0
ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "${multiline_cond}
 AND (@Request[Microsoft.Authorization/roleAssignments:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase{'ServicePrincipal'})" \
  >/dev/null 2>&1 || cond_status=$?
if [ "$cond_status" -eq 0 ] && grep -q '^UPDATE' "$COND_LOG" \
   && ! grep -q '^DELETE' "$COND_LOG" && ! grep -q '^CREATE' "$COND_LOG"; then
  ok "conditioned grant: MULTI-LINE live condition that DRIFTED -> reconciled IN PLACE (update, no delete)"
else bad "a drifted multi-line condition must reconcile in place, not die AMBIGUOUS and not delete+create (exit=${cond_status}, log: $(cat "$COND_LOG"))"; fi

# Code shape: no condition read goes through the line-counting uniqueness guard.
cond_fn_body="$(awk '/^ensure_conditioned_role_assignment\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT")"
if printf '%s\n' "$cond_fn_body" | grep -vE '^[[:space:]]*#' \
     | matches 'az_discover_unique.*condition'; then
  bad "the CONDITION read-back must not go through az_discover_unique (it counts lines; a condition is a multi-line VALUE)"
else ok "the condition read-back bypasses the line-counting uniqueness guard (reads a single value)"; fi

# (3) THE REGRESSION THIS EXISTS FOR: existing assignment whose live condition
#     DIFFERS -> reconcile, never a silent no-op.
: > "$COND_LOG"; LIVE_ID="/ra/1"; LIVE_COND="COND-OLD"
ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "COND-NEW" >/dev/null 2>&1
if grep -q '^UPDATE' "$COND_LOG" && grep -q 'COND-NEW' "$COND_LOG"; then
  ok "conditioned grant: STALE live condition -> reconciled with the new condition"
else bad "a stale live condition MUST be reconciled, not silently accepted (log: $(cat "$COND_LOG"))"; fi

# (3a) Reconcile is one in-place update, never delete+create: the grant is never
#      absent, which matters because an apply may be running.
: > "$COND_LOG"; LIVE_ID="/ra/1"; LIVE_COND="COND-OLD"
ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "COND-NEW" >/dev/null 2>&1
if ! grep -q '^DELETE' "$COND_LOG" && ! grep -q '^CREATE' "$COND_LOG"; then
  ok "conditioned grant: reconcile NEVER deletes or re-creates (no no-grant window)"
else bad "reconciling a live condition must NOT delete+recreate the grant — that strips RBAC-admin mid-flight (log: $(cat "$COND_LOG"))"; fi

# (3b) The PUT changes only the condition: principalId, roleDefinitionId and scope
#      pass through verbatim.
if grep -q '"principalId": *"oid"' "$COND_LOG" \
   && grep -qi 'RBAC-ADMIN-GUID' "$COND_LOG" \
   && grep -q '"conditionVersion": *"2.0"' "$COND_LOG"; then
  ok "conditioned grant: the in-place PUT preserves principalId/roleDefinitionId and pins conditionVersion 2.0"
else bad "the in-place update must carry the existing principalId and roleDefinitionId through verbatim at condition-version 2.0 (log: $(cat "$COND_LOG"))"; fi

# (3c) Code shape: no role-assignment DELETE in the reconcile path.
if printf '%s\n' "$cond_fn_body" | grep -vE '^[[:space:]]*#' \
     | matches 'az role assignment delete'; then
  bad "ensure_conditioned_role_assignment must not delete a role assignment — reconcile IN PLACE (delete+create opens a no-grant window)"
else ok "ensure_conditioned_role_assignment contains no role-assignment delete (in-place reconcile only)"; fi

# (3d) The post-update read-back. With UPDATE_DURABLE=0 the mock accepts the PUT
#      but does not store it, so the helper must fail (CODING_STANDARDS.md "Every
#      check can fail"). In a subshell, because the helper dies; COND_READBACK_*
#      are small because the read-back retries before failing.
: > "$COND_LOG"; LIVE_ID="/ra/1"; LIVE_COND="COND-OLD"
if ( UPDATE_DURABLE=0 COND_READBACK_ATTEMPTS=2 COND_READBACK_DELAY=0 \
     ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "COND-NEW" >/dev/null 2>&1 ); then
  bad "an update ARM accepts but does not durably store MUST fail the helper — it left a stale condition live while reporting success (log: $(cat "$COND_LOG"))"
elif grep -q '^UPDATE' "$COND_LOG"; then
  ok "conditioned grant: an ACCEPTED-BUT-NOT-STORED update is caught by the read-back and FAILS (no false success)"
else bad "the helper failed, but never issued the in-place UPDATE — it failed for the wrong reason, so the read-back verification is not what was tested (log: $(cat "$COND_LOG"))"; fi

# ...and a durable update verifies and succeeds.
: > "$COND_LOG"; LIVE_ID="/ra/1"; LIVE_COND="COND-OLD"
cond_status=0
ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "COND-NEW" \
  >/dev/null 2>&1 || cond_status=$?
if [ "$cond_status" -eq 0 ] && grep -q '^UPDATE' "$COND_LOG"; then
  ok "conditioned grant: a DURABLE update verifies by read-back and succeeds"
else bad "a durable in-place update must verify and succeed (exit=${cond_status}, log: $(cat "$COND_LOG"))"; fi

# (3d-lag) Replica lag on the read-back is retried, not reported as failure. The
#      mock stores the PUT and returns the stale condition to the first two reads
#      (LAG_STALE_READS=2). Asserted together: exit 0, the UPDATE was issued, and
#      at least three condition reads (proving the retry ran).
: > "$COND_LOG"; LIVE_ID="/ra/1"; LIVE_COND="COND-OLD"
LAG_COUNT_FILE="$(mktemp)"; printf '0' > "$LAG_COUNT_FILE"
lag_status=0
( LAG_STALE_READS=2 LAG_STALE_COND="COND-OLD" COND_READBACK_ATTEMPTS=5 COND_READBACK_DELAY=0 \
  ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "COND-NEW" >/dev/null 2>&1 ) \
  || lag_status=$?
lag_reads="$(cat "$LAG_COUNT_FILE")"
if [ "$lag_status" -eq 0 ] && grep -q '^UPDATE' "$COND_LOG" && [ "$lag_reads" -ge 3 ]; then
  ok "conditioned grant: post-update REPLICA LAG is retried and converges (lag is not a verification failure)"
else bad "a post-update read-back that lags then converges must be RETRIED and succeed, like the create path (exit=${lag_status}, condition reads=${lag_reads}, log: $(cat "$COND_LOG"))"; fi
rm -f "$LAG_COUNT_FILE"
unset LAG_COUNT_FILE

# (3d-bounds) Code shape: both read-back loops use the same two overrides with
#      the same defaults, so the two paths cannot drift.
d3d_attempt_defaults="$(printf '%s\n' "$cond_fn_body" | grep -vE '^[[:space:]]*#' \
  | grep -c 'COND_READBACK_ATTEMPTS:-5' || true)"
d3d_delay_defaults="$(printf '%s\n' "$cond_fn_body" | grep -vE '^[[:space:]]*#' \
  | grep -c 'COND_READBACK_DELAY:-3' || true)"
if [ "$d3d_attempt_defaults" -eq 2 ] && [ "$d3d_delay_defaults" -eq 2 ]; then
  ok "conditioned grant: create and update read-backs share ONE retry strategy (same bounds, same defaults)"
else bad "both the create and the update read-back must use the SAME retry bounds (COND_READBACK_ATTEMPTS:-5 / COND_READBACK_DELAY:-3); got attempts=${d3d_attempt_defaults}, delay=${d3d_delay_defaults} (expected 2 each)"; fi

# (3e) Code shape: the post-update read-back is a single-value query, not through
#      the line-counting guard.
d3e_unique_count="$(printf '%s\n' "$cond_fn_body" | grep -vE '^[[:space:]]*#' \
  | grep -c 'az_discover_unique' || true)"
d3e_cond_reads="$(printf '%s\n' "$cond_fn_body" | grep -vE '^[[:space:]]*#' \
  | grep -c '\[0\].condition' || true)"
# Two az_discover_unique calls, both `[].id` reads (pre-create and post-create);
# at least three condition reads (drift, post-update, post-create).
if [ "$d3e_unique_count" -eq 2 ] && [ "$d3e_cond_reads" -ge 3 ]; then
  ok "conditioned grant: all three condition reads (drift + post-update + post-create verify) are single-value; only the two [].id reads use the uniqueness guard"
else bad "expected exactly TWO az_discover_unique calls (both [].id reads) and at least THREE single-value [0].condition reads (drift + post-update + post-create verification); got unique=${d3e_unique_count}, condition-reads=${d3e_cond_reads}"; fi
#      ...and pin the invariant DIRECTLY, not just by count: no az_discover_unique
#      call in this function may be a condition read.
if printf '%s\n' "$cond_fn_body" | grep -vE '^[[:space:]]*#' \
     | grep -A6 'az_discover_unique' | matches '\[0\].condition'; then
  bad "no condition read may be routed through az_discover_unique — its line-counting uniqueness guard reads a multi-line condition as N matching objects"
else ok "conditioned grant: no az_discover_unique call reads a condition (only [].id)"; fi

# (4) An EMPTY condition must be refused outright — a 'conditioned' RBAC-admin
#     grant with no condition is a full RBAC-administrator grant.
: > "$COND_LOG"; LIVE_ID=""; LIVE_COND=""
if (ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "" >/dev/null 2>&1); then
  bad "ensure_conditioned_role_assignment must REFUSE an empty condition (that is an unconditioned RBAC-admin grant)"
else ok "ensure_conditioned_role_assignment refuses an empty condition"; fi

# (5) The uniqueness guard on the assignment id still dies on two matching ids.
#     Run in a fresh `bash -c` with `set -euo pipefail`, as bootstrap.sh runs: an
#     `if ( ... )` would suppress errexit and let the caller continue past the die
#     with an empty id. Assert on the message and an empty mutation log.
AMBIG_LOG="$(mktemp)"
: > "$COND_LOG"
COND_LOG="$COND_LOG" "$BASH" -c '
  set -euo pipefail
  source "$1"
  az() {
    case "$*" in
      *"role assignment list"*"[].id"*) printf "/ra/1\n/ra/2" ;;
      *"role assignment list"*"-o json"*) printf "%s" "{\"id\":\"/ra/1\",\"condition\":\"COND-OLD\"}" ;;
      *"role assignment list"*condition*) printf "COND-OLD" ;;
      *"role assignment update"*) echo "UPDATE $*" >> "$COND_LOG" ;;
      *"role assignment create"*) echo "CREATE $*" >> "$COND_LOG" ;;
      *"role assignment delete"*) echo "DELETE $*" >> "$COND_LOG" ;;
      *) return 0 ;;
    esac
  }
  ensure_conditioned_role_assignment oid ServicePrincipal "RBAC Admin" /scope "COND-NEW"
  echo "REACHED-END-WITHOUT-DYING"
' _ "$BOOT" >"$AMBIG_LOG" 2>&1 && ambig_rc=0 || ambig_rc=$?

if [ "${ambig_rc}" -ne 0 ] && grep -q 'AMBIGUOUS' "$AMBIG_LOG" \
   && ! grep -q 'REACHED-END-WITHOUT-DYING' "$AMBIG_LOG"; then
  ok "conditioned grant: >1 matching assignment id still dies AMBIGUOUS (uniqueness guard intact)"
else bad "TWO matching role assignments must still be AMBIGUOUS -> die (rc=${ambig_rc}, output: $(cat "$AMBIG_LOG"))"; fi
[ ! -s "$COND_LOG" ] \
  && ok "conditioned grant: an ambiguous id set mutates NOTHING (no create, no update, no delete)" \
  || bad "an ambiguous assignment set must not create, update or delete anything (log: $(cat "$COND_LOG"))"
rm -f "$AMBIG_LOG"

unset -f az
rm -f "$COND_LOG"

# ===========================================================================
# Stale federated credentials are pruned, not merely left unmentioned
# ===========================================================================
# Trust is revoked by deleting the credential. The fixture name is deliberately
# outside the current map, so the test does not depend on any environment.
if grep -q '^prune_unexpected_federated_credentials()' "$BOOT"; then
  ok "prune_unexpected_federated_credentials helper exists"
else bad "bootstrap must prune federated credentials outside each identity's expected set"; fi
PRUNE_LOG="$(mktemp)"
FED_LIST="github-legacy-sandbox
github-development-infra-apply"
az() {
  case "$*" in
    *"federated-credential list"*) printf '%s\n' "$FED_LIST" ;;
    *"federated-credential delete"*) echo "DELETE $*" >> "$PRUNE_LOG" ;;
    *) return 0 ;;
  esac
}
: > "$PRUNE_LOG"
prune_unexpected_federated_credentials app-1 "github-development-infra-apply" >/dev/null 2>&1
if grep -q 'github-legacy-sandbox' "$PRUNE_LOG" && ! grep -q 'github-development-infra-apply' "$PRUNE_LOG"; then
  ok "prune DELETES the unexpected stale credential and KEEPS the expected one"
else bad "prune must delete only unexpected credentials (log: $(cat "$PRUNE_LOG"))"; fi
: > "$PRUNE_LOG"; FED_LIST="github-development-infra-apply"
prune_unexpected_federated_credentials app-1 "github-development-infra-apply" >/dev/null 2>&1
[ ! -s "$PRUNE_LOG" ] && ok "prune is a no-op when the live credential set already matches" \
  || bad "prune must not delete an expected credential (log: $(cat "$PRUNE_LOG"))"
unset -f az
rm -f "$PRUNE_LOG"
# Every identity function prunes (five call sites: plan, app-deploy,
# acceptance peer (HAR-61), agent-verify (#723), infra-apply).
prune_sites="$(grep -c 'prune_unexpected_federated_credentials "\$app_id"' "$BOOT" || true)"
[ "${prune_sites:-0}" -eq 5 ] \
  && ok "all five identities prune their federated credentials (${prune_sites}/5)" \
  || bad "each identity must prune its federated credentials (found ${prune_sites}, expected 5)"

# ===========================================================================
# The infra-apply identity is OIDC-only, distinct, and emits its client id
# ===========================================================================
if grep -q '^bootstrap_infra_apply_identity()' "$BOOT"; then
  ok "bootstrap_infra_apply_identity exists"
else bad "bootstrap must provision the dev infra-apply identity"; fi
if [ -n "${AAD_INFRA_APPLY_APP_NAME:-}" ] \
   && [ "${AAD_INFRA_APPLY_APP_NAME:-}" != "${AAD_APP_NAME:-}" ] \
   && [ "${AAD_INFRA_APPLY_APP_NAME:-}" != "${AAD_DEPLOY_APP_NAME:-}" ] \
   && [ "${AAD_INFRA_APPLY_APP_NAME:-}" != "${DEV_API_APP_NAME:-}" ]; then
  ok "the infra-apply identity is a SEPARATE AAD app from plan / app-deploy / API"
else bad "AAD_INFRA_APPLY_APP_NAME must be distinct from every other app name"; fi
if grep -q 'AZURE_INFRA_APPLY_CLIENT_ID' "$BOOT"; then
  ok "bootstrap emits AZURE_INFRA_APPLY_CLIENT_ID for the apply workflow"
else bad "bootstrap must emit AZURE_INFRA_APPLY_CLIENT_ID"; fi
# NO Microsoft Graph permission is ever requested for it — that closure is what
# stops the apply identity minting itself a second identity (F18).
if grep -Eq 'az ad app permission (add|grant|admin-consent)' "$BOOT"; then
  bad "no identity may be granted Microsoft Graph permissions (F18: that escalation path must stay CLOSED)"
else ok "no Microsoft Graph permission grant anywhere (F18 closed path)"; fi
# The F18 preconditions are recorded IN the code, so a future change that breaks
# them has to delete a comment that says it is breaking the threat model.
if grep -q 'F18' "$BOOT" && grep -qi 'INVALIDATES this' "$BOOT" && grep -qi 'threat model' "$BOOT"; then
  ok "the F18 closed-escalation-path preconditions are recorded in bootstrap.sh"
else bad "bootstrap.sh must record the F18 preconditions (no Graph, no subscription scope, separate state RG) as invalidating"; fi
# The three empirical facts the condition rests on are surfaced to the operator
# as BLOCKING pre-activation checks, not silently assumed.
if grep -q 'BLOCKING PRE-ACTIVATION CHECKS' "$BOOT" && grep -q 'mg23-live-acceptance.md' "$BOOT"; then
  ok "bootstrap prints the blocking pre-activation checklist and points at the acceptance doc"
else bad "bootstrap must print the B1/B2/B3 blocking pre-activation checks and reference mg23-live-acceptance.md"; fi
# This run creates no live SP and flips no switch.
if grep -q 'does NOT set DEV_TF_BACKEND_READY' "$BOOT"; then
  ok "bootstrap states plainly that it does not activate the loop (DEV_TF_BACKEND_READY untouched)"
else bad "bootstrap must state that it does not set DEV_TF_BACKEND_READY"; fi

# ===========================================================================
# No unreachable state-account fallback, no az_discover on `az ... show`
# ===========================================================================
# `az ... show` exits non-zero for not-found, so az_discover could never return
# the empty string an `else warn` branch waited for. Pin both: the dead branch is
# gone, and the lookup shape cannot come back.
if grep -q 'State storage account not found for blob-role scope' "$BOOT"; then
  bad "the UNREACHABLE state-account fallback branch is back — az_discover dies on an absent account (az … show returns non-zero for not-found), so this warn can never be reached and its 'run state bootstrap first' guidance is wrong"
else ok "no unreachable state-account fallback branch (the absent-account case cannot occur: bootstrap_state_backend runs first and the lookup fails loud)"; fi

if printf '%s\n' "$(grep -A3 'az_discover ' "$BOOT")" | matches 'az storage account show'; then
  bad "az_discover must not be used with 'az storage account show' — az_discover is for LIST-style queries whose empty result means ABSENT, and 'show' returns non-zero for not-found, so absence and error become indistinguishable"
else ok "no az_discover invocation wraps 'az storage account show' (single-value show reads go through state_account_id, which fails loud)"; fi

# ...and the three grant summaries the runbook relies on survive, unconditional.
sa_grant_oks="$(grep -c 'granted on container' "$BOOT" || true)"
if [ "$sa_grant_oks" -eq 3 ]; then
  ok "all three container-scoped grant confirmations survive the fallback removal (now unconditional)"
else bad "expected exactly 3 'granted on container' confirmations after removing the unreachable fallback; got ${sa_grant_oks}"; fi

# ===========================================================================
# Fail-fast preconditions and errexit-safe grants
# ===========================================================================
# bootstrap.sh changes live RBAC under `set -euo pipefail`; each test below pins
# shut a path that could abort it mid-sequence or let it pass a guard.

# --- T1: the tool preflight is enumerated and runs before any mutation ------
# A binary found missing mid-run (sha1sum on macOS) ended runs with every grant
# live and no environment protected.
req_missing=""
for t in az gh jq mktemp awk sed sort tr cut grep wc paste rm; do
  case " ${REQUIRED_TOOLS:-} " in
    *" $t "*) : ;;
    *) req_missing="${req_missing:+${req_missing} }${t}" ;;
  esac
done
# The sha1 tool is satisfied by EITHER implementation, so it is checked by name
# in the preflight body rather than listed as a plain tool name.
req_fn="$(awk '/^require_tools\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT")"
printf '%s\n' "$req_fn" | matches 'resolve_sha1_cmd' \
  || req_missing="${req_missing:+${req_missing} }sha1"
if [ -z "$req_missing" ]; then
  ok "T1: the tool preflight enumerates every external binary bootstrap.sh needs (incl. gh, jq and a sha1 tool)"
else bad "T1: require_tools must check these tools before any mutation, missing: ${req_missing}"; fi

if grep -q '| sha1sum' "$BOOT"; then
  bad "T1: bootstrap.sh must not pipe to a bare 'sha1sum' (macOS ships 'shasum', not 'sha1sum')"
else ok "T1: no bare '| sha1sum' — the sha1 implementation is resolved (sha1sum OR shasum)"; fi

# ...and with sha1sum off PATH, stable_guid still produces the same GUID, so a
# re-run on macOS reuses the same scope id.
guid_with="$(stable_guid seed)"
sha1_farm="$(mktemp -d)"
for b in cut shasum; do
  b_src="$(command -v "$b" 2>/dev/null || true)"
  [ -n "$b_src" ] && ln -sf "$b_src" "$sha1_farm/$b"
done
if [ -e "$sha1_farm/shasum" ]; then
  guid_without="FAILED"
  guid_without="$( PATH="$sha1_farm" SHA1_CMD="" stable_guid seed )" || guid_without="FAILED"
  if [ "$guid_without" = "$guid_with" ] \
     && printf '%s' "$guid_without" | matches -E '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'; then
    ok "T1: stable_guid works with sha1sum OFF PATH and derives the IDENTICAL GUID (idempotence preserved)"
  else bad "T1: stable_guid must fall back to shasum and derive the same GUID (with=${guid_with}, without=${guid_without})"; fi
else
  # No shasum on this machine — assert the fallback exists in source instead, so
  # the assertion count stays stable across platforms.
  if printf '%s\n' "$(awk '/^resolve_sha1_cmd\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT")" \
       | matches 'shasum'; then
    ok "T1: stable_guid resolves a sha1 tool with a shasum fallback (shasum absent here; source-asserted)"
  else bad "T1: resolve_sha1_cmd must fall back to 'shasum -a 1' when sha1sum is absent"; fi
fi
rm -rf "$sha1_farm"

# The preflight must run before the environment-map assertion and every
# bootstrap_* step (a banner `log` is not a mutation).
main_body="$(awk '/^main\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT")"
# Comments stripped first: main()'s comments name the calls they describe.
main_code="$(printf '%s\n' "$main_body" | grep -vE '^[[:space:]]*#')"
req_line="$(printf '%s\n' "$main_code" | grep -n 'require_tools' | head -1 | cut -d: -f1)"
first_work="$(printf '%s\n' "$main_code" | grep -nE 'assert_federated_environment_map|bootstrap_[a-z_]+' \
  | head -1 | cut -d: -f1)"
if [ -n "$req_line" ] && [ -n "$first_work" ] && [ "$req_line" -lt "$first_work" ]; then
  ok "T1: require_tools runs BEFORE any mutation in main() (nothing is provisioned when it dies)"
else bad "T1: require_tools must be the first work main() does (got require_tools@${req_line:-none}, first step@${first_work:-none})"; fi

# --- T2: the blocking pre-activation gate blocks ---------------------------
# Non-zero exit and no "Bootstrap complete" when an environment is unprotected.
t2_save_apply="$APPLY_ENV_STATUS"; t2_save_rec="$RECOVERY_ENV_STATUS"

APPLY_ENV_STATUS="PROTECTED"; RECOVERY_ENV_STATUS="UNVERIFIED"
t2_rc=0; assert_environments_protected >/dev/null 2>&1 || t2_rc=$?
[ "$t2_rc" -ne 0 ] \
  && ok "T2: an UNVERIFIED recovery environment fails the gate (non-zero)" \
  || bad "T2: the gate must FAIL when the recovery environment is not PROTECTED (rc=${t2_rc})"

APPLY_ENV_STATUS="UNVERIFIED"; RECOVERY_ENV_STATUS="PROTECTED"
t2_rc=0; assert_environments_protected >/dev/null 2>&1 || t2_rc=$?
[ "$t2_rc" -ne 0 ] \
  && ok "T2: an UNVERIFIED apply environment fails the gate (non-zero)" \
  || bad "T2: the gate must FAIL when the apply environment is not PROTECTED (rc=${t2_rc})"

APPLY_ENV_STATUS="PROTECTED"; RECOVERY_ENV_STATUS="PROTECTED"
t2_rc=0; assert_environments_protected >/dev/null 2>&1 || t2_rc=$?
[ "$t2_rc" -eq 0 ] \
  && ok "T2: BOTH environments PROTECTED passes the gate (exit 0)" \
  || bad "T2: the gate must PASS when both environments are PROTECTED (rc=${t2_rc})"

APPLY_ENV_STATUS="$t2_save_apply"; RECOVERY_ENV_STATUS="$t2_save_rec"

# ...and main() must not print its success line unless the gate passed.
t2_gate_line="$(printf '%s\n' "$main_code" | grep -n 'assert_environments_protected' | head -1 | cut -d: -f1)"
t2_done_line="$(printf '%s\n' "$main_code" | grep -n 'Bootstrap complete' | head -1 | cut -d: -f1)"
if [ -n "$t2_gate_line" ] && [ -n "$t2_done_line" ] && [ "$t2_gate_line" -lt "$t2_done_line" ]; then
  ok "T2: main() calls the gate BEFORE printing 'Bootstrap complete' (no success line behind a failed check)"
else bad "T2: main() must call assert_environments_protected before the success line (gate@${t2_gate_line:-none}, success@${t2_done_line:-none})"; fi

# --- T4: a failed or ambiguous discovery cannot fall through to a create ----
# A call wrapped in `|| die` turns errexit off inside the helper, so a die inside
# `$( )` left `existing` empty and the create ran.
T4_LOG="$(mktemp)"
"$BASH" -c '
  set -euo pipefail
  source "$1"
  az() {
    case "$*" in
      *"role assignment list"*"[].id"*) printf "/ra/1\n/ra/2" ;;
      *"role assignment create"*) echo "CREATE $*" ;;
      *) return 0 ;;
    esac
  }
  ensure_role_assignment oid User "Storage Blob Data Contributor" /subscriptions/s/rg/sa
  echo "REACHED-END-WITHOUT-DYING"
' _ "$BOOT" >"$T4_LOG" 2>&1 && t4_rc=0 || t4_rc=$?
if [ "$t4_rc" -ne 0 ] && grep -q 'AMBIGUOUS' "$T4_LOG" \
   && ! grep -q 'CREATE' "$T4_LOG" && ! grep -q 'REACHED-END-WITHOUT-DYING' "$T4_LOG"; then
  ok "T4: an AMBIGUOUS discovery in ensure_role_assignment fails LOUD and creates NOTHING"
else bad "T4: >1 matching assignment must abort before the create (rc=${t4_rc}, out: $(cat "$T4_LOG"))"; fi
rm -f "$T4_LOG"

# --- T4b: the same for the conditioned (RBAC-administrator) helper ----------
# A fall-through there issues a second RBAC-administrator assignment. A separate
# test because T4's greps match `ensure_role_assignment`, which the name
# `ensure_conditioned_role_assignment` does not contain.
T4B_LOG="$(mktemp)"
"$BASH" -c '
  set -euo pipefail
  source "$1"
  az() {
    case "$*" in
      *"role assignment list"*"[].id"*) printf "/ra/1\n/ra/2" ;;
      *"role assignment create"*) echo "CREATE $*" ;;
      *"role assignment update"*) echo "UPDATE $*" ;;
      *) return 0 ;;
    esac
  }
  # The call site suppresses errexit (`|| true`) on purpose: called bare, the
  # failing substitution trips errexit by itself and the test passes with or without
  # the guard. Only the in-function `|| exit 1` stops the fall-through here.
  ensure_conditioned_role_assignment oid ServicePrincipal "Role Based Access Control Administrator" /subscriptions/s/rg "@Request[x] StringEquals 1" || true
  echo "REACHED-END-WITHOUT-DYING"
' _ "$BOOT" >"$T4B_LOG" 2>&1 && t4b_rc=0 || t4b_rc=$?
if [ "$t4b_rc" -ne 0 ] && grep -q 'AMBIGUOUS' "$T4B_LOG" \
   && ! grep -q 'CREATE' "$T4B_LOG" && ! grep -q 'UPDATE' "$T4B_LOG" \
   && ! grep -q 'REACHED-END-WITHOUT-DYING' "$T4B_LOG"; then
  ok "T4b: an AMBIGUOUS discovery in ensure_conditioned_role_assignment fails LOUD and creates/updates NOTHING"
else bad "T4b: >1 matching assignment must abort ensure_conditioned_role_assignment before the create (rc=${t4b_rc}, out: $(cat "$T4B_LOG"))"; fi
rm -f "$T4B_LOG"

# ...and one `|| exit 1` per discovery in the conditioned helper, since each
# `$( )` can swallow a die.
t4b_fn="$(awk '/^ensure_conditioned_role_assignment\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT")"
t4b_disc="$(printf '%s\n' "$t4b_fn" | grep -cE '="\$\(az_discover(_unique)? ' || true)"
t4b_guard="$(printf '%s\n' "$t4b_fn" | grep -cE '\)"[[:space:]]*\|\|[[:space:]]*exit 1[[:space:]]*$' || true)"
if [ "$t4b_disc" -gt 0 ] && [ "$t4b_disc" -eq "$t4b_guard" ]; then
  ok "T4b: all ${t4b_disc} discoveries in ensure_conditioned_role_assignment carry '|| exit 1' (no swallowed subshell die)"
else bad "T4b: ensure_conditioned_role_assignment has ${t4b_disc} discovery call(s) but only ${t4b_guard} '|| exit 1' guard(s) — an unguarded discovery lets a failed/ambiguous read fall through inside the RBAC-administrator helper"; fi

# ...and no call site of either helper wraps it in `|| die` or `if !`: both turn
# errexit off.
for t4_fn_name in ensure_role_assignment ensure_conditioned_role_assignment; do
  # -A1 so a backslash-continued call is inspected whole; the boundary keeps
  # `ensure_role_assignment` from matching the conditioned helper's calls.
  t4_calls="$(grep -vE '^[[:space:]]*#' "$BOOT" | grep -A1 -E "(^|[^_])${t4_fn_name} \"" || true)"
  if printf '%s\n' "$t4_calls" | matches -E '\|\||^[[:space:]]*if ! ' ; then
    bad "T4: no ${t4_fn_name} call site may sit in a '|| …' or 'if ! …' context — that suppresses errexit inside the function and lets a failed discovery fall through to a create"
  else ok "T4: every ${t4_fn_name} call site is BARE (errexit and the guards stay in force)"; fi
done

# --- T5: no unreachable state-account fallbacks, no az_discover misuse -------
if grep -q 'State storage account not found for blob-role scope' "$BOOT"; then
  bad "T5: the unreachable state-account fallback branches (and their wrong guidance) must be gone"
else ok "T5: no unreachable 'state storage account not found' fallback remains"; fi
if grep -vE '^[[:space:]]*#' "$BOOT" | grep -A2 'az_discover "' | matches 'az storage account show'; then
  bad "T5: az_discover must not be used with 'az storage account show' — it is a LIST-style helper and show exits non-zero for not-found"
else ok "T5: no az_discover invocation wraps 'az storage account show' (the lookup asserts non-empty directly)"; fi

# ===========================================================================
# The zero-role dev acceptance peer identity
# ===========================================================================
# It shares the `development` subject with the app-deploy identity, the one
# exception the map allows, which is safe only while it holds no Azure role. Both
# halves are asserted.

# --- the map exception is NAMED, NARROW, and still fails closed elsewhere ----
[ "${ACCEPTANCE_PEER_ENVIRONMENT:-}" = "$APP_DEPLOY_ENVIRONMENT" ] \
  && ok "HAR-61: ACCEPTANCE_PEER_ENVIRONMENT is the app-deploy environment ('${APP_DEPLOY_ENVIRONMENT}')" \
  || bad "HAR-61: ACCEPTANCE_PEER_ENVIRONMENT must equal APP_DEPLOY_ENVIRONMENT (got '${ACCEPTANCE_PEER_ENVIRONMENT:-}')"
if grep -Eq '^ACCEPTANCE_PEER_ENVIRONMENT="\$APP_DEPLOY_ENVIRONMENT"$' "$BOOT"; then
  ok "HAR-61: the peer exception is a committed named constant bound to \$APP_DEPLOY_ENVIRONMENT (not env-overridable)"
else bad "HAR-61: ACCEPTANCE_PEER_ENVIRONMENT must be the literal constant \"\$APP_DEPLOY_ENVIRONMENT\""; fi

# The shipped map (peer + app-deploy sharing `development`) PASSES, and its log
# line names the shared environment and the peer.
har61_map_rc=0
har61_map_out="$( ( assert_federated_environment_map ) 2>&1 )" || har61_map_rc=$?
if [ "$har61_map_rc" -eq 0 ] \
   && printf '%s' "$har61_map_out" | matches -F "except '${APP_DEPLOY_ENVIRONMENT}'" \
   && printf '%s' "$har61_map_out" | matches -F "$AAD_ACCEPTANCE_PEER_APP_NAME"; then
  ok "HAR-61: the map ACCEPTS exactly the peer and app-deploy sharing '${APP_DEPLOY_ENVIRONMENT}', and its log line names both"
else bad "HAR-61: the shipped map must pass and name the shared environment and the peer (rc=${har61_map_rc}, out: ${har61_map_out})"; fi

# The peer on ANY other environment dies: one another identity owns, or one
# nobody uses, or none at all.
for har61_env in "$PLAN_IDENTITY_ENVIRONMENTS" "$INFRA_APPLY_ENVIRONMENT" "development-acceptance" "$RECOVERY_APPROVAL_ENVIRONMENT" ""; do
  har61_rc=0
  har61_err="$( ( ACCEPTANCE_PEER_ENVIRONMENT="$har61_env"; assert_federated_environment_map ) 2>&1 )" || har61_rc=$?
  if [ "$har61_rc" -ne 0 ] && printf '%s' "$har61_err" | matches 'acceptance peer'; then
    ok "HAR-61: a peer configured for '${har61_env}' (not the app-deploy environment) fails the map check"
  else bad "HAR-61: a peer on '${har61_env}' must die naming the acceptance peer (rc=${har61_rc}, out: ${har61_err})"; fi
done

# The exception launders no other duplicate: app-deploy colliding with
# infra-apply still dies on the collision itself.
har61_rc=0
har61_err="$( ( APP_DEPLOY_ENVIRONMENT="$INFRA_APPLY_ENVIRONMENT"; ACCEPTANCE_PEER_ENVIRONMENT="$INFRA_APPLY_ENVIRONMENT"; assert_federated_environment_map ) 2>&1 )" || har61_rc=$?
if [ "$har61_rc" -ne 0 ] && printf '%s' "$har61_err" | matches 'more than one identity federates'; then
  ok "HAR-61: app-deploy + infra-apply sharing an environment still dies, even with the peer alongside"
else bad "HAR-61: the peer exception must not admit an app-deploy/infra-apply collision (rc=${har61_rc}, out: ${har61_err})"; fi
# ...and a PLAN identity joining `development` (a third sharer of the subject)
# dies too: the exception is for the peer, not for the environment.
har61_rc=0
har61_err="$( ( PLAN_IDENTITY_ENVIRONMENTS="production ${APP_DEPLOY_ENVIRONMENT}"; assert_federated_environment_map ) 2>&1 )" || har61_rc=$?
if [ "$har61_rc" -ne 0 ] && printf '%s' "$har61_err" | matches 'more than one identity federates'; then
  ok "HAR-61: a plan identity sharing '${APP_DEPLOY_ENVIRONMENT}' still dies (the exception names the peer, not the environment)"
else bad "HAR-61: a plan identity on '${APP_DEPLOY_ENVIRONMENT}' must still be a collision (rc=${har61_rc}, out: ${har61_err})"; fi

# --- the peer is NEVER granted anything (static) -----------------------------
har61_fn="$(awk '/^bootstrap_acceptance_peer_identity\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT")"
if [ -n "$har61_fn" ] \
   && ! printf '%s\n' "$har61_fn" | grep -nE 'role assignment create|ensure_role_assignment|ensure_conditioned_role_assignment'; then
  ok "HAR-61: bootstrap_acceptance_peer_identity contains NO role grant (no 'role assignment create' / ensure_*role_assignment)"
else bad "HAR-61: bootstrap_acceptance_peer_identity must exist and never grant a role"; fi
if printf '%s\n' "$har61_fn" | matches -E 'credential reset|--password|--years|client-secret|add-password'; then
  bad "HAR-61: the acceptance peer must never mint a password or client secret"
else ok "HAR-61: the acceptance peer mints no password or client secret"; fi
har61_main="$(awk '/^main\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT" | grep -vE '^[[:space:]]*#')"
har61_deploy_line="$(printf '%s\n' "$har61_main" | grep -n '^[[:space:]]*bootstrap_deploy_identity' | head -1 | cut -d: -f1)"
har61_peer_line="$(printf '%s\n' "$har61_main" | grep -n '^[[:space:]]*bootstrap_acceptance_peer_identity' | head -1 | cut -d: -f1)"
if [ -n "$har61_deploy_line" ] && [ -n "$har61_peer_line" ] && [ "$har61_peer_line" -gt "$har61_deploy_line" ]; then
  ok "HAR-61: main() calls bootstrap_acceptance_peer_identity after bootstrap_deploy_identity"
else bad "HAR-61: main() must call bootstrap_acceptance_peer_identity after bootstrap_deploy_identity (deploy@${har61_deploy_line:-none}, peer@${har61_peer_line:-none})"; fi

# --- behaviour, against a stubbed az ----------------------------------------
# Stub at top level (bash 3.2). It reads HAR61_* globals and logs calls to a file,
# so calls made inside `$( )` are recorded too.
HAR61_LOG="$(mktemp)"
HAR61_NEW_APP="55555555-5555-5555-5555-555555555555"
HAR61_NEW_SP="66666666-6666-6666-6666-666666666666"
har61_reset() {
  HAR61_APP=""; HAR61_SP=""; HAR61_ROLES=""; HAR61_ROLES_FAIL=""
  HAR61_FC_NAMES=""; HAR61_FC_SUBJECT=""
  : > "$HAR61_LOG"
}
az() {
  case "$*" in
    *"ad app list"*)  printf '%s' "$HAR61_APP" ;;
    *"ad app create"*) echo "APP-CREATE $*" >> "$HAR61_LOG"; echo "$HAR61_NEW_APP" ;;
    *"ad sp list"*)   printf '%s' "$HAR61_SP" ;;
    *"ad sp create"*) echo "SP-CREATE $*" >> "$HAR61_LOG"; echo "$HAR61_NEW_SP" ;;
    *"role assignment list"*)
      echo "ROLE-LIST $*" >> "$HAR61_LOG"
      [ -n "$HAR61_ROLES_FAIL" ] && return 1
      printf '%s' "$HAR61_ROLES" ;;
    *"role assignment"*) echo "ROLE-MUTATE $*" >> "$HAR61_LOG" ;;
    *"federated-credential list"*"[].name"*) printf '%s' "$HAR61_FC_NAMES" ;;
    *"federated-credential list"*) printf '%s' "$HAR61_FC_SUBJECT" ;;
    *"federated-credential create"*) echo "FC-CREATE $*" >> "$HAR61_LOG" ;;
    *"federated-credential delete"*) echo "FC-DELETE $*" >> "$HAR61_LOG" ;;
    *) echo "OTHER $*" >> "$HAR61_LOG" ;;
  esac
}
har61_run() {
  HAR61_RC=0
  HAR61_OUT="$( ( OIDC_SUBJECT_PREFIX="repo:${GITHUB_REPO}"; bootstrap_acceptance_peer_identity ) 2>&1 )" || HAR61_RC=$?
}
HAR61_SUBJECT="repo:${GITHUB_REPO}:environment:${APP_DEPLOY_ENVIRONMENT}"

# ABSENT: app and SP are created, roles are checked, one credential is minted.
har61_reset
har61_run
if [ "$HAR61_RC" -eq 0 ] \
   && grep -q "^APP-CREATE ad app create --display-name ${AAD_ACCEPTANCE_PEER_APP_NAME} " "$HAR61_LOG" \
   && grep -q "^SP-CREATE ad sp create --id ${HAR61_NEW_APP} " "$HAR61_LOG"; then
  ok "HAR-61: an ABSENT peer is created (app '${AAD_ACCEPTANCE_PEER_APP_NAME}' + its service principal)"
else bad "HAR-61: an absent peer must be created (rc=${HAR61_RC}, log: $(cat "$HAR61_LOG"), out: ${HAR61_OUT})"; fi
grep -q "^ROLE-LIST role assignment list --assignee ${HAR61_NEW_SP} --all " "$HAR61_LOG" \
  && ok "HAR-61: the peer's role assignments are listed across the subscription (--assignee <sp object id> --all)" \
  || bad "HAR-61: the zero-role check must list assignments with --assignee <sp object id> --all (log: $(cat "$HAR61_LOG"))"
if [ "$(grep -c '^FC-CREATE' "$HAR61_LOG" || true)" -eq 1 ] \
   && grep -A20 '^FC-CREATE' "$HAR61_LOG" | matches -F '"name": "github-acceptance-peer-development"' \
   && grep -A20 '^FC-CREATE' "$HAR61_LOG" | matches -F "\"subject\": \"${HAR61_SUBJECT}\""; then
  ok "HAR-61: exactly ONE federated credential, github-acceptance-peer-development -> ${HAR61_SUBJECT}"
else bad "HAR-61: expected one credential github-acceptance-peer-development on ${HAR61_SUBJECT} (log: $(cat "$HAR61_LOG"))"; fi
if grep -qE '^(ROLE-MUTATE|OTHER)' "$HAR61_LOG"; then
  bad "HAR-61: the peer run issued an unexpected az call (a grant, a secret, or something unmodelled): $(grep -E '^(ROLE-MUTATE|OTHER)' "$HAR61_LOG")"
else ok "HAR-61: the peer run grants no role and makes no other az call (no secret, no assignment)"; fi
printf '%s' "$HAR61_OUT" | matches -F "AZURE_ACCEPTANCE_PEER_CLIENT_ID = ${HAR61_NEW_APP}" \
  && ok "HAR-61: the paste-ready AZURE_ACCEPTANCE_PEER_CLIENT_ID coordinate is emitted with the appId" \
  || bad "HAR-61: the summary must emit 'AZURE_ACCEPTANCE_PEER_CLIENT_ID = <appId>' (out: ${HAR61_OUT})"
printf '%s' "$HAR61_OUT" | matches -F "functions_auth_allowed_client_app_ids gains \"${HAR61_NEW_APP}\"" \
  && ok "HAR-61: the summary says the dev functions_auth_allowed_client_app_ids gains the same id" \
  || bad "HAR-61: the summary must name the functions_auth_allowed_client_app_ids change (out: ${HAR61_OUT})"

# PRESENT: everything is reused and a correct credential is left alone.
har61_reset
HAR61_APP="77777777-7777-7777-7777-777777777777"; HAR61_SP="88888888-8888-8888-8888-888888888888"
HAR61_FC_NAMES="github-acceptance-peer-development"; HAR61_FC_SUBJECT="$HAR61_SUBJECT"
har61_run
if [ "$HAR61_RC" -eq 0 ] && ! grep -qE '^(APP-CREATE|SP-CREATE|FC-CREATE|FC-DELETE|ROLE-MUTATE|OTHER)' "$HAR61_LOG" \
   && grep -q "^ROLE-LIST role assignment list --assignee ${HAR61_SP} --all " "$HAR61_LOG" \
   && printf '%s' "$HAR61_OUT" | matches -F "AZURE_ACCEPTANCE_PEER_CLIENT_ID = ${HAR61_APP}"; then
  ok "HAR-61: a PRESENT peer is reused (no create, no credential churn) and its roles are still re-checked"
else bad "HAR-61: a present peer must be reused and re-verified (rc=${HAR61_RC}, log: $(cat "$HAR61_LOG"), out: ${HAR61_OUT})"; fi

# A stray credential on another environment is PRUNED.
har61_reset
HAR61_APP="77777777-7777-7777-7777-777777777777"; HAR61_SP="88888888-8888-8888-8888-888888888888"
HAR61_FC_NAMES="github-acceptance-peer-development
github-acceptance-peer-production"; HAR61_FC_SUBJECT="$HAR61_SUBJECT"
har61_run
if [ "$HAR61_RC" -eq 0 ] && grep -q '^FC-DELETE.*github-acceptance-peer-production' "$HAR61_LOG" \
   && ! grep -q '^FC-DELETE.*github-acceptance-peer-development' "$HAR61_LOG"; then
  ok "HAR-61: a peer credential on any other environment is deleted (one trust path only)"
else bad "HAR-61: an unexpected peer credential must be pruned (rc=${HAR61_RC}, log: $(cat "$HAR61_LOG"))"; fi

# ANY role assignment: the bootstrap DIES and federates nothing.
har61_reset
HAR61_APP="77777777-7777-7777-7777-777777777777"; HAR61_SP="88888888-8888-8888-8888-888888888888"
HAR61_ROLES="$(printf 'Reader\t/subscriptions/11111111-1111-1111-1111-111111111111')"
har61_run
if [ "$HAR61_RC" -ne 0 ] && printf '%s' "$HAR61_OUT" | matches 'must hold NONE' \
   && printf '%s' "$HAR61_OUT" | matches 'Reader' \
   && ! grep -qE '^(FC-CREATE|FC-DELETE|ROLE-MUTATE)' "$HAR61_LOG" \
   && ! printf '%s' "$HAR61_OUT" | matches 'AZURE_ACCEPTANCE_PEER_CLIENT_ID'; then
  ok "HAR-61: a peer holding ANY role assignment makes bootstrap DIE (names the role, federates nothing, emits nothing)"
else bad "HAR-61: a peer with a role must die before federating (rc=${HAR61_RC}, log: $(cat "$HAR61_LOG"), out: ${HAR61_OUT})"; fi

# The role listing ERRORS: that is not "no roles". Fail closed.
har61_reset
HAR61_APP="77777777-7777-7777-7777-777777777777"; HAR61_SP="88888888-8888-8888-8888-888888888888"
HAR61_ROLES_FAIL=1
har61_run
if [ "$HAR61_RC" -ne 0 ] && printf '%s' "$HAR61_OUT" | matches 'discovery failed' \
   && ! grep -qE '^(FC-CREATE|FC-DELETE)' "$HAR61_LOG"; then
  ok "HAR-61: a FAILED role listing is not read as zero roles (dies, federates nothing)"
else bad "HAR-61: a failed role listing must die before federating (rc=${HAR61_RC}, log: $(cat "$HAR61_LOG"), out: ${HAR61_OUT})"; fi

har61_reset
HAR61_APP="$(printf '77777777-7777-7777-7777-777777777777\n99999999-9999-9999-9999-999999999999')"
har61_run
if [ "$HAR61_RC" -ne 0 ] && printf '%s' "$HAR61_OUT" | matches 'AMBIGUOUS' && [ ! -s "$HAR61_LOG" ]; then
  ok "HAR-61: an AMBIGUOUS peer display name dies before anything is created or federated"
else bad "HAR-61: duplicate peer apps must die with nothing done (rc=${HAR61_RC}, log: $(cat "$HAR61_LOG"))"; fi

# Called on its own with the peer pointed elsewhere: dies, touches nothing.
har61_reset
HAR61_RC=0
HAR61_OUT="$( ( OIDC_SUBJECT_PREFIX="repo:${GITHUB_REPO}"; ACCEPTANCE_PEER_ENVIRONMENT="production"; bootstrap_acceptance_peer_identity ) 2>&1 )" || HAR61_RC=$?
if [ "$HAR61_RC" -ne 0 ] && [ ! -s "$HAR61_LOG" ]; then
  ok "HAR-61: bootstrap_acceptance_peer_identity refuses any environment but '${APP_DEPLOY_ENVIRONMENT}' even when called directly"
else bad "HAR-61: the peer function must refuse a non-app-deploy environment before any az call (rc=${HAR61_RC}, log: $(cat "$HAR61_LOG"))"; fi

unset -f az har61_reset har61_run
rm -f "$HAR61_LOG"

# ===========================================================================
# The zero-role dev agent-verify identity (#723)
# ===========================================================================
# The caller agent.yml runs sign in as to drive the real app. It federates the
# repository's own claims (main and pull_request), never an environment, so it
# is safe only while it holds no Azure role: both halves are asserted.

# --- the claim set is fixed, and anything else dies -------------------------
if grep -Eq '^AAD_AGENT_VERIFY_APP_NAME="meatgeek-v2-dev-agent-verify"$' "$BOOT" \
   && grep -Eq '^AGENT_VERIFY_CLAIMS="ref:refs/heads/main pull_request"$' "$BOOT" \
   && grep -Eq '^AGENT_VERIFY_VARIABLE="AZURE_AGENT_VERIFY_CLIENT_ID"$' "$BOOT" \
   && grep -Eq '^AGENT_VERIFY_TENANT_VARIABLE="AZURE_AGENT_VERIFY_TENANT_ID"$' "$BOOT" \
   && grep -Eq '^AGENT_VERIFY_SCOPE_VARIABLE="AZURE_AGENT_VERIFY_SCOPE"$' "$BOOT"; then
  ok "#723: the agent-verify name, claims and three variable names are committed constants (not env-overridable)"
else bad "#723: AAD_AGENT_VERIFY_APP_NAME / AGENT_VERIFY_CLAIMS / the three AGENT_VERIFY_*VARIABLE names must be literal constants"; fi

for mg723_claims in \
  "ref:refs/heads/main pull_request environment:development" \
  "environment:development" \
  "ref:refs/heads/main" \
  "ref:refs/heads/main pull_request ref:refs/heads/feature" \
  "ref:refs/heads/* pull_request" \
  ""; do
  mg723_rc=0
  mg723_err="$( ( AGENT_VERIFY_CLAIMS="$mg723_claims"; assert_federated_environment_map ) 2>&1 )" || mg723_rc=$?
  if [ "$mg723_rc" -ne 0 ] && printf '%s' "$mg723_err" | matches 'ENVIRONMENT MAP COLLISION: the agent-verify identity'; then
    ok "#723: agent-verify claims '${mg723_claims}' fail the map check (ENVIRONMENT MAP COLLISION)"
  else bad "#723: agent-verify claims '${mg723_claims}' must die in the map check (rc=${mg723_rc}, out: ${mg723_err})"; fi
done

# The composer builds exactly the two subjects and refuses every other claim.
mg723_got="$( ( OIDC_SUBJECT_PREFIX="repo:${GITHUB_REPO}"
  federated_agent_verify_subject "ref:refs/heads/main"; printf '\n'
  federated_agent_verify_subject "pull_request" ) 2>/dev/null )"
[ "$mg723_got" = "repo:${GITHUB_REPO}:ref:refs/heads/main
repo:${GITHUB_REPO}:pull_request" ] \
  && ok "#723: the composer builds <prefix>:ref:refs/heads/main and <prefix>:pull_request" \
  || bad "#723: the composer must build the two repository-claim subjects (got '${mg723_got}')"
for mg723_claim in "environment:development" "environment:${INFRA_APPLY_ENVIRONMENT}" "ref:refs/heads/feature" "ref:refs/tags/v1" ""; do
  if ( OIDC_SUBJECT_PREFIX="repo:${GITHUB_REPO}"; federated_agent_verify_subject "$mg723_claim" ) >/dev/null 2>&1; then
    bad "#723: the composer must refuse claim '${mg723_claim}'"
  else ok "#723: the composer refuses claim '${mg723_claim}'"; fi
done
if ( OIDC_SUBJECT_PREFIX=""; federated_agent_verify_subject "pull_request" ) >/dev/null 2>&1; then
  bad "#723: the composer must refuse an unresolved prefix"
else ok "#723: the composer refuses an unresolved prefix"; fi

# --- static: never a grant, a secret or a Graph permission ---------------------
mg723_fn="$(awk '/^bootstrap_agent_verify_identity\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT")"
if [ -n "$mg723_fn" ] \
   && ! printf '%s\n' "$mg723_fn" | matches -E 'role assignment create|ensure_role_assignment|ensure_conditioned_role_assignment|credential reset|--password|add-password|client-secret|ad app permission|appRoleAssignments|oauth2PermissionGrants|required-resource-accesses|requiredResourceAccess|ensure_graph_admin_consent|federated_environment_subject'; then
  ok "#723: bootstrap_agent_verify_identity grants no role, mints no secret, asks for no Graph permission and builds no environment subject"
else bad "#723: bootstrap_agent_verify_identity must exist and never grant a role, a secret, a permission or an environment subject"; fi
mg723_main="$(awk '/^main\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT" | grep -vE '^[[:space:]]*#')"
if printf '%s\n' "$mg723_main" | awk '/^[[:space:]]*bootstrap_dev_api_registration/{api=NR} /^[[:space:]]*bootstrap_agent_verify_identity/{av=NR} END{exit !(api && av && av > api)}'; then
  ok "#723: main() calls bootstrap_agent_verify_identity after bootstrap_dev_api_registration (its scope needs the API)"
else bad "#723: main() must call bootstrap_agent_verify_identity after bootstrap_dev_api_registration"; fi

# --- behaviour, against a stubbed az and gh ---------------------------------
# State lives in files, so the creates of a first run are what a second run
# lists: the second run must be a no-op.
MG723="$(mktemp -d)"
MG723_NEW_APP="abababab-abab-abab-abab-abababababab"
MG723_NEW_SP="cdcdcdcd-cdcd-cdcd-cdcd-cdcdcdcdcdcd"
MG723_TENANT="efefefef-efef-efef-efef-efefefefefef"
MG723_API_APP="348570b2-44e5-41a6-ad15-2a7032366130"
MG723_SCOPE="api://${MG723_API_APP}/.default"
mg723_reset() {
  rm -rf "${MG723:?}"/*
  : > "$MG723/log"; : > "$MG723/fc"; : > "$MG723/vars"
  MG723_ROLES=""; MG723_ROLES_FAIL=""; MG723_API="$MG723_API_APP"; MG723_VARS_FAIL=""
}
# Stands in for az: `ad app list --display-name` (both the agent-verify app and
# the dev API registration), `account show`, `ad sp`, `role assignment list` and
# `ad app federated-credential` list/create/delete, with az's tsv output.
az() {
  local id cred name
  case "$*" in
    *"ad app list --display-name ${DEV_API_APP_NAME} "*) printf '%s' "$MG723_API" ;;
    *"ad app list"*)  cat "$MG723/app" 2>/dev/null ;;
    "account show --query tenantId -o tsv") echo "$MG723_TENANT" ;;
    *"ad app create"*) echo "APP-CREATE $*" >> "$MG723/log"; printf '%s' "$MG723_NEW_APP" > "$MG723/app"; echo "$MG723_NEW_APP" ;;
    *"ad sp list"*)   cat "$MG723/sp" 2>/dev/null ;;
    *"ad sp create"*) echo "SP-CREATE $*" >> "$MG723/log"; printf '%s' "$MG723_NEW_SP" > "$MG723/sp"; echo "$MG723_NEW_SP" ;;
    *"role assignment list"*)
      echo "ROLE-LIST $*" >> "$MG723/log"
      [ -n "$MG723_ROLES_FAIL" ] && return 1
      printf '%s' "$MG723_ROLES" ;;
    *"role assignment"*) echo "ROLE-MUTATE $*" >> "$MG723/log" ;;
    *"federated-credential list"*"[].name"*) cut -f1 "$MG723/fc" ;;
    *"federated-credential list"*)
      name="$(printf '%s' "$*" | sed -n "s/.*name=='\([^']*\)'.*/\1/p")"
      awk -F'\t' -v n="$name" '$1 == n { print $2 }' "$MG723/fc" ;;
    *"federated-credential create"*)
      echo "FC-CREATE $*" >> "$MG723/log"
      cred="$(printf '%s' "$*" | tr -d '\n')"
      name="$(printf '%s' "$cred" | sed -n 's/.*"name": "\([^"]*\)".*/\1/p')"
      id="$(printf '%s' "$cred" | sed -n 's/.*"subject": "\([^"]*\)".*/\1/p')"
      printf '%s\t%s\n' "$name" "$id" >> "$MG723/fc" ;;
    *"federated-credential delete"*)
      echo "FC-DELETE $*" >> "$MG723/log"
      name="$(printf '%s' "$*" | sed -n 's/.*--federated-credential-id \([^ ]*\).*/\1/p')"
      awk -F'\t' -v n="$name" '$1 != n' "$MG723/fc" > "$MG723/fc.new"; mv "$MG723/fc.new" "$MG723/fc" ;;
    *) echo "OTHER $*" >> "$MG723/log" ;;
  esac
}
# Stands in for `gh variable list` (non-TTY output: NAME<TAB>VALUE<TAB>...) and
# `gh variable set NAME --repo R --body V`.
gh() {
  case "$*" in
    "variable list --repo ${GITHUB_REPO}") [ -n "$MG723_VARS_FAIL" ] && return 1; cat "$MG723/vars" ;;
    "variable set "*" --repo ${GITHUB_REPO} --body "*)
      echo "VAR-SET $*" >> "$MG723/log"
      awk -F'\t' -v n="$3" '$1 != n' "$MG723/vars" > "$MG723/vars.new"
      printf '%s\t%s\n' "$3" "$7" >> "$MG723/vars.new"; mv "$MG723/vars.new" "$MG723/vars" ;;
    *) echo "GH-OTHER $*" >> "$MG723/log"; return 1 ;;
  esac
}
mg723_run() {
  MG723_RC=0
  MG723_OUT="$( ( OIDC_SUBJECT_PREFIX="repo:${GITHUB_REPO}"; bootstrap_agent_verify_identity ) 2>&1 )" || MG723_RC=$?
}
MG723_MAIN_SUBJECT="repo:${GITHUB_REPO}:ref:refs/heads/main"
MG723_PR_SUBJECT="repo:${GITHUB_REPO}:pull_request"

# FIRST RUN: the app and SP are created, roles are checked, exactly the two
# subjects are federated, and the three repository variables are set.
mg723_reset
mg723_run
if [ "$MG723_RC" -eq 0 ] \
   && grep -q "^APP-CREATE ad app create --display-name ${AAD_AGENT_VERIFY_APP_NAME} " "$MG723/log" \
   && grep -q "^SP-CREATE ad sp create --id ${MG723_NEW_APP} " "$MG723/log"; then
  ok "#723: an ABSENT agent-verify identity is created (app '${AAD_AGENT_VERIFY_APP_NAME}' + its service principal)"
else bad "#723: an absent agent-verify identity must be created (rc=${MG723_RC}, log: $(cat "$MG723/log"), out: ${MG723_OUT})"; fi
grep -q "^ROLE-LIST role assignment list --assignee ${MG723_NEW_SP} --all " "$MG723/log" \
  && ok "#723: its role assignments are listed across the subscription (--assignee <sp object id> --all)" \
  || bad "#723: the zero-role check must list assignments with --assignee <sp object id> --all (log: $(cat "$MG723/log"))"
mg723_fc="$(sort "$MG723/fc")"
if [ "$mg723_fc" = "$(printf 'github-agent-verify-main\t%s\ngithub-agent-verify-pull-request\t%s' "$MG723_MAIN_SUBJECT" "$MG723_PR_SUBJECT")" ]; then
  ok "#723: exactly TWO federated subjects: ${MG723_MAIN_SUBJECT} and ${MG723_PR_SUBJECT}"
else bad "#723: expected exactly the main and pull_request subjects (got: ${mg723_fc})"; fi
if grep -qE '^(ROLE-MUTATE|OTHER|GH-OTHER)' "$MG723/log"; then
  bad "#723: the run issued an unexpected call (a grant, a secret, an environment variable or something unmodelled): $(grep -E '^(ROLE-MUTATE|OTHER|GH-OTHER)' "$MG723/log")"
else ok "#723: the run grants no role and makes no other az or gh call"; fi
mg723_vars="$(printf 'AZURE_AGENT_VERIFY_CLIENT_ID\t%s\nAZURE_AGENT_VERIFY_SCOPE\t%s\nAZURE_AGENT_VERIFY_TENANT_ID\t%s' "$MG723_NEW_APP" "$MG723_SCOPE" "$MG723_TENANT")"
if [ "$(sort "$MG723/vars")" = "$mg723_vars" ] \
   && grep -q "^VAR-SET variable set AZURE_AGENT_VERIFY_CLIENT_ID --repo ${GITHUB_REPO} --body ${MG723_NEW_APP}$" "$MG723/log" \
   && grep -q "^VAR-SET variable set AZURE_AGENT_VERIFY_TENANT_ID --repo ${GITHUB_REPO} --body ${MG723_TENANT}$" "$MG723/log" \
   && grep -q "^VAR-SET variable set AZURE_AGENT_VERIFY_SCOPE --repo ${GITHUB_REPO} --body api://${MG723_API_APP}/.default$" "$MG723/log"; then
  ok "#723: the three REPOSITORY variables are set (no --env): client id = appId, tenant id, scope = api://<dev API appId>/.default"
else bad "#723: the three repository variables must be set (vars: $(cat "$MG723/vars"), log: $(cat "$MG723/log"))"; fi
if printf '%s' "$MG723_OUT" | matches -F "AZURE_AGENT_VERIFY_CLIENT_ID = ${MG723_NEW_APP}" \
   && printf '%s' "$MG723_OUT" | matches -F "AZURE_AGENT_VERIFY_TENANT_ID = ${MG723_TENANT}" \
   && printf '%s' "$MG723_OUT" | matches -F "AZURE_AGENT_VERIFY_SCOPE = ${MG723_SCOPE}" \
   && printf '%s' "$MG723_OUT" | matches -F "apps/infrastructure/environments/dev.tfvars" \
   && printf '%s' "$MG723_OUT" | matches -F "functions_auth_allowed_client_app_ids gains \"${MG723_NEW_APP}\""; then
  ok "#723: the summary prints the client id and names the dev.tfvars functions_auth_allowed_client_app_ids follow-up"
else bad "#723: the summary must print the client id and the tfvars follow-up (out: ${MG723_OUT})"; fi

# SECOND RUN on the state the first left: nothing is created, deleted or set.
: > "$MG723/log"
mg723_run
if [ "$MG723_RC" -eq 0 ] && ! grep -qE '^(APP-CREATE|SP-CREATE|FC-CREATE|FC-DELETE|ROLE-MUTATE|VAR-SET|OTHER|GH-OTHER)' "$MG723/log" \
   && grep -q "^ROLE-LIST role assignment list --assignee ${MG723_NEW_SP} --all " "$MG723/log" \
   && [ "$(sort "$MG723/fc")" = "$mg723_fc" ]; then
  ok "#723: a second run is a no-op (no create, no credential churn, no variable write) and still re-checks roles"
else bad "#723: a second run must change nothing (rc=${MG723_RC}, log: $(cat "$MG723/log"), out: ${MG723_OUT})"; fi

# A stray credential (an environment subject someone added) is PRUNED, and a
# right-named credential with a drifted subject is reconciled.
mg723_reset
printf '%s' "$MG723_NEW_APP" > "$MG723/app"; printf '%s' "$MG723_NEW_SP" > "$MG723/sp"
printf 'github-agent-verify-main\trepo:%s:ref:refs/heads/feature\ngithub-agent-verify-development\trepo:%s:environment:development\n' "$GITHUB_REPO" "$GITHUB_REPO" > "$MG723/fc"
mg723_run
if [ "$MG723_RC" -eq 0 ] && [ "$(sort "$MG723/fc")" = "$mg723_fc" ] \
   && grep -q '^FC-DELETE.*github-agent-verify-development' "$MG723/log"; then
  ok "#723: a stray environment credential is deleted and a drifted subject is reconciled (the two subjects only)"
else bad "#723: stray or drifted credentials must end as exactly the two subjects (rc=${MG723_RC}, fc: $(cat "$MG723/fc"), log: $(cat "$MG723/log"))"; fi

# ANY role assignment: bootstrap DIES, federates nothing, sets nothing.
mg723_reset
printf '%s' "$MG723_NEW_APP" > "$MG723/app"; printf '%s' "$MG723_NEW_SP" > "$MG723/sp"
MG723_ROLES="$(printf 'Reader\t/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/meatgeek-v2-dev-rg')"
mg723_run
if [ "$MG723_RC" -ne 0 ] && printf '%s' "$MG723_OUT" | matches 'ENVIRONMENT MAP COLLISION: the dev agent-verify identity' \
   && printf '%s' "$MG723_OUT" | matches 'must hold NONE' \
   && printf '%s' "$MG723_OUT" | matches 'Reader' \
   && ! grep -qE '^(FC-CREATE|FC-DELETE|ROLE-MUTATE|VAR-SET)' "$MG723/log" \
   && ! printf '%s' "$MG723_OUT" | matches 'AZURE_AGENT_VERIFY_CLIENT_ID ='; then
  ok "#723: an agent-verify identity holding ANY role makes bootstrap DIE (names the role, federates nothing, sets nothing)"
else bad "#723: a role on the agent-verify identity must die before federating (rc=${MG723_RC}, log: $(cat "$MG723/log"), out: ${MG723_OUT})"; fi

# The role listing ERRORS: that is not "no roles".
mg723_reset
MG723_ROLES_FAIL=1
mg723_run
if [ "$MG723_RC" -ne 0 ] && printf '%s' "$MG723_OUT" | matches 'discovery failed' \
   && ! grep -qE '^(FC-CREATE|FC-DELETE|VAR-SET)' "$MG723/log"; then
  ok "#723: a FAILED role listing is not read as zero roles (dies, federates nothing)"
else bad "#723: a failed role listing must die before federating (rc=${MG723_RC}, log: $(cat "$MG723/log"), out: ${MG723_OUT})"; fi

# Called on its own with another claim configured: dies before any call.
mg723_reset
MG723_RC=0
# shellcheck disable=SC2034  # MG723_OUT is read by the assertion below
MG723_OUT="$( ( OIDC_SUBJECT_PREFIX="repo:${GITHUB_REPO}"; AGENT_VERIFY_CLAIMS="ref:refs/heads/main pull_request environment:development"; bootstrap_agent_verify_identity ) 2>&1 )" || MG723_RC=$?
if [ "$MG723_RC" -ne 0 ] && printf '%s' "$MG723_OUT" | matches 'ENVIRONMENT MAP COLLISION' && [ ! -s "$MG723/log" ]; then
  ok "#723: bootstrap_agent_verify_identity refuses any other subject even when called directly, before any call"
else bad "#723: the function must refuse another claim before any call (rc=${MG723_RC}, log: $(cat "$MG723/log"), out: ${MG723_OUT})"; fi

# A variable that holds ANOTHER value is rewritten; the ones already right are not.
mg723_reset
printf '%s' "$MG723_NEW_APP" > "$MG723/app"; printf '%s' "$MG723_NEW_SP" > "$MG723/sp"
printf 'github-agent-verify-main\t%s\ngithub-agent-verify-pull-request\t%s\n' "$MG723_MAIN_SUBJECT" "$MG723_PR_SUBJECT" > "$MG723/fc"
printf 'AZURE_AGENT_VERIFY_CLIENT_ID\t%s\nAZURE_AGENT_VERIFY_TENANT_ID\t%s\nAZURE_AGENT_VERIFY_SCOPE\tapi://stale/.default\n' "$MG723_NEW_APP" "$MG723_TENANT" > "$MG723/vars"
mg723_run
if [ "$MG723_RC" -eq 0 ] && [ "$(sort "$MG723/vars")" = "$mg723_vars" ] \
   && [ "$(grep -c '^VAR-SET' "$MG723/log")" -eq 1 ] \
   && grep -q "^VAR-SET variable set AZURE_AGENT_VERIFY_SCOPE " "$MG723/log"; then
  ok "#723: a repository variable holding another value is rewritten, and only that one"
else bad "#723: only the stale variable must be rewritten (rc=${MG723_RC}, vars: $(cat "$MG723/vars"), log: $(cat "$MG723/log"))"; fi

# The variable listing FAILS: dies, and writes no variable blind.
mg723_reset
MG723_VARS_FAIL=1
mg723_run
if [ "$MG723_RC" -ne 0 ] && printf '%s' "$MG723_OUT" | matches 'could not list the repository variables' \
   && ! grep -q '^VAR-SET' "$MG723/log"; then
  ok "#723: a FAILED repository-variable listing dies and sets nothing"
else bad "#723: a failed variable listing must die before any write (rc=${MG723_RC}, log: $(cat "$MG723/log"), out: ${MG723_OUT})"; fi

# No dev API registration yet: no scope to set, so it dies before creating anything.
mg723_reset
MG723_API=""
mg723_run
if [ "$MG723_RC" -ne 0 ] && printf '%s' "$MG723_OUT" | matches "the dev API registration '${DEV_API_APP_NAME}' does not exist" \
   && ! grep -qE '^(APP-CREATE|SP-CREATE|FC-CREATE|VAR-SET)' "$MG723/log"; then
  ok "#723: with no dev API registration the step dies before creating anything (the scope would be unknown)"
else bad "#723: a missing dev API registration must die before any create (rc=${MG723_RC}, log: $(cat "$MG723/log"), out: ${MG723_OUT})"; fi

unset -f az gh mg723_reset mg723_run
rm -rf "$MG723"

# ===========================================================================
# The dev web SPA registration and TOTP-enrolled acceptance test user
# ===========================================================================
# Every az and gh call is stubbed (top level, bash 3.2). State lives in files
# under $H82, so calls inside `$( )` change it and a second run sees the first.
#
#   $H82/argv.log       every az/gh argv, one per line (the "process list")
#   $H82/rest.log       every az rest: METHOD URI BODY (@file bodies expanded,
#                       so this file DOES hold the password)
#   $H82/secret-values  NAME<TAB>value for each gh secret set (read from stdin)
#   $H82/out            the step's stdout+stderr
H82="$(mktemp -d)"
H82_API="aaaaaaaa-0000-4000-8000-000000000001"
H82_API_SP="aaaaaaaa-0000-4000-8000-000000000006"
H82_NEW_WEB="bbbbbbbb-0000-4000-8000-000000000002"
H82_NEW_WEB_SP="bbbbbbbb-0000-4000-8000-000000000003"
H82_GRAPH_SP="cccccccc-0000-4000-8000-000000000004"
H82_NEW_USER="dddddddd-0000-4000-8000-000000000005"
H82_UPN="meatgeek-dev-acceptance@contoso.onmicrosoft.com"
H82_SMOKE_2="eeeeeeee-0000-4000-8000-000000000007"
H82_SCOPE="$(dev_api_scope_id "$H82_API")"
# HAR-159: the dev iOS app shares these stubs (same API, same Graph, same gh).
H159_IOS="99999999-1590-4000-8000-000000000010"
H159_IOS_SP="99999999-1590-4000-8000-000000000011"
H159_OTHER_IOS="99999999-1590-4000-8000-000000000012"
# #580: the Device telemetry app shares the az/gh stubs too.
H580_TEL="99999999-0580-4000-8000-000000000020"
H580_TEL_SP="99999999-0580-4000-8000-000000000021"
H580_OTHER_TEL="99999999-0580-4000-8000-000000000022"

h82_reset() {
  rm -rf "$H82"; mkdir -p "$H82"
  printf '%s' "$H82_API" > "$H82/api_app"
  printf '[]' > "$H82/preauth.json"
  for f in web_app web_sp user roles dirroles grant secrets secret-values vars argv.log rest.log creds consent_failures ios_app ios_sp ios_creds ios_grant tel_app tel_sp tel_secrets tel_certs; do
    : > "$H82/$f"
  done
  H82_TTY=""; H82_STDIN="/dev/null"; H82_GH_UNAUTH=""
  unset RESET_ACCEPTANCE_USER_PASSWORD RESET_ACCEPTANCE_USER_TOTP
}

h82_rest() {
  local method="" uri="" body="" prev="" a
  for a in "$@"; do
    case "$prev" in --method) method="$a" ;; --uri) uri="$a" ;; --body) body="$a" ;; esac
    prev="$a"
  done
  case "$body" in @*) body="$(cat "${body#@}")" ;; esac
  printf '%s %s %s\n' "$method" "$uri" "$body" >> "$H82/rest.log"
  case "$method $uri" in
    "PATCH https://graph.microsoft.com/v1.0/applications(appId='${H82_API}')")
      if printf '%s' "$body" | jq -e '.api.preAuthorizedApplications' >/dev/null 2>&1; then
        printf '%s' "$body" | jq -c '.api.preAuthorizedApplications' > "$H82/preauth.json"
      fi ;;
    "GET https://graph.microsoft.com/v1.0/domains") echo "contoso.onmicrosoft.com" ;;
    "GET https://graph.microsoft.com/v1.0/oauth2PermissionGrants"*)
      # One grant per client SP: the iOS app's consent is not the SPA's.
      case "$uri" in
        *"'${H159_IOS_SP}'"*) cat "$H82/ios_grant" ;;
        *) cat "$H82/grant" ;;
      esac ;;
    "POST https://graph.microsoft.com/v1.0/oauth2PermissionGrants")
      if [ -s "$H82/consent_failures" ] && [ "$(cat "$H82/consent_failures")" -gt 0 ]; then
        echo $(( $(cat "$H82/consent_failures") - 1 )) > "$H82/consent_failures"
        return 1
      fi
      case "$body" in
        *"\"${H159_IOS_SP}\""*) printf 'grant-2\topenid profile offline_access' > "$H82/ios_grant" ;;
        *) printf 'grant-1\topenid profile offline_access' > "$H82/grant" ;;
      esac ;;
    "POST https://graph.microsoft.com/v1.0/users")
      printf '%s' "$H82_NEW_USER" > "$H82/user"; echo "$H82_NEW_USER" ;;
    "GET https://graph.microsoft.com/v1.0/users/"*) cat "$H82/dirroles" ;;
    *) : ;;
  esac
}

az() {
  printf 'AZ %s\n' "$*" >> "$H82/argv.log"
  case "$*" in
    rest*) shift; h82_rest "$@" ;;
    "account show --query tenantId -o tsv") echo "22222222-2222-2222-2222-222222222222" ;;
    "ad app list --display-name ${DEV_API_APP_NAME} "*) cat "$H82/api_app" ;;
    "ad app list --display-name ${DEV_WEB_APP_NAME} "*) cat "$H82/web_app" ;;
    "ad app create --display-name ${DEV_WEB_APP_NAME} "*)
      printf '%s' "$H82_NEW_WEB" > "$H82/web_app"; echo "$H82_NEW_WEB" ;;
    "ad app show --id ${H82_API} --query api.preAuthorizedApplications -o json") cat "$H82/preauth.json" ;;
    "ad app list --display-name ${DEV_IOS_APP_NAME} "*) cat "$H82/ios_app" ;;
    "ad app create --display-name ${DEV_IOS_APP_NAME} "*)
      printf '%s' "$H159_IOS" > "$H82/ios_app"; echo "$H159_IOS" ;;
    "ad app credential list --id ${H159_IOS} "*|"ad app credential list --id ${H159_OTHER_IOS} "*) cat "$H82/ios_creds" ;;
    "ad app list --display-name ${DEV_DEVICE_TELEMETRY_APP_NAME} "*) cat "$H82/tel_app" ;;
    "ad app create --display-name ${DEV_DEVICE_TELEMETRY_APP_NAME} "*)
      printf '%s' "$H580_TEL" > "$H82/tel_app"; echo "$H580_TEL" ;;
    "ad app credential list --id ${H580_TEL} --cert "*|"ad app credential list --id ${H580_OTHER_TEL} --cert "*) cat "$H82/tel_certs" ;;
    "ad app credential list --id ${H580_TEL} "*|"ad app credential list --id ${H580_OTHER_TEL} "*) cat "$H82/tel_secrets" ;;
    "ad sp list --filter appId eq '${H580_TEL}' "*|"ad sp list --filter appId eq '${H580_OTHER_TEL}' "*) cat "$H82/tel_sp" ;;
    "ad sp create --id ${H580_TEL} "*|"ad sp create --id ${H580_OTHER_TEL} "*)
      printf '%s' "$H580_TEL_SP" > "$H82/tel_sp"; echo "$H580_TEL_SP" ;;
    "ad app credential list"*) cat "$H82/creds" ;;
    "ad sp list --filter appId eq '${MS_GRAPH_APP_ID}' "*) echo "$H82_GRAPH_SP" ;;
    "ad sp list --filter appId eq '${H82_API}' "*) echo "$H82_API_SP" ;;
    "ad sp list --filter appId eq '${H82_NEW_WEB}' "*) cat "$H82/web_sp" ;;
    "ad sp create --id ${H82_NEW_WEB} "*)
      printf '%s' "$H82_NEW_WEB_SP" > "$H82/web_sp"; echo "$H82_NEW_WEB_SP" ;;
    "ad sp list --filter appId eq '${H159_IOS}' "*|"ad sp list --filter appId eq '${H159_OTHER_IOS}' "*) cat "$H82/ios_sp" ;;
    "ad sp create --id ${H159_IOS} "*|"ad sp create --id ${H159_OTHER_IOS} "*)
      printf '%s' "$H159_IOS_SP" > "$H82/ios_sp"; echo "$H159_IOS_SP" ;;
    "ad user list"*) cat "$H82/user" ;;
    "role assignment list"*) cat "$H82/roles" ;;
    *) : ;;
  esac
}

gh() {
  local a prev="" val="" v
  printf 'GH %s\n' "$*" >> "$H82/argv.log"
  case "$1 $2" in
    "auth status") [ -z "$H82_GH_UNAUTH" ] ;;
    "secret list")
      while IFS= read -r v; do
        [ -n "$v" ] && printf '%s\t2026-11-20T00:00:00Z\n' "$v"
      done < "$H82/secrets" ;;
    "secret set")
      v="$(cat)"
      printf '%s\n' "$3" >> "$H82/secrets"
      printf '%s\t%s\n' "$3" "$v" >> "$H82/secret-values"
      printf '%s\n' "$v" > "$H82/secret.$3" ;;
    "variable list") cat "$H82/vars" ;;
    "variable set")
      for a in "$@"; do [ "$prev" = "--body" ] && val="$a"; prev="$a"; done
      { grep -v "^$3	" "$H82/vars" || true; printf '%s\t%s\t2026-11-20T00:00:00Z\n' "$3" "$val"; } > "$H82/vars.tmp"
      mv "$H82/vars.tmp" "$H82/vars" ;;
    # #1093: the live-proof environment exists once $H82/live_env does.
    "api repos/${GITHUB_REPO}/environments/${LIVE_PROOF_ENVIRONMENT}")
      [ -e "$H82/live_env" ] && { echo "$LIVE_PROOF_ENVIRONMENT"; return 0; }
      echo 'gh: Not Found (HTTP 404)' >&2; return 1 ;;
    "api --method")
      cat > "$H82/live_env" ;;
  esac
}

# #1093: a stand-in simdevice. `identity init --device-id <id> --state-dir <d>`
# writes a key holding a marker and prints a certificate naming the device, as
# the real one does. Its argv goes to $H82/argv.log.
H1093_BIN_DIR="$(mktemp -d)"
H1093_KEY_MARKER="H1093-PRIVATE-KEY-MARKER"
cat > "$H1093_BIN_DIR/simdevice" <<'SIM'
#!/usr/bin/env bash
set -eu
printf 'SIM %s\n' "$*" >> "$H82/argv.log"
[ -z "${H1093_SIM_FAIL:-}" ] || exit 1
dev="" dir=""
while [ $# -gt 0 ]; do
  case "$1" in --device-id) dev="$2"; shift ;; --state-dir) dir="$2"; shift ;; esac
  shift
done
mkdir -p "$dir/identity"
printf -- '-----BEGIN PRIVATE KEY-----\n%s\n-----END PRIVATE KEY-----\n' "$H1093_KEY_MARKER" > "$dir/identity/device.key"
printf -- '-----BEGIN CERTIFICATE-----\nCN=%s\n-----END CERTIFICATE-----\n' "$dev"
SIM
chmod +x "$H1093_BIN_DIR/simdevice"
export H82 H1093_KEY_MARKER
LIVE_PROOF_SIMDEVICE="$H1093_BIN_DIR/simdevice"

# A person at a terminal, or not. The real check is `[ -t 0 ]`.
acceptance_totp_interactive() { [ -n "$H82_TTY" ]; }

h82_run() {
  H82_RC=0
  ( OIDC_SUBJECT_PREFIX="repo:${GITHUB_REPO}"; bootstrap_dev_web_registration ) \
    < "$H82_STDIN" > "$H82/out" 2>&1 || H82_RC=$?
}
h82_secret() { awk -F'\t' -v n="$1" '$1 == n { v = $2 } END { printf "%s", v }' "$H82/secret-values"; }
h82_count() { grep -oF -- "$1" "$2" 2>/dev/null | wc -l | tr -d ' '; }
h82_web_patch() { grep -F "PATCH https://graph.microsoft.com/v1.0/applications(appId='${H82_NEW_WEB}')" "$H82/rest.log" | tail -1 | cut -d' ' -f3-; }

# --- static: wiring and the hidden read --------------------------------------
h82_api_line="$(grep -n '^[[:space:]]*bootstrap_dev_api_registration\b' "$BOOT" | tail -1 | cut -d: -f1)"
h82_web_line="$(grep -n '^[[:space:]]*bootstrap_dev_web_registration\b' "$BOOT" | tail -1 | cut -d: -f1)"
if [ -n "$h82_api_line" ] && [ -n "$h82_web_line" ] && [ "$h82_web_line" -eq $((h82_api_line+1)) ]; then
  ok "HAR-82: main() calls bootstrap_dev_web_registration right after bootstrap_dev_api_registration"
else bad "HAR-82: main() must call bootstrap_dev_web_registration right after bootstrap_dev_api_registration (api@${h82_api_line:-none}, web@${h82_web_line:-none})"; fi
h82_enrol_fn="$(awk '/^enrol_acceptance_user_totp\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT")"
if printf '%s\n' "$h82_enrol_fn" | matches 'read -rs'; then
  ok "HAR-82: the TOTP key is read with 'read -rs' (no echo)"
else bad "HAR-82: enrol_acceptance_user_totp must read the key with 'read -rs'"; fi
[ "$DEV_WEB_APP_NAME" = "meatgeek-v2-dev-web" ] \
  && ok "HAR-82: DEV_WEB_APP_NAME defaults to meatgeek-v2-dev-web" \
  || bad "HAR-82: DEV_WEB_APP_NAME must default to meatgeek-v2-dev-web (got '${DEV_WEB_APP_NAME}')"

# --- FIRST RUN, no terminal --------------------------------------------------
h82_reset
h82_run
h82_pw="$(h82_secret ACCEPTANCE_USER_PASSWORD)"
h82_body="$(h82_web_patch)"
[ "$H82_RC" -eq 0 ] \
  && ok "HAR-82: a first run with no TTY exits 0" \
  || bad "HAR-82: a first run with no TTY must exit 0 (rc=${H82_RC}, out: $(cat "$H82/out"))"
grep -q "^AZ ad app create --display-name ${DEV_WEB_APP_NAME} --sign-in-audience AzureADMyOrg " "$H82/argv.log" \
  && ok "HAR-82: first run creates ${DEV_WEB_APP_NAME}, single tenant (AzureADMyOrg)" \
  || bad "HAR-82: first run must create the SPA with --sign-in-audience AzureADMyOrg (log: $(cat "$H82/argv.log"))"
if [ "$(printf '%s' "$h82_body" | jq -c '.spa.redirectUris' 2>/dev/null)" = '["https://meatgeekv2-web.vercel.app","https://meatgeekv2-web.vercel.app/silent-renew.html","https://meatgeekv2-web-staging.vercel.app","https://meatgeekv2-web-staging.vercel.app/silent-renew.html","http://localhost:3000","http://localhost:3000/silent-renew.html"]' ]; then
  ok "HAR-82: spa.redirectUris is exactly the Vercel URL, the staging host (#917) and http://localhost:3000, each also with /silent-renew.html"
else bad "HAR-82: spa.redirectUris must be exactly the six URIs (body: ${h82_body})"; fi
if [ "$(printf '%s' "$h82_body" | jq -c '[.web.redirectUris, .publicClient.redirectUris, .web.implicitGrantSettings.enableAccessTokenIssuance, .web.implicitGrantSettings.enableIdTokenIssuance]' 2>/dev/null)" = '[[],[],false,false]' ]; then
  ok "HAR-82: no web/publicClient redirect URIs and implicit grant off (enableAccessTokenIssuance=false)"
else bad "HAR-82: web/publicClient redirects must be empty and implicit grant off (body: ${h82_body})"; fi
if ! grep -qiE 'passwordCredentials|keyCredentials|addPassword|addKey' "$H82/rest.log" \
   && ! grep -qE '^AZ ad app (credential reset|update .*--password)' "$H82/argv.log"; then
  ok "HAR-82: no passwordCredentials / keyCredentials / secret is ever written to the SPA"
else bad "HAR-82: the SPA must get no client secret or certificate (rest: $(cat "$H82/rest.log"))"; fi
if [ "$(printf '%s' "$h82_body" | jq -c --arg a "$H82_API" --arg g "$MS_GRAPH_APP_ID" '[(.requiredResourceAccess[] | select(.resourceAppId == $a) | [.resourceAccess[].id]), (.requiredResourceAccess[] | select(.resourceAppId == $g) | [.resourceAccess[].id] | sort)]' 2>/dev/null)" \
   = "$(jq -cn --arg s "$H82_SCOPE" --arg o "$GRAPH_SCOPE_ID_OPENID" --arg p "$GRAPH_SCOPE_ID_PROFILE" --arg f "$GRAPH_SCOPE_ID_OFFLINE_ACCESS" '[[$s], ([$o, $p, $f] | sort)]')" ]; then
  ok "HAR-82: requiredResourceAccess = the API's access_as_user + Graph openid/profile/offline_access"
else bad "HAR-82: requiredResourceAccess is wrong (body: ${h82_body})"; fi
if jq -e --arg w "$H82_NEW_WEB" --arg s "$H82_SCOPE" 'any(.[]; .appId == $w and (.delegatedPermissionIds | index($s)))' "$H82/preauth.json" >/dev/null 2>&1; then
  ok "HAR-82: the SPA is pre-authorized on the API for access_as_user"
else bad "HAR-82: the SPA must be pre-authorized on the API (preauth: $(cat "$H82/preauth.json"))"; fi
if grep -F "POST https://graph.microsoft.com/v1.0/oauth2PermissionGrants " "$H82/rest.log" | cut -d' ' -f3- \
   | jq -e --arg c "$H82_NEW_WEB_SP" --arg r "$H82_GRAPH_SP" '.clientId == $c and .resourceId == $r and .consentType == "AllPrincipals" and .scope == "openid profile offline_access"' >/dev/null 2>&1; then
  ok "HAR-82: tenant-wide (AllPrincipals) admin consent for Graph openid profile offline_access"
else bad "HAR-82: an AllPrincipals Graph grant must be created (rest: $(cat "$H82/rest.log"))"; fi
h82_user_body="$(grep -F "POST https://graph.microsoft.com/v1.0/users " "$H82/rest.log" | cut -d' ' -f3-)"
if printf '%s' "$h82_user_body" | jq -e --arg u "$H82_UPN" --arg p "$h82_pw" '.userPrincipalName == $u and .displayName == "MeatGeek dev acceptance" and .userType == "Member" and .accountEnabled == true and .passwordProfile.forceChangePasswordNextSignIn == false and .passwordProfile.password == $p' >/dev/null 2>&1; then
  ok "HAR-82: the user ${H82_UPN} is created as a Member, no forced change, with the password stored in the secret"
else bad "HAR-82: user create body is wrong or its password differs from ACCEPTANCE_USER_PASSWORD (body: ${h82_user_body})"; fi
if [ "${#h82_pw}" -ge 24 ]; then
  ok "HAR-82: the generated password is at least 24 characters (${#h82_pw})"
else bad "HAR-82: the generated password must be at least 24 characters (got ${#h82_pw})"; fi
grep -q '^GH secret set ACCEPTANCE_USER_PASSWORD --env development --repo ' "$H82/argv.log" \
  && ok "HAR-82: ACCEPTANCE_USER_PASSWORD is written to the development environment" \
  || bad "HAR-82: ACCEPTANCE_USER_PASSWORD must be set with --env development (log: $(cat "$H82/argv.log"))"
if [ -n "$h82_pw" ] && [ "$(h82_count "$h82_pw" "$H82/argv.log")" -eq 0 ] && [ "$(h82_count "$h82_pw" "$H82/out")" -eq 0 ]; then
  ok "HAR-82: the password is in no az/gh argv and not in stdout/stderr (no TTY, so no enrolment print)"
else bad "HAR-82: the password leaked (argv: $(h82_count "$h82_pw" "$H82/argv.log"), output: $(h82_count "$h82_pw" "$H82/out"))"; fi
if grep -q 'ACCEPTANCE_USER_TOTP_SECRET' "$H82/out" && grep -q 'no TTY' "$H82/out" \
   && [ -z "$(h82_secret ACCEPTANCE_USER_TOTP_SECRET)" ]; then
  ok "HAR-82: with no TTY the TOTP step warns, names ACCEPTANCE_USER_TOTP_SECRET, writes nothing"
else bad "HAR-82: with no TTY the TOTP step must warn naming the variable (out: $(cat "$H82/out"))"; fi
if grep -qF "DEV_WEB_CLIENT_ID	${H82_NEW_WEB}	" "$H82/vars" && grep -qF "ACCEPTANCE_USER_UPN	${H82_UPN}	" "$H82/vars" \
   && grep -q '^GH variable set DEV_WEB_CLIENT_ID --env development ' "$H82/argv.log"; then
  ok "HAR-82: DEV_WEB_CLIENT_ID and ACCEPTANCE_USER_UPN are set as development variables"
else bad "HAR-82: the two development variables must be set (vars: $(cat "$H82/vars"))"; fi
if grep -qF "\"clientId\": \"${H82_NEW_WEB}\"" "$H82/out" && grep -qF "ACCEPTANCE_USER_UPN = ${H82_UPN}" "$H82/out"; then
  ok "HAR-82: the summary prints the config.json clientId line and the UPN"
else bad "HAR-82: the summary must print '\"clientId\": \"<id>\"' and the UPN (out: $(cat "$H82/out"))"; fi

# --- SECOND RUN: idempotent ---------------------------------------------------
# State carries over from the first run, plus the TOTP key an operator enrolled.
printf 'ACCEPTANCE_USER_TOTP_SECRET\n' >> "$H82/secrets"
: > "$H82/argv.log"; : > "$H82/rest.log"; : > "$H82/secret-values"
h82_run
if [ "$H82_RC" -eq 0 ] \
   && ! grep -qE '^AZ (ad app create|ad sp create)' "$H82/argv.log" \
   && ! grep -qE '^POST ' "$H82/rest.log" \
   && ! grep -q '^GH secret set' "$H82/argv.log" \
   && ! grep -q '^GH variable set' "$H82/argv.log" \
   && ! grep -qF "PATCH https://graph.microsoft.com/v1.0/applications(appId='${H82_API}')" "$H82/rest.log"; then
  ok "HAR-82: a second run creates nothing, writes no secret or variable, and leaves the API's preauth alone"
else bad "HAR-82: the second run must be a no-op apart from converging PATCHes (rc=${H82_RC}, argv: $(cat "$H82/argv.log"), rest: $(cut -c1-120 "$H82/rest.log"))"; fi

# --- RESET_ACCEPTANCE_USER_PASSWORD=1 rewrites the password and nothing else --
: > "$H82/argv.log"; : > "$H82/rest.log"; : > "$H82/secret-values"
RESET_ACCEPTANCE_USER_PASSWORD=1 h82_run
h82_pw2="$(h82_secret ACCEPTANCE_USER_PASSWORD)"
h82_reset_body="$(grep -F "PATCH https://graph.microsoft.com/v1.0/users/${H82_NEW_USER} " "$H82/rest.log" | cut -d' ' -f3-)"
if [ "$H82_RC" -eq 0 ] \
   && [ "$(grep -c '^GH secret set' "$H82/argv.log")" -eq 1 ] \
   && grep -q '^GH secret set ACCEPTANCE_USER_PASSWORD ' "$H82/argv.log" \
   && [ -n "$h82_pw2" ] && [ "$h82_pw2" != "$h82_pw" ] \
   && printf '%s' "$h82_reset_body" | jq -e --arg p "$h82_pw2" '.passwordProfile.password == $p and .passwordProfile.forceChangePasswordNextSignIn == false' >/dev/null 2>&1 \
   && ! grep -qE '^AZ (ad app create|ad sp create)' "$H82/argv.log" \
   && ! grep -qE '^POST ' "$H82/rest.log" \
   && ! grep -q '^GH variable set' "$H82/argv.log"; then
  ok "HAR-82: RESET_ACCEPTANCE_USER_PASSWORD=1 sets a new password on the user and rewrites ACCEPTANCE_USER_PASSWORD only"
else bad "HAR-82: the reset must rewrite only ACCEPTANCE_USER_PASSWORD (rc=${H82_RC}, argv: $(cat "$H82/argv.log"))"; fi
if [ "$(h82_count "$h82_pw2" "$H82/argv.log")" -eq 0 ] && [ "$(h82_count "$h82_pw2" "$H82/out")" -eq 0 ]; then
  ok "HAR-82: the reset password is in no argv and not printed (TOTP already enrolled, so no enrolment print)"
else bad "HAR-82: the reset password leaked (argv: $(h82_count "$h82_pw2" "$H82/argv.log"), output: $(h82_count "$h82_pw2" "$H82/out"))"; fi

# --- FIRST RUN at a terminal: enrolment, password shown exactly once ----------
h82_reset
H82_TTY=1
printf 'jbsw y3dp ehpk 3pxp\n' > "$H82/stdin"; H82_STDIN="$H82/stdin"
h82_run
h82_pw="$(h82_secret ACCEPTANCE_USER_PASSWORD)"
if [ "$H82_RC" -eq 0 ] && [ "$(h82_secret ACCEPTANCE_USER_TOTP_SECRET)" = "JBSWY3DPEHPK3PXP" ]; then
  ok "HAR-82: the TOTP key is normalised (spaces stripped, upper-cased) and written to ACCEPTANCE_USER_TOTP_SECRET"
else bad "HAR-82: the TOTP key must be stored normalised (rc=${H82_RC}, got '$(h82_secret ACCEPTANCE_USER_TOTP_SECRET)', out: $(cat "$H82/out"))"; fi
if [ -n "$h82_pw" ] && [ "$(h82_count "$h82_pw" "$H82/out")" -eq 1 ] && [ "$(h82_count "$h82_pw" "$H82/argv.log")" -eq 0 ] \
   && grep -q 'shown ONCE' "$H82/out"; then
  ok "HAR-82: the password appears exactly once, in the enrolment print with its shown-once warning, and in no argv"
else bad "HAR-82: the password must be printed exactly once during enrolment (output: $(h82_count "$h82_pw" "$H82/out"), argv: $(h82_count "$h82_pw" "$H82/argv.log"))"; fi
if [ "$(h82_count 'JBSWY3DPEHPK3PXP' "$H82/out")" -eq 0 ] && [ "$(h82_count 'jbsw y3dp' "$H82/out")" -eq 0 ] \
   && [ "$(h82_count 'JBSWY3DPEHPK3PXP' "$H82/argv.log")" -eq 0 ]; then
  ok "HAR-82: the TOTP key is never echoed or put in argv"
else bad "HAR-82: the TOTP key leaked into output or argv"; fi
if grep -qF 'https://mysignins.microsoft.com/security-info' "$H82/out" \
   && grep -qF 'I want to use a different authenticator app' "$H82/out" \
   && grep -qF "Can't scan image?" "$H82/out" && grep -qF "$H82_UPN" "$H82/out"; then
  ok "HAR-82: the enrolment steps name the security-info URL, the UPN and both portal choices"
else bad "HAR-82: the enrolment steps are incomplete (out: $(cat "$H82/out"))"; fi

# --- a key that is not base32 is rejected -------------------------------------
h82_reset
H82_TTY=1
printf 'not-a-key!!\n0189 0189 0189 0189\nABCDEFG\n' > "$H82/stdin"; H82_STDIN="$H82/stdin"
h82_run
if [ "$H82_RC" -eq 0 ] && [ -z "$(h82_secret ACCEPTANCE_USER_TOTP_SECRET)" ] \
   && [ "$(grep -c 'not a base32 TOTP key' "$H82/out")" -eq 3 ] \
   && ! grep -q '^GH secret set ACCEPTANCE_USER_TOTP_SECRET' "$H82/argv.log" \
   && [ "$(h82_count 'not-a-key' "$H82/out")" -eq 0 ]; then
  ok "HAR-82: a key that is not base32 (or under 16 chars) is rejected three times and nothing is written"
else bad "HAR-82: invalid TOTP keys must be rejected (rc=${H82_RC}, totp='$(h82_secret ACCEPTANCE_USER_TOTP_SECRET)', out: $(cat "$H82/out"))"; fi

# --- existing user, no TOTP yet, password not generated this run --------------
h82_reset
H82_TTY=1
printf '%s' "$H82_NEW_WEB" > "$H82/web_app"; printf '%s' "$H82_NEW_WEB_SP" > "$H82/web_sp"
printf '%s' "$H82_NEW_USER" > "$H82/user"
printf 'JBSWY3DPEHPK3PXP\n' > "$H82/stdin"; H82_STDIN="$H82/stdin"
h82_run
if [ "$H82_RC" -eq 0 ] && grep -q 'RESET_ACCEPTANCE_USER_PASSWORD=1' "$H82/out" \
   && ! grep -q 'shown ONCE' "$H82/out" && ! grep -q '^GH secret set' "$H82/argv.log"; then
  ok "HAR-82: with no fresh password the TOTP step asks for RESET_ACCEPTANCE_USER_PASSWORD=1 and prints no password"
else bad "HAR-82: an existing user without a fresh password must get the reset hint, not a print (out: $(cat "$H82/out"))"; fi

# --- preAuthorizedApplications survives either step order ---------------------
h82_api_step() {
  H82_RC=0
  # shellcheck disable=SC2034  # read by bootstrap_dev_api_registration
  ( SMOKE_TEST_CLIENT_IDS="${AZURE_CLI_PUBLIC_CLIENT_ID} ${H82_SMOKE_2}"; bootstrap_dev_api_registration ) \
    < /dev/null > "$H82/out" 2>&1 || H82_RC=$?
}
h82_preauth_ok() {
  jq -e --arg w "$H82_NEW_WEB" --arg c "$AZURE_CLI_PUBLIC_CLIENT_ID" --arg s2 "$H82_SMOKE_2" --arg s "$H82_SCOPE" '
    ([.[] | select(.delegatedPermissionIds | index($s)) | .appId] | sort) == ([$w, $c, $s2] | sort)' \
    "$H82/preauth.json" >/dev/null 2>&1
}
h82_reset; printf 'ACCEPTANCE_USER_TOTP_SECRET\n' > "$H82/secrets"
h82_api_step; h82_rc1="$H82_RC"; h82_run
if [ "$h82_rc1" -eq 0 ] && [ "$H82_RC" -eq 0 ] && h82_preauth_ok; then
  ok "HAR-82: API step then web step leaves the SPA AND every SMOKE_TEST_CLIENT_IDS entry pre-authorized"
else bad "HAR-82: API→web lost a pre-authorization (rc=${h82_rc1}/${H82_RC}, preauth: $(cat "$H82/preauth.json"))"; fi
h82_reset; printf 'ACCEPTANCE_USER_TOTP_SECRET\n' > "$H82/secrets"
h82_run; h82_rc1="$H82_RC"; h82_api_step
if [ "$h82_rc1" -eq 0 ] && [ "$H82_RC" -eq 0 ] && h82_preauth_ok; then
  ok "HAR-82: web step then API step leaves the SPA AND every SMOKE_TEST_CLIENT_IDS entry pre-authorized"
else bad "HAR-82: web→API lost a pre-authorization (rc=${h82_rc1}/${H82_RC}, preauth: $(cat "$H82/preauth.json"))"; fi
h82_reset; printf 'ACCEPTANCE_USER_TOTP_SECRET\n' > "$H82/secrets"
printf '[{"appId":"ffffffff-0000-4000-8000-000000000008","delegatedPermissionIds":["%s"]}]' "$H82_SCOPE" > "$H82/preauth.json"
h82_api_step; h82_run
if jq -e --arg w "$H82_NEW_WEB" --arg c "$AZURE_CLI_PUBLIC_CLIENT_ID" --arg s2 "$H82_SMOKE_2" '
     ([.[].appId] | sort) == ([$w, $c, $s2, "ffffffff-0000-4000-8000-000000000008"] | sort)' "$H82/preauth.json" >/dev/null 2>&1; then
  ok "HAR-82: an existing pre-authorized client neither step manages is kept"
else bad "HAR-82: an unmanaged pre-authorized client must not be dropped (preauth: $(cat "$H82/preauth.json"))"; fi

# --- fail closed --------------------------------------------------------------
# A just-created SP the consent POST cannot see yet: retried, then granted.
h82_reset
printf '2' > "$H82/consent_failures"
WEB_CONSENT_RETRY_DELAY=0 h82_run
if [ "$H82_RC" -eq 0 ] && [ "$(grep -c '^POST https://graph.microsoft.com/v1.0/oauth2PermissionGrants ' "$H82/rest.log")" -eq 3 ] \
   && [ -s "$H82/grant" ]; then
  ok "HAR-82: the consent POST is retried while the new service principal replicates, then succeeds"
else bad "HAR-82: the consent POST must retry (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi
h82_reset
H82_GH_UNAUTH=1
h82_run
if [ "$H82_RC" -ne 0 ] && grep -q 'not authenticated' "$H82/out" && ! grep -q '^AZ ' "$H82/argv.log"; then
  ok "HAR-82: without an authenticated gh the step dies before any az call (no user without a stored password)"
else bad "HAR-82: an unauthenticated gh must stop the step before az runs (rc=${H82_RC}, argv: $(cat "$H82/argv.log"))"; fi
h82_reset
printf 'Reader\t/subscriptions/x\n' > "$H82/roles"
printf '%s' "$H82_NEW_WEB" > "$H82/web_app"; printf '%s' "$H82_NEW_WEB_SP" > "$H82/web_sp"
printf '%s' "$H82_NEW_USER" > "$H82/user"
h82_run
if [ "$H82_RC" -ne 0 ] && grep -q 'must hold NONE' "$H82/out" && ! grep -q '^GH variable set' "$H82/argv.log"; then
  ok "HAR-82: an acceptance user holding an Azure role stops the run"
else bad "HAR-82: a role on the acceptance user must die (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi
h82_reset
printf 'Global Reader\n' > "$H82/dirroles"
printf '%s' "$H82_NEW_WEB" > "$H82/web_app"; printf '%s' "$H82_NEW_WEB_SP" > "$H82/web_sp"
printf '%s' "$H82_NEW_USER" > "$H82/user"
h82_run
if [ "$H82_RC" -ne 0 ] && grep -q 'directory roles' "$H82/out"; then
  ok "HAR-82: an acceptance user holding a directory role stops the run"
else bad "HAR-82: a directory role on the acceptance user must die (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi
h82_reset
printf '%s' "$H82_NEW_WEB" > "$H82/web_app"
printf '99999999-0000-4000-8000-000000000009\n' > "$H82/creds"
h82_run
if [ "$H82_RC" -ne 0 ] && grep -q 'client secret or certificate' "$H82/out" && ! grep -q '^GH secret set' "$H82/argv.log"; then
  ok "HAR-82: a client secret or certificate found on the SPA stops the run"
else bad "HAR-82: a credential on the SPA must die (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi

# ===========================================================================
# #1093: LIVE_PROOF_ENV and the iOS device identity, written with the secrets
# ===========================================================================
H1093_DEVICE="meatgeek-dev-simulated-smoker-ios"
h1093_key_b64="$(printf -- '-----BEGIN PRIVATE KEY-----\n%s\n-----END PRIVATE KEY-----\n' "$H1093_KEY_MARKER" | base64 | tr -d '\n')"
# The value of KEY in the LIVE_PROOF_ENV the stub received ('' when unwritten).
h1093_env() { [ -f "$H82/secret.LIVE_PROOF_ENV" ] && sed -n "s/^$1=//p" "$H82/secret.LIVE_PROOF_ENV"; return 0; }
h1093_keys() { [ -f "$H82/secret.LIVE_PROOF_ENV" ] && cut -d= -f1 "$H82/secret.LIVE_PROOF_ENV" | tr '\n' ' '; return 0; }
h1093_cert() { awk -F'\t' -v n="$LIVE_PROOF_DEVICE_CERT_VARIABLE" '$1 == n { print $2 }' "$H82/vars" | base64 -d 2>/dev/null; }
# No secret in stdout/stderr or any argv: the TOTP key and the device key never,
# the password only in the enrolment print ($1 times).
h1093_no_leak() {
  local pw="$1" pw_out="$2" totp="$3"
  [ "$(h82_count "$pw" "$H82/out")" -eq "$pw_out" ] && [ "$(h82_count "$pw" "$H82/argv.log")" -eq 0 ] \
    && [ "$(h82_count "$totp" "$H82/out")" -eq 0 ] && [ "$(h82_count "$totp" "$H82/argv.log")" -eq 0 ] \
    && [ "$(h82_count "$H1093_KEY_MARKER" "$H82/out")" -eq 0 ] && [ "$(h82_count "$H1093_KEY_MARKER" "$H82/argv.log")" -eq 0 ] \
    && [ "$(h82_count "$h1093_key_b64" "$H82/out")" -eq 0 ] && [ "$(h82_count "$h1093_key_b64" "$H82/argv.log")" -eq 0 ]
}

# --- the create path at a terminal: all four keys, a new environment ----------
h82_reset
H82_TTY=1
printf 'JBSWY3DPEHPK3PXP\n' > "$H82/stdin"; H82_STDIN="$H82/stdin"
h82_run
h1093_pw="$(h82_secret ACCEPTANCE_USER_PASSWORD)"
if [ "$H82_RC" -eq 0 ] && grep -qx "GH secret set LIVE_PROOF_ENV --env ${LIVE_PROOF_ENVIRONMENT} --repo ${GITHUB_REPO}" "$H82/argv.log" \
   && [ "$(h1093_keys)" = "ACCEPTANCE_USER_UPN ACCEPTANCE_USER_PASSWORD ACCEPTANCE_USER_TOTP_SECRET IOS_DEVICE_KEY_B64 " ] \
   && [ "$(h1093_env ACCEPTANCE_USER_UPN)" = "$H82_UPN" ] \
   && [ -n "$h1093_pw" ] && [ "$(h1093_env ACCEPTANCE_USER_PASSWORD)" = "$h1093_pw" ] \
   && [ "$(h1093_env ACCEPTANCE_USER_TOTP_SECRET)" = "JBSWY3DPEHPK3PXP" ] \
   && [ "$(h1093_env IOS_DEVICE_KEY_B64)" = "$h1093_key_b64" ]; then
  ok "#1093: a create run at a terminal writes LIVE_PROOF_ENV to --env live-proof with the UPN, password, TOTP key and device key it wrote"
else bad "#1093: LIVE_PROOF_ENV must hold the four keys (rc=${H82_RC}, keys: $(h1093_keys), argv: $(grep '^GH secret set' "$H82/argv.log"), out: $(cat "$H82/out"))"; fi
if grep -qx "SIM identity init --device-id ${H1093_DEVICE} --state-dir .*" "$H82/argv.log" \
   && [ "$(h1093_cert)" = "$(printf -- '-----BEGIN CERTIFICATE-----\nCN=%s\n-----END CERTIFICATE-----' "$H1093_DEVICE")" ] \
   && grep -q "^GH variable set ${LIVE_PROOF_DEVICE_CERT_VARIABLE} --env ${WEB_ACCEPTANCE_ENVIRONMENT} " "$H82/argv.log"; then
  ok "#1093: the same run makes ${H1093_DEVICE} a new identity and sets its certificate as the development variable ${LIVE_PROOF_DEVICE_CERT_VARIABLE}"
else bad "#1093: the device identity and its certificate variable are wrong (argv: $(grep -E '^(SIM|GH variable)' "$H82/argv.log"), cert: $(h1093_cert))"; fi
if [ "$(jq -c . "$H82/live_env" 2>/dev/null)" = '{"deployment_branch_policy":null}' ] \
   && grep -qx "GH api --method PUT repos/${GITHUB_REPO}/environments/${LIVE_PROOF_ENVIRONMENT} --input -" "$H82/argv.log"; then
  ok "#1093: a missing live-proof environment is created with no branch policy (any branch)"
else bad "#1093: the live-proof environment must be created with deployment_branch_policy null (body: $(cat "$H82/live_env" 2>/dev/null), argv: $(grep '^GH api' "$H82/argv.log"))"; fi
if h1093_no_leak "$h1093_pw" 1 JBSWY3DPEHPK3PXP; then
  ok "#1093: no TOTP key or device key on stdout, stderr or any argv; the password only in its shown-once print"
else bad "#1093: a secret leaked (out: $(cat "$H82/out"), argv: $(cat "$H82/argv.log"))"; fi

# --- both resets on an existing user, environment present ---------------------
h82_reset
H82_TTY=1
printf '%s' "$H82_NEW_WEB" > "$H82/web_app"; printf '%s' "$H82_NEW_WEB_SP" > "$H82/web_sp"
printf '%s' "$H82_NEW_USER" > "$H82/user"
printf 'ACCEPTANCE_USER_TOTP_SECRET\n' > "$H82/secrets"
: > "$H82/live_env"
printf 'KRSXG5CTMVRXEZLU\n' > "$H82/stdin"; H82_STDIN="$H82/stdin"
RESET_ACCEPTANCE_USER_PASSWORD=1 RESET_ACCEPTANCE_USER_TOTP=1 h82_run
h1093_pw="$(h82_secret ACCEPTANCE_USER_PASSWORD)"
if [ "$H82_RC" -eq 0 ] && [ -n "$h1093_pw" ] && [ "$(h1093_env ACCEPTANCE_USER_PASSWORD)" = "$h1093_pw" ] \
   && [ "$(h1093_env ACCEPTANCE_USER_TOTP_SECRET)" = "KRSXG5CTMVRXEZLU" ] \
   && [ "$(h1093_env IOS_DEVICE_KEY_B64)" = "$h1093_key_b64" ] \
   && ! grep -q '^GH api --method' "$H82/argv.log" && h1093_no_leak "$h1093_pw" 1 KRSXG5CTMVRXEZLU; then
  ok "#1093: RESET of both rewrites LIVE_PROOF_ENV with the new password and TOTP key, leaves an existing environment alone, prints no secret"
else bad "#1093: a reset of both must rewrite LIVE_PROOF_ENV (rc=${H82_RC}, keys: $(h1093_keys), out: $(cat "$H82/out"))"; fi

# --- one value only: nothing written, a warning asks for both -----------------
h82_reset
printf '%s' "$H82_NEW_WEB" > "$H82/web_app"; printf '%s' "$H82_NEW_WEB_SP" > "$H82/web_sp"
printf '%s' "$H82_NEW_USER" > "$H82/user"
printf 'ACCEPTANCE_USER_TOTP_SECRET\n' > "$H82/secrets"
RESET_ACCEPTANCE_USER_PASSWORD=1 h82_run
if [ "$H82_RC" -eq 0 ] && [ -n "$(h82_secret ACCEPTANCE_USER_PASSWORD)" ] && [ ! -f "$H82/secret.LIVE_PROOF_ENV" ] \
   && ! grep -qE "^(SIM |GH variable set ${LIVE_PROOF_DEVICE_CERT_VARIABLE})" "$H82/argv.log" \
   && grep -q 'LIVE_PROOF_ENV .*was NOT written' "$H82/out" \
   && grep -q 'RESET_ACCEPTANCE_USER_PASSWORD=1 RESET_ACCEPTANCE_USER_TOTP=1' "$H82/out" \
   && h1093_no_leak "$(h82_secret ACCEPTANCE_USER_PASSWORD)" 0 nothing-to-find; then
  ok "#1093: a password reset alone writes no LIVE_PROOF_ENV and no device identity, and warns that a reset of both is needed"
else bad "#1093: a password reset alone must not write LIVE_PROOF_ENV (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi
h82_reset
h82_run
if [ "$H82_RC" -eq 0 ] && [ -n "$(h82_secret ACCEPTANCE_USER_PASSWORD)" ] && [ ! -f "$H82/secret.LIVE_PROOF_ENV" ] \
   && ! grep -q '^SIM ' "$H82/argv.log" && grep -q 'LIVE_PROOF_ENV .*was NOT written' "$H82/out"; then
  ok "#1093: a create run with no terminal (password, no TOTP key) writes no LIVE_PROOF_ENV and warns"
else bad "#1093: a create run with no TOTP key must not write LIVE_PROOF_ENV (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi
h82_reset
printf '%s' "$H82_NEW_WEB" > "$H82/web_app"; printf '%s' "$H82_NEW_WEB_SP" > "$H82/web_sp"
printf '%s' "$H82_NEW_USER" > "$H82/user"
printf 'ACCEPTANCE_USER_TOTP_SECRET\n' > "$H82/secrets"
h82_run
if [ "$H82_RC" -eq 0 ] && [ ! -f "$H82/secret.LIVE_PROOF_ENV" ] && ! grep -q '^SIM ' "$H82/argv.log" \
   && ! grep -q 'was NOT written' "$H82/out" && grep -q 'not changed' "$H82/out"; then
  ok "#1093: a run that writes neither value leaves LIVE_PROOF_ENV alone, with no warning"
else bad "#1093: a no-op run must not touch LIVE_PROOF_ENV (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi

# --- fail closed ----------------------------------------------------------------
# A PATH with every command this runner has except go.
H1093_NOGO="$(mktemp -d)"
h1093_ifs="$IFS"; IFS=:
for h1093_d in $PATH; do
  for h1093_f in "$h1093_d"/*; do
    h1093_n="${h1093_f##*/}"
    [ "$h1093_n" != go ] && [ -x "$h1093_f" ] && [ ! -e "$H1093_NOGO/$h1093_n" ] && ln -s "$h1093_f" "$H1093_NOGO/$h1093_n"
  done
done
IFS="$h1093_ifs"
# A password reset at a terminal with no way to build simdevice stops before
# anything is written.
h82_reset
H82_TTY=1
printf '%s' "$H82_NEW_USER" > "$H82/user"
# shellcheck disable=SC2034,SC2030  # read by bootstrap; the subshell is the point
( LIVE_PROOF_SIMDEVICE=""; PATH="$H1093_NOGO"; RESET_ACCEPTANCE_USER_PASSWORD=1 RESET_ACCEPTANCE_USER_TOTP=1 h82_run; echo "$H82_RC" > "$H82/rc" )
if [ "$(cat "$H82/rc")" -ne 0 ] && grep -q 'RESET_ACCEPTANCE_USER_PASSWORD=1 at a terminal .*Go is not installed' "$H82/out" \
   && ! grep -qE '^(AZ |GH secret set)' "$H82/argv.log"; then
  ok "#1093: a password reset at a terminal with no Go (and no LIVE_PROOF_SIMDEVICE) dies before any az call or secret write"
else bad "#1093: a reset without Go must die first (rc=$(cat "$H82/rc"), argv: $(cat "$H82/argv.log"), out: $(cat "$H82/out"))"; fi
# Creating the user at a terminal with no Go stops before the password exists.
h82_reset
H82_TTY=1
# shellcheck disable=SC2034,SC2030,SC2031
( LIVE_PROOF_SIMDEVICE=""; PATH="$H1093_NOGO"; h82_run; echo "$H82_RC" > "$H82/rc" )
if [ "$(cat "$H82/rc")" -ne 0 ] && grep -q 'creating the acceptance user at a terminal .*Go is not installed' "$H82/out" \
   && ! grep -q '^GH secret set' "$H82/argv.log" && [ ! -s "$H82/secret-values" ]; then
  ok "#1093: creating the acceptance user at a terminal with no Go dies before the password is generated or written"
else bad "#1093: a create at a terminal without Go must die before the password (rc=$(cat "$H82/rc"), out: $(cat "$H82/out"))"; fi
# With no terminal no TOTP key can be enrolled, so a password reset needs no Go.
h82_reset
printf '%s' "$H82_NEW_WEB" > "$H82/web_app"; printf '%s' "$H82_NEW_WEB_SP" > "$H82/web_sp"
printf '%s' "$H82_NEW_USER" > "$H82/user"
printf 'ACCEPTANCE_USER_TOTP_SECRET\n' > "$H82/secrets"
# shellcheck disable=SC2034,SC2031
( LIVE_PROOF_SIMDEVICE=""; PATH="$H1093_NOGO"; RESET_ACCEPTANCE_USER_PASSWORD=1 h82_run; echo "$H82_RC" > "$H82/rc" )
if [ "$(cat "$H82/rc")" -eq 0 ] && [ -n "$(h82_secret ACCEPTANCE_USER_PASSWORD)" ] && [ ! -f "$H82/secret.LIVE_PROOF_ENV" ] \
   && ! grep -q 'Go is not installed' "$H82/out" && grep -q 'LIVE_PROOF_ENV .*was NOT written' "$H82/out"; then
  ok "#1093: a password reset with no terminal and no Go still resets the password, and warns LIVE_PROOF_ENV was not written"
else bad "#1093: a TTY-less password reset must not need Go (rc=$(cat "$H82/rc"), out: $(cat "$H82/out"))"; fi
# simdevice fails: LIVE_PROOF_ENV is not written and the run fails, naming the reset.
h82_reset
H82_TTY=1
printf 'JBSWY3DPEHPK3PXP\n' > "$H82/stdin"; H82_STDIN="$H82/stdin"
export H1093_SIM_FAIL=1
h82_run
unset H1093_SIM_FAIL
if [ "$H82_RC" -ne 0 ] && [ ! -f "$H82/secret.LIVE_PROOF_ENV" ] \
   && grep -q 'simdevice identity init .* failed' "$H82/out" \
   && grep -q 'RESET_ACCEPTANCE_USER_PASSWORD=1 RESET_ACCEPTANCE_USER_TOTP=1' "$H82/out"; then
  ok "#1093: a failed simdevice identity init writes no LIVE_PROOF_ENV and fails, naming the reset of both"
else bad "#1093: a failed identity init must not write LIVE_PROOF_ENV (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi
# An environment read that fails for another reason than 404 stops the write.
h82_reset
H82_TTY=1
printf 'JBSWY3DPEHPK3PXP\n' > "$H82/stdin"; H82_STDIN="$H82/stdin"
gh_h1093_real="$(declare -f gh)"
eval "${gh_h1093_real/gh ()/gh_h1093_orig ()}"
gh() {
  case "$*" in
    "api repos/${GITHUB_REPO}/environments/${LIVE_PROOF_ENVIRONMENT} "*) echo 'gh: Server Error (HTTP 502)' >&2; return 1 ;;
  esac
  gh_h1093_orig "$@"
}
h82_run
eval "$gh_h1093_real"; unset -f gh_h1093_orig
if [ "$H82_RC" -ne 0 ] && [ ! -f "$H82/secret.LIVE_PROOF_ENV" ] && grep -q "could not read the GitHub '${LIVE_PROOF_ENVIRONMENT}' environment" "$H82/out"; then
  ok "#1093: an environment read that fails other than 404 stops the run before LIVE_PROOF_ENV is written"
else bad "#1093: a failed environment read must die (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi
# The secret write fails: the run dies naming the reset of both, and that reset
# then writes everything.
h82_reset
H82_TTY=1
printf 'JBSWY3DPEHPK3PXP\n' > "$H82/stdin"; H82_STDIN="$H82/stdin"
eval "${gh_h1093_real/gh ()/gh_h1093_orig ()}"
gh() {
  case "$*" in
    "secret set ${LIVE_PROOF_ENV_SECRET} "*) cat > /dev/null; printf 'GH %s\n' "$*" >> "$H82/argv.log"; return 1 ;;
  esac
  gh_h1093_orig "$@"
}
h82_run
eval "$gh_h1093_real"; unset -f gh_h1093_orig
if [ "$H82_RC" -ne 0 ] && [ ! -f "$H82/secret.LIVE_PROOF_ENV" ] \
   && grep -q "failed to write the GitHub secret ${LIVE_PROOF_ENV_SECRET}.*RESET_ACCEPTANCE_USER_PASSWORD=1 RESET_ACCEPTANCE_USER_TOTP=1" "$H82/out" \
   && ! grep -q "^GH variable set ${LIVE_PROOF_DEVICE_CERT_VARIABLE}" "$H82/argv.log"; then
  ok "#1093: a failed LIVE_PROOF_ENV write dies naming the reset of both, before the certificate is published"
else bad "#1093: a failed LIVE_PROOF_ENV write must die before the certificate (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi
: > "$H82/argv.log"
printf 'KRSXG5CTMVRXEZLU\n' > "$H82/stdin"
RESET_ACCEPTANCE_USER_PASSWORD=1 RESET_ACCEPTANCE_USER_TOTP=1 h82_run
if [ "$H82_RC" -eq 0 ] && [ "$(h1093_env ACCEPTANCE_USER_TOTP_SECRET)" = "KRSXG5CTMVRXEZLU" ] \
   && [ "$(h1093_env ACCEPTANCE_USER_PASSWORD)" = "$(h82_secret ACCEPTANCE_USER_PASSWORD)" ] && [ -n "$(h1093_cert)" ]; then
  ok "#1093: after a failed write, the reset of both writes LIVE_PROOF_ENV and the certificate"
else bad "#1093: the reset of both must recover a failed write (rc=${H82_RC}, keys: $(h1093_keys), out: $(cat "$H82/out"))"; fi
# The certificate write fails: the run dies and says the key has no published certificate.
h82_reset
H82_TTY=1
printf 'JBSWY3DPEHPK3PXP\n' > "$H82/stdin"; H82_STDIN="$H82/stdin"
eval "${gh_h1093_real/gh ()/gh_h1093_orig ()}"
gh() {
  case "$*" in
    "variable set ${LIVE_PROOF_DEVICE_CERT_VARIABLE} "*) return 1 ;;
  esac
  gh_h1093_orig "$@"
}
h82_run
eval "$gh_h1093_real"; unset -f gh_h1093_orig
if [ "$H82_RC" -ne 0 ] && [ -f "$H82/secret.LIVE_PROOF_ENV" ] \
   && grep -q "failed to set the GitHub variable ${LIVE_PROOF_DEVICE_CERT_VARIABLE}.*certificate is not published.*RESET_ACCEPTANCE_USER_PASSWORD=1 RESET_ACCEPTANCE_USER_TOTP=1" "$H82/out"; then
  ok "#1093: a failed certificate write dies, saying the new key has no published certificate and naming the reset of both"
else bad "#1093: a failed certificate write must die (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi
rm -rf "$H1093_NOGO" "$H1093_BIN_DIR"


# ===========================================================================
# The dev iOS public-client registration
# ===========================================================================
# Reuses the web stubs above, with the iOS app's own registration, SP,
# credentials and grant in $H82/ios_*.
h159_run() {
  H82_RC=0
  ( OIDC_SUBJECT_PREFIX="repo:${GITHUB_REPO}"; bootstrap_dev_ios_registration ) \
    < /dev/null > "$H82/out" 2>&1 || H82_RC=$?
}
h159_ios_patch() { grep -F "PATCH https://graph.microsoft.com/v1.0/applications(appId='$1')" "$H82/rest.log" | tail -1 | cut -d' ' -f3-; }
h159_redirect='msauth.com.meatgeek.ios://auth'

# --- static: name, wiring, and a redirect URI nobody can override ------------
if [ "$DEV_IOS_APP_NAME" = "meatgeek-v2-dev-ios" ]; then
  ok "HAR-159: DEV_IOS_APP_NAME defaults to meatgeek-v2-dev-ios"
else bad "HAR-159: DEV_IOS_APP_NAME must default to meatgeek-v2-dev-ios (got '${DEV_IOS_APP_NAME}')"; fi
h159_web_line="$(grep -n '^[[:space:]]*bootstrap_dev_web_registration\b' "$BOOT" | tail -1 | cut -d: -f1)"
h159_ios_line="$(grep -n '^[[:space:]]*bootstrap_dev_ios_registration\b' "$BOOT" | tail -1 | cut -d: -f1)"
if [ -n "$h159_web_line" ] && [ -n "$h159_ios_line" ] && [ "$h159_ios_line" -eq $((h159_web_line+1)) ]; then
  ok "HAR-159: main() calls bootstrap_dev_ios_registration right after the web step (and so after the API step)"
else bad "HAR-159: main() must call bootstrap_dev_ios_registration right after bootstrap_dev_web_registration (web@${h159_web_line:-none}, ios@${h159_ios_line:-none})"; fi
if [ "$(grep -cF "$h159_redirect" "$BOOT")" -eq 1 ] \
   && grep -qxF "DEV_IOS_REDIRECT_URIS=\"${h159_redirect}\"" "$BOOT"; then
  ok "HAR-159: the msauth redirect URI appears once in bootstrap.sh, as the DEV_IOS_REDIRECT_URIS constant"
else bad "HAR-159: '${h159_redirect}' must appear exactly once, as DEV_IOS_REDIRECT_URIS=\"...\" (found $(grep -cF "$h159_redirect" "$BOOT"))"; fi
h159_override="$(DEV_IOS_REDIRECT_URIS='evil://steal' bash -c 'source "$1"; printf "%s" "$DEV_IOS_REDIRECT_URIS"' h159 "$BOOT" 2>/dev/null)"
if [ "$h159_override" = "$h159_redirect" ]; then
  ok "HAR-159: DEV_IOS_REDIRECT_URIS in the environment does not change the redirect URI"
else bad "HAR-159: DEV_IOS_REDIRECT_URIS must not be overridable (got '${h159_override}')"; fi

# --- FIRST RUN: created with exactly the public-client shape -----------------
h82_reset
h159_run
h159_body="$(h159_ios_patch "$H159_IOS")"
if [ "$H82_RC" -eq 0 ]; then
  ok "HAR-159: a first run exits 0"
else bad "HAR-159: a first run must exit 0 (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi
if grep -q "^AZ ad app create --display-name meatgeek-v2-dev-ios --sign-in-audience AzureADMyOrg " "$H82/argv.log"; then
  ok "HAR-159: first run creates meatgeek-v2-dev-ios, single tenant (AzureADMyOrg)"
else bad "HAR-159: first run must create meatgeek-v2-dev-ios with --sign-in-audience AzureADMyOrg (log: $(cat "$H82/argv.log"))"; fi
if [ "$(printf '%s' "$h159_body" | jq -c '.publicClient.redirectUris' 2>/dev/null)" = "[\"${h159_redirect}\"]" ]; then
  ok "HAR-159: publicClient.redirectUris is exactly [\"${h159_redirect}\"]"
else bad "HAR-159: publicClient.redirectUris must be exactly the msauth URI (body: ${h159_body})"; fi
if [ "$(printf '%s' "$h159_body" | jq -c '[.spa.redirectUris, .web.redirectUris, .web.implicitGrantSettings.enableAccessTokenIssuance, .web.implicitGrantSettings.enableIdTokenIssuance, .isFallbackPublicClient]' 2>/dev/null)" = '[[],[],false,false,true]' ]; then
  ok "HAR-159: no spa/web redirect URIs, implicit grant off, isFallbackPublicClient true"
else bad "HAR-159: spa/web redirects must be empty, implicit grant off, isFallbackPublicClient true (body: ${h159_body})"; fi
if [ "$(printf '%s' "$h159_body" | jq -c --arg a "$H82_API" --arg g "$MS_GRAPH_APP_ID" '[(.requiredResourceAccess[] | select(.resourceAppId == $a) | [.resourceAccess[].id]), (.requiredResourceAccess[] | select(.resourceAppId == $g) | [.resourceAccess[].id] | sort), (.requiredResourceAccess | length)]' 2>/dev/null)" \
   = "$(jq -cn --arg s "$H82_SCOPE" --arg o "$GRAPH_SCOPE_ID_OPENID" --arg p "$GRAPH_SCOPE_ID_PROFILE" --arg f "$GRAPH_SCOPE_ID_OFFLINE_ACCESS" '[[$s], ([$o, $p, $f] | sort), 2]')" ]; then
  ok "HAR-159: requiredResourceAccess = the API's access_as_user + Graph openid/profile/offline_access"
else bad "HAR-159: requiredResourceAccess is wrong (body: ${h159_body})"; fi
if ! grep -qiE 'passwordCredentials|keyCredentials|addPassword|addKey' "$H82/rest.log" \
   && ! grep -qE '^AZ ad app (credential reset|update .*--password)' "$H82/argv.log" \
   && grep -q "^AZ ad app credential list --id ${H159_IOS} --query" "$H82/argv.log" \
   && grep -q "^AZ ad app credential list --id ${H159_IOS} --cert " "$H82/argv.log"; then
  ok "HAR-159: no secret or certificate is written, and both are read back"
else bad "HAR-159: the iOS app must get no credential and both kinds must be read back (argv: $(cat "$H82/argv.log"))"; fi
if grep -q "^AZ ad sp create --id ${H159_IOS} " "$H82/argv.log"; then
  ok "HAR-159: the iOS app's service principal is created"
else bad "HAR-159: the iOS app's service principal must be created (argv: $(cat "$H82/argv.log"))"; fi
if jq -e --arg i "$H159_IOS" --arg s "$H82_SCOPE" 'any(.[]; .appId == $i and (.delegatedPermissionIds | index($s)))' "$H82/preauth.json" >/dev/null 2>&1; then
  ok "HAR-159: the iOS app is pre-authorized on the API for access_as_user"
else bad "HAR-159: the iOS app must be pre-authorized on the API (preauth: $(cat "$H82/preauth.json"))"; fi
if grep -F "POST https://graph.microsoft.com/v1.0/oauth2PermissionGrants " "$H82/rest.log" | cut -d' ' -f3- \
   | jq -e --arg c "$H159_IOS_SP" --arg r "$H82_GRAPH_SP" '.clientId == $c and .resourceId == $r and .consentType == "AllPrincipals" and .scope == "openid profile offline_access"' >/dev/null 2>&1; then
  ok "HAR-159: tenant-wide (AllPrincipals) admin consent for Graph openid profile offline_access"
else bad "HAR-159: an AllPrincipals Graph grant for the iOS SP must be created (rest: $(cat "$H82/rest.log"))"; fi
if grep -qF "DEV_IOS_CLIENT_ID	${H159_IOS}	" "$H82/vars" \
   && grep -q "^GH variable set DEV_IOS_CLIENT_ID --env development .*--body ${H159_IOS}" "$H82/argv.log"; then
  ok "HAR-159: DEV_IOS_CLIENT_ID is set on the development environment"
else bad "HAR-159: DEV_IOS_CLIENT_ID must be set on development (vars: $(cat "$H82/vars"), argv: $(cat "$H82/argv.log"))"; fi
if grep -qF "DEV_IOS_CLIENT_ID   = ${H159_IOS}" "$H82/out" && grep -q 'DEV_WEB_CLIENT_ID   = ' "$H82/out" \
   && grep -qF 'functions_auth_allowed_client_app_ids' "$H82/out" && grep -q 'allowed_applications' "$H82/out"; then
  ok "HAR-159: the summary prints DEV_IOS_CLIENT_ID beside DEV_WEB_CLIENT_ID and the allowed_applications follow-up"
else bad "HAR-159: the summary must print both client ids and the functions_auth_allowed_client_app_ids line (out: $(cat "$H82/out"))"; fi

# --- SECOND RUN: idempotent ---------------------------------------------------
: > "$H82/argv.log"; : > "$H82/rest.log"
h159_run
if [ "$H82_RC" -eq 0 ] \
   && ! grep -qE '^AZ (ad app create|ad sp create)' "$H82/argv.log" \
   && ! grep -qE '^POST ' "$H82/rest.log" \
   && ! grep -q '^GH variable set' "$H82/argv.log" \
   && ! grep -qF "PATCH https://graph.microsoft.com/v1.0/applications(appId='${H82_API}')" "$H82/rest.log"; then
  ok "HAR-159: a second run creates nothing, sets no variable, and leaves the API's preauth alone"
else bad "HAR-159: the second run must be a no-op apart from the converging PATCH (rc=${H82_RC}, argv: $(cat "$H82/argv.log"), rest: $(cut -c1-120 "$H82/rest.log"))"; fi

# --- an existing registration is reused, not duplicated -----------------------
h82_reset
printf '%s\n' "$H159_OTHER_IOS" > "$H82/ios_app"
h159_run
if [ "$H82_RC" -eq 0 ] \
   && ! grep -q "^AZ ad app create --display-name ${DEV_IOS_APP_NAME} " "$H82/argv.log" \
   && [ -n "$(h159_ios_patch "$H159_OTHER_IOS")" ] \
   && grep -qF "DEV_IOS_CLIENT_ID	${H159_OTHER_IOS}	" "$H82/vars"; then
  ok "HAR-159: an existing meatgeek-v2-dev-ios is reused (configured and published), not created again"
else bad "HAR-159: an existing registration must be reused (rc=${H82_RC}, argv: $(cat "$H82/argv.log"))"; fi

# --- two registrations with the name: refuse to guess -------------------------
h82_reset
printf '%s\n%s\n' "$H159_IOS" "$H159_OTHER_IOS" > "$H82/ios_app"
h159_run
if [ "$H82_RC" -ne 0 ] && grep -q 'AMBIGUOUS' "$H82/out" \
   && ! grep -q "^AZ ad app create --display-name ${DEV_IOS_APP_NAME} " "$H82/argv.log" \
   && [ ! -s "$H82/rest.log" ] && ! grep -q '^GH variable set' "$H82/argv.log"; then
  ok "HAR-159: two meatgeek-v2-dev-ios registrations stop the run before anything is changed"
else bad "HAR-159: duplicate registrations must die as AMBIGUOUS with nothing done (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi

# --- a secret or certificate on the registration stops the run ----------------
h82_reset
printf '%s' "$H159_IOS" > "$H82/ios_app"
printf '99999999-0000-4000-8000-000000000009\n' > "$H82/ios_creds"
h159_run
if [ "$H82_RC" -ne 0 ] \
   && grep -qF "the dev iOS registration ${H159_IOS} carries a client secret or certificate. A public client must have neither" "$H82/out" \
   && grep -q '99999999-0000-4000-8000-000000000009' "$H82/out" \
   && ! grep -q '^GH variable set' "$H82/argv.log" \
   && ! grep -qF "PATCH https://graph.microsoft.com/v1.0/applications(appId='${H82_API}')" "$H82/rest.log"; then
  ok "HAR-159: a client secret or certificate found on the iOS app stops the run with the read-back message"
else bad "HAR-159: a credential on the iOS app must die with the read-back message (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi

# --- no authenticated gh: nothing is created ----------------------------------
h82_reset
H82_GH_UNAUTH=1
h159_run
if [ "$H82_RC" -ne 0 ] && grep -q 'not authenticated' "$H82/out" && ! grep -q '^AZ ' "$H82/argv.log"; then
  ok "HAR-159: without an authenticated gh the step dies before any az call"
else bad "HAR-159: an unauthenticated gh must stop the iOS step before az runs (rc=${H82_RC}, argv: $(cat "$H82/argv.log"))"; fi

# --- API, web, iOS in main()'s order: every caller stays pre-authorized -------
h82_reset; printf 'ACCEPTANCE_USER_TOTP_SECRET\n' > "$H82/secrets"
h82_api_step; h159_rc1="$H82_RC"
h82_run; h159_rc2="$H82_RC"
h159_run
if [ "$h159_rc1" -eq 0 ] && [ "$h159_rc2" -eq 0 ] && [ "$H82_RC" -eq 0 ] \
   && jq -e --arg w "$H82_NEW_WEB" --arg i "$H159_IOS" --arg c "$AZURE_CLI_PUBLIC_CLIENT_ID" --arg s2 "$H82_SMOKE_2" --arg s "$H82_SCOPE" '
        ([.[] | select(.delegatedPermissionIds | index($s)) | .appId] | sort) == ([$w, $i, $c, $s2] | sort)' \
        "$H82/preauth.json" >/dev/null 2>&1; then
  ok "HAR-159: after API, web and iOS steps the API pre-authorizes the SPA, the iOS app and every smoke-test id (merged)"
else bad "HAR-159: a pre-authorization was lost (rc=${h159_rc1}/${h159_rc2}/${H82_RC}, preauth: $(cat "$H82/preauth.json"))"; fi
if [ -s "$H82/grant" ] && [ -s "$H82/ios_grant" ] \
   && grep -qF "DEV_WEB_CLIENT_ID	${H82_NEW_WEB}	" "$H82/vars" && grep -qF "DEV_IOS_CLIENT_ID	${H159_IOS}	" "$H82/vars"; then
  ok "HAR-159: the SPA and the iOS app each get their own Graph grant and their own development variable"
else bad "HAR-159: each client needs its own grant and variable (vars: $(cat "$H82/vars"))"; fi

# ===========================================================================
# The dev Device telemetry app (#580, #433 decision 5)
# ===========================================================================
# One Entra app every Device's collector signs in as. Bootstrap creates the app
# and its service principal only: onboarding adds one certificate per Device,
# Terraform grants the role, and nothing here writes a credential, a role or a
# Graph permission. Reuses the stubs above, with its own state in $H82/tel_*.
h580_run() {
  H82_RC=0
  ( bootstrap_dev_device_telemetry_registration ) < /dev/null > "$H82/out" 2>&1 || H82_RC=$?
}
h580_tel_fn="$(awk '/^bootstrap_dev_device_telemetry_registration\(\)/{f=1} f{print} f&&/^}/{exit}' "$BOOT" \
  | grep -v '^[[:space:]]*#')"

# --- static: name, wiring, and what the step may never do --------------------
if [ "$DEV_DEVICE_TELEMETRY_APP_NAME" = "meatgeek-v2-dev-device-telemetry" ]; then
  ok "#580: the Device telemetry app is meatgeek-v2-dev-device-telemetry"
else bad "#580: DEV_DEVICE_TELEMETRY_APP_NAME must be meatgeek-v2-dev-device-telemetry (got '${DEV_DEVICE_TELEMETRY_APP_NAME}')"; fi
if assert_v2_name "Entra app" "$DEV_DEVICE_TELEMETRY_APP_NAME" 2>/dev/null; then
  ok "#580: the Device telemetry app name passes the V1-safety guard"
else bad "#580: the Device telemetry app name must pass assert_v2_name"; fi
h580_override="$(DEV_DEVICE_TELEMETRY_APP_NAME='meatgeek-v2-dev-other' bash -c 'source "$1"; printf "%s" "$DEV_DEVICE_TELEMETRY_APP_NAME"' h580 "$BOOT" 2>/dev/null)"
if [ "$h580_override" = "meatgeek-v2-dev-device-telemetry" ]; then
  ok "#580: DEV_DEVICE_TELEMETRY_APP_NAME in the environment does not change the name (onboarding finds the app by it)"
else bad "#580: DEV_DEVICE_TELEMETRY_APP_NAME must not be overridable (got '${h580_override}')"; fi
h580_ios_line="$(grep -n '^[[:space:]]*bootstrap_dev_ios_registration\b' "$BOOT" | tail -1 | cut -d: -f1)"
h580_tel_line="$(grep -n '^[[:space:]]*bootstrap_dev_device_telemetry_registration\b' "$BOOT" | tail -1 | cut -d: -f1)"
if [ -n "$h580_ios_line" ] && [ -n "$h580_tel_line" ] && [ "$h580_tel_line" -eq $((h580_ios_line+1)) ]; then
  ok "#580: main() calls bootstrap_dev_device_telemetry_registration right after the iOS step"
else bad "#580: main() must call bootstrap_dev_device_telemetry_registration right after bootstrap_dev_ios_registration (ios@${h580_ios_line:-none}, tel@${h580_tel_line:-none})"; fi
if [ -n "$h580_tel_fn" ] \
   && ! matches -E 'ensure_(conditioned_)?role_assignment|role assignment create|az rest|federated-credential|credential reset|requiredResourceAccess|oauth2PermissionGrants|appRoleAssignments|ensure_graph_admin_consent|INFRA_APPLY' <<<"$h580_tel_fn"; then
  ok "#580: the step grants no Azure role, no Graph permission, no federated trust and writes no credential (and never touches the apply identity)"
else bad "#580: bootstrap_dev_device_telemetry_registration must not grant roles, Graph permissions, federated credentials or credentials"; fi

# --- FIRST RUN: the app and its service principal, nothing else ---------------
h82_reset
h580_run
if [ "$H82_RC" -eq 0 ]; then
  ok "#580: a first run exits 0"
else bad "#580: a first run must exit 0 (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi
if grep -q "^AZ ad app create --display-name meatgeek-v2-dev-device-telemetry --sign-in-audience AzureADMyOrg " "$H82/argv.log" \
   && [ "$(grep -c '^AZ ad app create' "$H82/argv.log")" -eq 1 ]; then
  ok "#580: first run creates meatgeek-v2-dev-device-telemetry, single tenant, and no other app"
else bad "#580: first run must create exactly meatgeek-v2-dev-device-telemetry with AzureADMyOrg (argv: $(cat "$H82/argv.log"))"; fi
if grep -q "^AZ ad sp create --id ${H580_TEL} " "$H82/argv.log"; then
  ok "#580: the app's service principal is created"
else bad "#580: the app's service principal must be created (argv: $(cat "$H82/argv.log"))"; fi
if [ ! -s "$H82/rest.log" ] \
   && ! grep -qE '^AZ (ad app (credential reset|credential delete|update|permission)|role assignment create|ad app federated-credential)' "$H82/argv.log"; then
  ok "#580: no secret, certificate, role, Graph permission or federated credential is written"
else bad "#580: the step must write nothing but the app and its SP (argv: $(cat "$H82/argv.log"), rest: $(cat "$H82/rest.log"))"; fi
if grep -qF "DEV_DEVICE_TELEMETRY_CLIENT_ID	${H580_TEL}	" "$H82/vars" \
   && grep -qF "DEV_DEVICE_TELEMETRY_PRINCIPAL_OBJECT_ID	${H580_TEL_SP}	" "$H82/vars" \
   && grep -q "^GH variable set DEV_DEVICE_TELEMETRY_CLIENT_ID --env development " "$H82/argv.log"; then
  ok "#580: the client id and the SP object id are published as development variables (for onboarding)"
else bad "#580: DEV_DEVICE_TELEMETRY_CLIENT_ID and _PRINCIPAL_OBJECT_ID must be set on development (vars: $(cat "$H82/vars"))"; fi
if grep -qF "device_telemetry_principal_object_id = \"${H580_TEL_SP}\"" "$H82/out" \
   && grep -qF "DEV_DEVICE_TELEMETRY_CLIENT_ID = ${H580_TEL}" "$H82/out"; then
  ok "#580: the summary prints the dev.tfvars line Terraform reads and the client id"
else bad "#580: the summary must print device_telemetry_principal_object_id and the client id (out: $(cat "$H82/out"))"; fi
h580_tfvars_line="$(grep -F 'device_telemetry_principal_object_id = ' "$H82/out" | sed 's/^[[:space:]]*//' | head -1)"
# Always, with or without terraform: the line must be exactly one quoted bare
# GUID, what the variable's validation accepts. terraform fmt alone is not
# enough: it parses an UNQUOTED GUID as a subtraction and passes it.
if [[ "$h580_tfvars_line" =~ ^device_telemetry_principal_object_id\ =\ \"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\"$ ]]; then
  ok "#580: the emitted dev.tfvars line is device_telemetry_principal_object_id = \"<bare GUID>\""
else bad "#580: the emitted dev.tfvars line must be device_telemetry_principal_object_id = \"<GUID>\" (got '${h580_tfvars_line}')"; fi
if command -v terraform >/dev/null 2>&1; then
  if [ -n "$h580_tfvars_line" ] && printf '%s\n' "$h580_tfvars_line" | terraform fmt - >/dev/null 2>&1; then
    ok "#580: the emitted dev.tfvars line is valid HCL"
  else bad "#580: the emitted dev.tfvars line must parse as HCL (got '${h580_tfvars_line}')"; fi
fi

# --- RE-RUN: idempotent, and the Devices' certificates are left alone ----------
: > "$H82/argv.log"; : > "$H82/rest.log"
printf 'cert-device-1\ncert-device-2\n' > "$H82/tel_certs"
h580_run
if [ "$H82_RC" -eq 0 ] \
   && ! grep -qE '^AZ (ad app create|ad sp create|ad app credential (delete|reset))' "$H82/argv.log" \
   && ! grep -q '^GH variable set' "$H82/argv.log" && [ ! -s "$H82/rest.log" ]; then
  ok "#580: a re-run creates nothing, sets no variable, and keeps the Devices' certificates"
else bad "#580: a re-run must be a no-op (rc=${H82_RC}, argv: $(cat "$H82/argv.log"))"; fi

# --- an existing app without a service principal: reused, SP created ----------
h82_reset
printf '%s\n' "$H580_OTHER_TEL" > "$H82/tel_app"
h580_run
if [ "$H82_RC" -eq 0 ] \
   && ! grep -q '^AZ ad app create' "$H82/argv.log" \
   && grep -q "^AZ ad sp create --id ${H580_OTHER_TEL} " "$H82/argv.log" \
   && grep -qF "DEV_DEVICE_TELEMETRY_CLIENT_ID	${H580_OTHER_TEL}	" "$H82/vars"; then
  ok "#580: an existing app is reused (its missing SP created and its id published), not created again"
else bad "#580: an existing app must be reused (rc=${H82_RC}, argv: $(cat "$H82/argv.log"))"; fi

# --- two apps with the name: refuse to guess ----------------------------------
h82_reset
printf '%s\n%s\n' "$H580_TEL" "$H580_OTHER_TEL" > "$H82/tel_app"
h580_run
if [ "$H82_RC" -ne 0 ] && grep -q 'AMBIGUOUS' "$H82/out" \
   && ! grep -qE '^AZ (ad app create|ad sp create)' "$H82/argv.log" && ! grep -q '^GH variable set' "$H82/argv.log"; then
  ok "#580: two meatgeek-v2-dev-device-telemetry apps stop the run before anything is changed"
else bad "#580: duplicate apps must die as AMBIGUOUS with nothing done (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi

# --- a client secret on the app stops the run ---------------------------------
h82_reset
printf '%s' "$H580_TEL" > "$H82/tel_app"
printf '%s' "$H580_TEL_SP" > "$H82/tel_sp"
printf '99999999-0580-4000-8000-0000000000ff\n' > "$H82/tel_secrets"
h580_run
if [ "$H82_RC" -ne 0 ] \
   && grep -qF "the Device telemetry app ${H580_TEL} carries a client secret" "$H82/out" \
   && grep -q '99999999-0580-4000-8000-0000000000ff' "$H82/out" \
   && ! grep -q '^GH variable set' "$H82/argv.log"; then
  ok "#580: a client secret on the Device telemetry app stops the run, naming its keyId"
else bad "#580: a client secret on the app must die with its keyId (rc=${H82_RC}, out: $(cat "$H82/out"))"; fi

# --- no authenticated gh: nothing is created ----------------------------------
h82_reset
H82_GH_UNAUTH=1
h580_run
if [ "$H82_RC" -ne 0 ] && grep -q 'not authenticated' "$H82/out" && ! grep -q '^AZ ' "$H82/argv.log"; then
  ok "#580: without an authenticated gh the step dies before any az call"
else bad "#580: an unauthenticated gh must stop the step before az runs (rc=${H82_RC}, argv: $(cat "$H82/argv.log"))"; fi

unset h580_tel_fn h580_override h580_ios_line h580_tel_line h580_tfvars_line
unset -f az gh h82_rest h82_reset h82_run h82_secret h82_count h82_web_patch h82_api_step h82_preauth_ok h159_run h159_ios_patch h580_run
rm -rf "$H82"

# --- An early match in a large input is a match, not "no match" -------------
# Under pipefail, `writer | grep -q X` returns 141 when grep exits early and the
# writer gets SIGPIPE. The scripts now give grep a here-string (bash) or a
# here-document (POSIX-sh gates). The match is on line 1 with 2 MiB after it, so
# the old form fails every time, not sometimes.
h125_big='main'$'\n'
h125_line="$(printf '%099d' 0)"$'\n'
h125_i=0
while [ "$h125_i" -lt 21148 ]; do h125_big+="$h125_line"; h125_i=$((h125_i + 1)); done
unset h125_line h125_i
if [ "${#h125_big}" -gt 2097152 ]; then
  ok "HAR-125: the test input is ${#h125_big} bytes, over 2 MiB, with the match on line 1"
else bad "HAR-125: the test input must exceed 2 MiB (got ${#h125_big} bytes)"; fi

# The old form fails, and the failure is the writer's (141, or 1 with SIGPIPE
# ignored). `|| true` keeps it from ending the suite (errexit is on from sourcing
# bootstrap.sh); PIPESTATUS is read inside.
{ printf '%s\n' "$h125_big" 2>/dev/null | grep -qx 'main'; h125_ps=("${PIPESTATUS[@]}"); } || true
if [ "${h125_ps[1]}" -eq 0 ] && [ "${h125_ps[0]}" -ne 0 ]; then
  ok "HAR-125: the old pipe form reads a match as a failure (printf exit ${h125_ps[0]}, grep exit ${h125_ps[1]})"
else bad "HAR-125: the old pipe form was expected to fail on a 2 MiB writer (printf exit ${h125_ps[0]}, grep exit ${h125_ps[1]})"; fi
h125_producer() { printf '%s\n' "$h125_big"; }
{ h125_producer 2>/dev/null | cut -f1 | grep -qx 'main'; h125_ps=("${PIPESTATUS[@]}"); } || true
if [ "${h125_ps[2]}" -eq 0 ] && [ "${h125_ps[1]}" -ne 0 ]; then
  ok "HAR-125: the old command-producer form reads a match as a failure (cut exit ${h125_ps[1]}, grep exit ${h125_ps[2]})"
else bad "HAR-125: the old 'producer | cut | grep -q' form was expected to fail (statuses ${h125_ps[*]})"; fi

if grep -qx 'main' <<<"$h125_big"; then
  ok "HAR-125: the here-string form finds the match in the same input"
else bad "HAR-125: the here-string form must find 'main' on line 1"; fi
if h125_names="$(h125_producer | cut -f1)" && grep -qx 'main' <<<"$h125_names"; then
  ok "HAR-125: capturing the producer first, then a here-string, finds the match"
else bad "HAR-125: capture-then-here-string must find 'main' on line 1"; fi
unset h125_names
# The here-document form the POSIX-sh gates use, under bash and under dash (sh on
# CI), with pipefail where the shell has it. Input via a file: one argv string is
# capped at 128 KiB on Linux.
h125_dir="$(mktemp -d)"
printf '%s' "$h125_big" > "$h125_dir/input"
# shellcheck disable=SC2016  # $v is expanded by the inner shell, not this one
h125_heredoc='if (set -o pipefail) 2>/dev/null; then set -o pipefail; fi
v="$(cat "$1")"
grep -qx main <<EOF
$v
EOF'
for h125_sh in bash sh; do
  if "$h125_sh" -c "$h125_heredoc" h125 "$h125_dir/input"; then
    ok "HAR-125: the here-document form finds the match under $h125_sh"
  else bad "HAR-125: the here-document form must find 'main' on line 1 under $h125_sh"; fi
done
rm -rf "$h125_dir"
unset h125_dir h125_heredoc h125_sh

# A production site, end to end: az prints the not-found marker first and then a
# great deal more. resource_absent_or_die must read that as ABSENT. With the old
# `printf '%s' "$out" | grep -qiE` it died on this input every time.
# shellcheck disable=SC2329  # called through resource_absent_or_die "$@"
h125_az_notfound() { printf 'ERROR: (ResourceNotFound) The Resource was not found.\n%s' "$h125_big"; return 1; }
if (resource_absent_or_die "har125-large-notfound" h125_az_notfound) >/dev/null 2>&1; then
  ok "HAR-125: resource_absent_or_die reads a not-found marker ahead of 2 MiB of output as ABSENT"
else bad "HAR-125: resource_absent_or_die must treat a not-found marker ahead of 2 MiB of output as absent"; fi
# ...and a large REAL error is still a real error, not absence.
# shellcheck disable=SC2329  # called through resource_absent_or_die "$@"
h125_az_authfail() { printf 'ERROR: (AuthorizationFailed) forbidden\n%s' "$h125_big"; return 1; }
if (resource_absent_or_die "har125-large-authfail" h125_az_authfail) >/dev/null 2>&1; then
  bad "HAR-125: resource_absent_or_die must still DIE on a large auth error"
else ok "HAR-125: resource_absent_or_die still dies on an auth error with 2 MiB of output"; fi
unset -f h125_producer h125_az_notfound h125_az_authfail
unset h125_big h125_ps

echo "-----------------------------------------"
echo "passed=$pass failed=$fail"
[ "$fail" -eq 0 ]
