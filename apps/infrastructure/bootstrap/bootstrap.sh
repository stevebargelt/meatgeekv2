#!/usr/bin/env bash
# MeatGeek V2: run-once infrastructure bootstrap, per subscription.
#
# Creates what Terraform needs before `terraform init`, or cannot create itself:
#   1. Remote-state storage: a state RG, an account named from the subscription id
#      (scripts/state-account-name.sh) and one container per environment, as
#      environments/backend-*.hcl expect.
#   2. The prod plan/read identity (Reader + tfstate-prod). Dev has no plan
#      identity: pull requests validate infrastructure with no Azure identity.
#   3. The dev app-deploy identity: Website Contributor on the dev Function App only.
#   4. The dev API auth registration (scope `access_as_user`) that Easy Auth validates.
#   5. The dev infra-apply identity infra-apply-dev.yml assumes, bounded by its
#      resource group (docs/adr/0017-the-dev-apply-identity-is-bounded-by-its-resource-group.md).
#   6. The dev web SPA registration and the acceptance test user.
#   7. The dev iOS public-client registration.
#   8. The dev Device telemetry app all Devices' collectors sign in as (no
#      credential: onboarding adds each Device's certificate).
# One Azure identity per GitHub Environment, each with its own state container:
# docs/adr/0016-one-azure-identity-per-github-environment.md.
#
# Rules:
#   * Never runs terraform. Idempotent (create-if-absent); keeps no state of its own.
#   * Never touches a V1 resource: assert_v2_name refuses legacy names.
#   * No identity gets Owner, User Access Administrator or an unconditioned
#     RBAC Administrator, and no client secret is ever created. The acceptance
#     user's password never reaches argv or a log.
#   * Resource-group creation, subscription-scoped configuration and disaster
#     recovery stay operator actions.
#
# Usage:
#   az login            # as a subscription Owner / User Access Administrator
#   az account set --subscription <V2-subscription-id>
#   ./bootstrap.sh      # idempotent; safe to re-run
#
# Inputs are overridable through environment variables (defaults below match
# backend-*.hcl). Each step, its grants and its re-run switches are in
# docs/infrastructure/bootstrap-runbook.md, Part 1.

set -euo pipefail

# Single source of truth for the subscription-derived state-account name.
# Sourced, not run, so `state_account_name` is callable here and from the
# bootstrap tests. It only defines a function.
BOOTSTRAP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../scripts/state-account-name.sh
source "${BOOTSTRAP_DIR}/../scripts/state-account-name.sh"

# --------------------------------------------------------------------------
# Configuration (defaults intentionally match environments/backend-*.hcl)
# --------------------------------------------------------------------------
STATE_RG="${STATE_RG:-meatgeek-v2-tfstate-rg}"
# Always derived from the subscription id by state-account-name.sh, and NOT
# overridable: an override would let bootstrap, backend-*.hcl and the workflows
# drift to different names. Set in bootstrap_state_backend; an inherited
# STATE_STORAGE_ACCOUNT is ignored.
STATE_STORAGE_ACCOUNT=""
STATE_LOCATION="${STATE_LOCATION:-eastus}"

# The repository every OIDC identity trusts. A committed constant, never
# env-overridable: it is the trust root, and an inherited GITHUB_REPO would
# re-point every identity, the dev apply identity included, at another
# repository. The subject prefix below is read from GitHub, but only admitted when
# it names this repository (ADR 0016).
GITHUB_REPO="stevebargelt/meatgeekv2"

# The `repo:...` head of every federated subject. resolve_oidc_subject_prefix()
# reads it from GitHub's sub-claim customization and writes it only after
# assert_oidc_subject_prefix() proves it names ${GITHUB_REPO}; this org's tokens
# carry `repo:<owner>@<owner-id>/<repo>@<repo-id>`, not `repo:<owner>/<repo>`.
# Empty until then, and federated_environment_subject() refuses to compose a
# subject while it is empty. Not env-overridable, like GITHUB_REPO.
OIDC_SUBJECT_PREFIX=""

# ---------------------------------------------------------------------------
# GitHub Environment / OIDC subject map (ADR 0016)
# ---------------------------------------------------------------------------
# One Azure identity per GitHub Environment, so each environment's protection
# rules decide who may assume which privilege. A shared subject would let a
# one-line client-id edit swap a read-only identity for an apply-capable one.
#
#   subject = <prefix>:environment:<github-env>
# composed only by federated_environment_subject(), never a literal and never a
# `ref:` subject. <github-env> is exactly the job's `environment:` value.
#
#   development-infra-apply  -> dev infra-apply identity (infra-apply-dev.yml)
#   development              -> dev app-deploy identity (and the zero-role
#                               acceptance peer, below)
#   production               -> prod plan/read identity (infra-deploy-prod,
#                               app-deploy-prod)
#
# There is no dev plan identity or environment: pull requests validate
# infrastructure with no Azure identity at all (ci.yml validate-infrastructure,
# scripts/assert-credentialless.sh; ADR 0015).
#
# Not env-overridable: an extra environment would mint a trust nobody reviewed.
# GITHUB_ENVIRONMENTS is derived from the variables below, and
# assert_federated_environment_map() dies if two identities would federate the
# same environment.

# GitHub Environments that own a Terraform state container: one container per
# Terraform environment (tfstate-dev, tfstate-prod), matching backend-*.hcl.
# Separate from GITHUB_ENVIRONMENTS because several GitHub Environments share the
# dev container.
STATE_ENVIRONMENTS="development production"

# GitHub Environments that get a plan/read identity (Reader + its state
# container). Prod only: infra-deploy-prod.yml logs in as it for its plan-only,
# workflow_dispatch-only job. Dev has no plan identity.
PLAN_IDENTITY_ENVIRONMENTS="production"

# The GitHub Environment the dev app-deploy identity federates.
APP_DEPLOY_ENVIRONMENT="development"

# The GitHub Environment the dev infra-apply identity federates.
INFRA_APPLY_ENVIRONMENT="development-infra-apply"

# The one exception to one identity per environment: the dev acceptance peer
# federates the app-deploy identity's environment. The live acceptance job needs a
# second caller in the same job, one that does not own the simulated device, to
# prove a cross-user SignalR negotiate receives nothing. Sharing the subject can
# only swap app-deploy for the peer, which reduces privilege, so it is safe only
# while the peer holds no Azure role: bootstrap_acceptance_peer_identity dies on
# any role assignment, and assert_federated_environment_map dies if this names any
# other environment. Not env-overridable.
ACCEPTANCE_PEER_ENVIRONMENT="$APP_DEPLOY_ENVIRONMENT"

# Every GitHub Environment an Azure identity federates, derived from the variables
# above so it cannot describe a map the code does not build. Word-splitting on the
# space-separated PLAN_IDENTITY_ENVIRONMENTS is intended.
# shellcheck disable=SC2086
GITHUB_ENVIRONMENTS="$(printf '%s\n' $PLAN_IDENTITY_ENVIRONMENTS \
  "$APP_DEPLOY_ENVIRONMENT" "$INFRA_APPLY_ENVIRONMENT" "$ACCEPTANCE_PEER_ENVIRONMENT" \
  | grep -v '^[[:space:]]*$' | sort -u | tr '\n' ' ' | sed 's/ $//')"

# The approval-only environment infra-apply-dev.yml's recovery path binds; nothing
# federates it. GitHub auto-creates a referenced environment with no protection,
# which would turn the recovery approval into a no-op that still reads like a
# gate, so bootstrap creates it with a required reviewer and verifies that
# protection before DEV_TF_BACKEND_READY is ever set. Deliberately not in
# GITHUB_ENVIRONMENTS: it must never get an OIDC trust.
RECOVERY_APPROVAL_ENVIRONMENT="development-infra-apply-recovery"

# Optional: the GitHub login to install as the recovery environment's required
# reviewer. Defaults to the authenticated `gh` user (the solo-maintainer case).
RECOVERY_APPROVAL_REVIEWER_LOGIN="${RECOVERY_APPROVAL_REVIEWER_LOGIN:-}"

# Base display name for the per-environment plan/read AAD apps
# ("${AAD_APP_NAME}-<env>"). Reader only; they never publish code.
AAD_APP_NAME="${AAD_APP_NAME:-meatgeek-v2-github-oidc}"

# Least-privilege CI PLAN role. Reader lets `terraform plan` read live resource
# state; it CANNOT create/modify/delete infrastructure, so an accidental
# CI apply fails closed. Do NOT change this to Contributor.
CI_PLAN_ROLE="${CI_PLAN_ROLE:-Reader}"

# The prod plan identity holds Storage Blob Data Contributor on tfstate-prod: its
# locked plan takes the blob lease, which needs write. Prod is not PR-reachable.

# --- dev app-deploy identity ----------------------------------------------
# Publishes the dev Function App and nothing else: `Website Contributor` (the
# least built-in role that can deploy code to one site) scoped to that app, never
# the subscription. Emitted as AZURE_APP_DEPLOY_CLIENT_ID.
AAD_DEPLOY_APP_NAME="${AAD_DEPLOY_APP_NAME:-meatgeek-v2-github-appdeploy}"
DEPLOY_APP_ROLE="${DEPLOY_APP_ROLE:-Website Contributor}"

# --- dev acceptance peer identity -----------------------------------------
# A zero-role app/SP: the second caller for the cross-user SignalR proof (see
# ACCEPTANCE_PEER_ENVIRONMENT). Emitted as AZURE_ACCEPTANCE_PEER_CLIENT_ID. Not
# env-overridable: another display name would create a second peer.
AAD_ACCEPTANCE_PEER_APP_NAME="meatgeek-v2-dev-acceptance-peer"

# --- dev agent-verify identity --------------------------------------------
# A zero-role app/SP the pipeline agents (agent.yml runs) sign in as to call the
# dev API with the verify-meatgeek skill. Agent runs declare no GitHub
# Environment, so it federates two claims of the repository itself, never an
# `environment:` subject: pushes to main and pull requests. Either claim is
# reachable by any workflow on main or any pull request, which is safe only while
# the identity holds no Azure role and no Graph permission:
# bootstrap_agent_verify_identity dies on any role assignment, and
# assert_federated_environment_map dies if AGENT_VERIFY_CLAIMS is anything but
# these two. Emitted as three REPOSITORY variables, the names the agent runner
# reads to mint its token: the client id, the tenant, and the dev API scope
# (<the dev API's App ID URI>/.default). Not env-overridable: another display
# name would create a second identity.
AAD_AGENT_VERIFY_APP_NAME="meatgeek-v2-dev-agent-verify"
AGENT_VERIFY_CLAIMS="ref:refs/heads/main pull_request"
AGENT_VERIFY_VARIABLE="AZURE_AGENT_VERIFY_CLIENT_ID"
AGENT_VERIFY_TENANT_VARIABLE="AZURE_AGENT_VERIFY_TENANT_ID"
AGENT_VERIFY_SCOPE_VARIABLE="AZURE_AGENT_VERIFY_SCOPE"

# --- dev infra-apply identity ---------------------------------------------
# What infra-apply-dev.yml assumes to apply dev after a green merge. Bounded by
# the dev workload RG and the dev state container (ADR 0017;
# bootstrap_infra_apply_identity).
AAD_INFRA_APPLY_APP_NAME="${AAD_INFRA_APPLY_APP_NAME:-meatgeek-v2-github-infra-apply}"
# The ONE resource group the apply identity may write. NOT overridable: this
# string IS the blast radius. It is asserted against the V1-safety guard before
# any grant is issued.
DEV_WORKLOAD_RG="meatgeek-v2-dev-rg"
# Stock built-in roles. Contributor cannot grant RBAC (that is why the separate,
# CONDITIONED RBAC-admin grant exists) and cannot read Microsoft Graph.
INFRA_APPLY_ROLE="Contributor"
INFRA_APPLY_RBAC_ROLE="Role Based Access Control Administrator"

# The SINGLE SOURCE OF TRUTH for the Terraform-managed role definitions the apply
# identity may grant/revoke. Read by BOTH this script (to build the ABAC
# condition) and scripts/tf-static-checks.sh CHECK 13 (to diff against the
# Terraform graph). NEVER inline the role list here — see the file's header.
ROLE_ALLOWLIST_FILE="${BOOTSTRAP_DIR}/tf-managed-role-allowlist.tsv"
# --- dev API auth registration --------------------------------------------
# The API app Easy Auth validates tokens against: distinct from every OIDC app,
# one delegated scope `access_as_user`, no secret. SMOKE_TEST_CLIENT_IDS is the
# space-separated list of CALLING client app ids pre-authorized for
# access_as_user, the same ids as functions_auth_allowed_client_app_ids in
# dev.tfvars. Defaults to the Azure CLI public client
# (04b07795-8ddb-461a-bbee-02f9e1bf7b46), the caller for
# `az account get-access-token --scope "<App ID URI>/access_as_user"`. The legacy
# singular SMOKE_TEST_CLIENT_ID is still appended.
DEV_API_APP_NAME="${DEV_API_APP_NAME:-meatgeek-v2-dev-api}"
DEV_API_SCOPE_NAME="${DEV_API_SCOPE_NAME:-access_as_user}"
AZURE_CLI_PUBLIC_CLIENT_ID="04b07795-8ddb-461a-bbee-02f9e1bf7b46"
SMOKE_TEST_CLIENT_IDS="${SMOKE_TEST_CLIENT_IDS:-${AZURE_CLI_PUBLIC_CLIENT_ID}} ${SMOKE_TEST_CLIENT_ID:-}"

# --- dev web SPA registration and acceptance test user -------------------
# The web app signs Users in with auth-code + PKCE against this registration,
# and Playwright signs in as the acceptance user. The redirect URIs are exact and
# not overridable: adding one is a security decision for a reviewed commit.
DEV_WEB_APP_NAME="${DEV_WEB_APP_NAME:-meatgeek-v2-dev-web}"
# Each origin twice: the bare origin for sign-in redirects, and
# /silent-renew.html, where MSAL's hidden silent-renew iframe lands (#331).
# meatgeekv2-web-staging.vercel.app is the staging host Deploy Dev App's
# web-acceptance proves a staged build on before it is promoted (#917,
# tools/vercel/stage-alias.sh).
DEV_WEB_REDIRECT_URIS="https://meatgeekv2-web.vercel.app https://meatgeekv2-web.vercel.app/silent-renew.html https://meatgeekv2-web-staging.vercel.app https://meatgeekv2-web-staging.vercel.app/silent-renew.html http://localhost:3000 http://localhost:3000/silent-renew.html"

# --- dev iOS public-client registration -----------------------------------
# MSAL for iOS in the system browser (auth-code + PKCE): a public client, no
# secret; Entra returns the code to msauth.<bundle id>://auth. The redirect URI is
# not overridable, like the web ones.
DEV_IOS_APP_NAME="${DEV_IOS_APP_NAME:-meatgeek-v2-dev-ios}"
DEV_IOS_REDIRECT_URIS="msauth.com.meatgeek.ios://auth"

# --- dev Device telemetry app ---------------------------------------------
# The one Entra app every Device's collector signs in as to send telemetry to
# Azure Monitor (#433 decision 5, ADR 0022). Bootstrap creates the app and its
# service principal only. Onboarding adds one certificate per Device, Terraform
# grants Monitoring Metrics Publisher on the DCR to the SP object id. Not
# env-overridable: onboarding finds the app by this name, and another name would
# create a second app.
DEV_DEVICE_TELEMETRY_APP_NAME="meatgeek-v2-dev-device-telemetry"
# The GitHub Environment the acceptance job reads the user's credentials from.
WEB_ACCEPTANCE_ENVIRONMENT="development"
ACCEPTANCE_USER_NICKNAME="meatgeek-dev-acceptance"
ACCEPTANCE_USER_DISPLAY_NAME="MeatGeek dev acceptance"
# The Kit's iOS live proof (#1079) reads one secret, LIVE_PROOF_ENV, from this
# environment: the acceptance user's UPN, password and TOTP key, and the fixed
# iOS device's private key, as KEY=value lines. Written only by
# write_live_proof_env, in the run that generates the password and the TOTP key,
# since neither can be read back afterwards (#1093). The device's certificate,
# which is public, goes to the WEB_ACCEPTANCE_ENVIRONMENT variable below.
LIVE_PROOF_ENVIRONMENT="live-proof"
LIVE_PROOF_ENV_SECRET="LIVE_PROOF_ENV"
LIVE_PROOF_DEVICE_CERT_VARIABLE="LIVE_PROOF_DEVICE_CERT_B64"
# The iOS device is <simulated_device_id>-ios, read from the committed dev.tfvars
# (bootstrap never runs terraform).
DEV_TFVARS="${BOOTSTRAP_DIR}/../environments/dev.tfvars"
# simdevice makes the device's identity. Empty: built from apps/data-pusher with
# Go when needed. Tests set a stand-in.
LIVE_PROOF_SIMDEVICE="${LIVE_PROOF_SIMDEVICE:-}"
# Microsoft Graph and its well-known delegated permission ids (identical in
# every tenant). The SPA asks for exactly these three, and an AllPrincipals
# grant consents to them tenant-wide so no one meets a consent prompt.
MS_GRAPH_APP_ID="00000003-0000-0000-c000-000000000000"
GRAPH_SCOPE_ID_OPENID="37f7f235-527c-4136-accd-4a02d197296e"
GRAPH_SCOPE_ID_PROFILE="14dad69e-099b-42c9-810b-d002981feec1"
GRAPH_SCOPE_ID_OFFLINE_ACCESS="7427e0e9-2fba-42fe-b0c0-848c9e6a8182"
GRAPH_CONSENT_SCOPES="openid profile offline_access"

OIDC_ISSUER="https://token.actions.githubusercontent.com"
OIDC_AUDIENCE="api://AzureADTokenExchange"

log()  { printf '\033[0;36m%s\033[0m\n' "$*"; }
ok()   { printf '\033[0;32m✅ %s\033[0m\n' "$*"; }
warn() { printf '\033[0;33m⚠️  %s\033[0m\n' "$*"; }
die()  { printf '\033[0;31m❌ %s\033[0m\n' "$*" >&2; exit 1; }

# Run a list-style az query (`az ... list ... --query <field>`) whose empty
# result means absent. Exit 0 with empty output is ABSENT (the caller creates);
# a non-zero exit dies, so a transient Azure error never reads as absence
# (CODING_STANDARDS.md "Every check can fail"). Not for `az ... show`, which exits
# non-zero for not-found: use resource_absent_or_die.
#   usage: value="$(az_discover "<what>" az ad app list --display-name X --query '[].appId' -o tsv)"
az_discover() {
  local what="$1"; shift
  local out status=0
  # `|| status=$?` keeps set -e from aborting before the status is read.
  out="$("$@")" || status=$?
  if [ "$status" -ne 0 ]; then
    die "discovery failed while checking for ${what} (az exited ${status}) — this is a REAL Azure error (auth / throttling / network), NOT resource-absent. Aborting rather than risk creating a duplicate. Command: $*"
  fi
  printf '%s' "$out"
}

# --------------------------------------------------------------------------
# Discovery that refuses to guess when more than one object matches
# --------------------------------------------------------------------------
# Like az_discover, but display names are not unique in Entra, and taking the
# first match could federate and grant the wrong, or a planted, service
# principal. 0 matches -> "" (absent; the caller then uses the id its create
# returned, never a re-lookup); exactly 1 -> that value; more -> die, naming every
# match. Callers query `[].<field>` (all matches), never `[0]`.
#   usage: value="$(az_discover_unique "<what>" az ad app list --display-name X --query '[].appId' -o tsv)"
az_discover_unique() {
  local what="$1"; shift
  local out count
  out="$(az_discover "$what" "$@")"

  # Normalize: drop blank lines and a literal "null" that `-o tsv` emits for an
  # empty result set, so "absent" is unambiguously the empty string.
  out="$(printf '%s\n' "$out" | grep -v '^[[:space:]]*$' | grep -v '^null$' || true)"

  if [ -z "$out" ]; then
    printf ''            # absent — the caller creates
    return 0
  fi

  count="$(printf '%s\n' "$out" | wc -l | tr -d ' ')"
  if [ "$count" -gt 1 ]; then
    die "AMBIGUOUS: ${count} objects match ${what}. Refusing to guess which one to configure — selecting arbitrarily would attach federated trust and role grants to the wrong principal and still report success. Resolve the duplicates in the tenant, then re-run. Matches:
$(printf '%s\n' "$out" | sed 's/^/    /')"
  fi
  printf '%s' "$out"
}

# Create-vs-skip for an `az ... show` existence check, which exits non-zero both
# for not-found and for a real error:
#   * exit 0                            -> PRESENT: return 1 (caller skips)
#   * exit 3, or a not-found marker     -> ABSENT:  return 0 (caller creates)
#   * any other non-zero                -> die
#   usage: if resource_absent_or_die "storage account X" \
#              az storage account show --name X --resource-group Y -o none; then
#            <create>
#          fi
resource_absent_or_die() {
  local what="$1"; shift
  local out status=0
  # stdout and stderr together, so a not-found marker on stderr is visible.
  out="$("$@" 2>&1)" || status=$?
  if [ "$status" -eq 0 ]; then
    return 1   # present → caller skips create
  fi
  # Not-found is exit 3 or an explicit marker; anything else non-zero is a real
  # error. A here-string, not `printf | grep -q`: under pipefail, grep exiting at
  # its first match can SIGPIPE the writer and turn a match into a failure.
  if [ "$status" -eq 3 ] ||
     grep -qiE 'ResourceNotFound|ContainerNotFound|not[[:space:]_-]?found|does not exist|could not be found|was not found' <<<"$out"; then
    return 0   # genuinely absent → caller creates
  fi
  die "existence check for ${what} failed (az exited ${status}) — this is a REAL Azure error (auth / throttling / network), NOT resource-absent. Refusing to attempt a create that could collide with an existing resource. Command: $*  |  az: ${out}"
}

# Die unless the token is a bare GUID (8-4-4-4-12 hex). Client ids are rendered
# verbatim into the emitted HCL list and the Graph manifest, so a quote, space or
# non-GUID is rejected, naming the value and its source variable.
assert_uuid() {
  local value="$1" source="${2:-value}"
  if ! [[ "$value" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
    die "invalid client/app id '${value}' from ${source}: expected a bare GUID (8-4-4-4-12 hex). Refusing to emit invalid HCL/manifest."
  fi
}

# Render a SPACE-SEPARATED list of values as a VALID HCL list of quoted strings,
# so copy-paste tfvars guidance parses (Terraform rejects bare/unquoted tokens):
#   "id1 id2" -> ["id1", "id2"]      ""  -> []
# Every token is VALIDATED as a bare GUID (assert_uuid) before it is rendered, so
# a malformed id fails loud instead of producing broken HCL. Used for
# functions_auth_allowed_client_app_ids in the emitted dev.tfvars block. The
# optional second arg names the source env var for the failure message.
hcl_string_list() {
  local values="$1" source="${2:-value}" out="" v
  for v in $values; do
    [ -z "$v" ] && continue
    assert_uuid "$v" "$source"
    out="${out:+${out}, }\"${v}\""
  done
  printf '[%s]' "$out"
}

# GitHub Environment name -> Terraform environment (dev / prod). Several GitHub
# Environments map to `dev`: separate trust boundaries over one stack and one
# tfstate-dev container. Federation uses the GitHub name, never this.
tf_env_for() {
  case "$1" in
    development|development-infra-apply) echo "dev" ;;
    production) echo "prod" ;;
    *) echo "$1" ;;
  esac
}
# One container per Terraform environment, as backend-*.hcl name them. The
# container loop iterates STATE_ENVIRONMENTS, not GITHUB_ENVIRONMENTS: folding
# them together would mint containers such as tfstate-development-infra-apply.
state_container_for() { echo "tfstate-$(tf_env_for "$1")"; }

# --------------------------------------------------------------------------
# V1-safety guard (pure string logic, unit-testable without Azure)
# --------------------------------------------------------------------------
# Refuse anything that is not unambiguously a V2 resource: the last defence
# against a name pointing the bootstrap at the V1 shared state account or RG.
# Returns 0 for a V2 name, non-zero with a message otherwise.
assert_v2_name() {
  local kind="$1" value="$2"
  local lc
  lc="$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')"

  case "$lc" in
    *meatgeek-v2-*|meatgeekv2*) : ;;
    *) echo "refusing ${kind} '${value}': not an unambiguous meatgeek-v2 name" >&2; return 1 ;;
  esac

  # Explicitly reject known-legacy V1 identifiers even if 'v2' also appears.
  case "$lc" in
    *meatgeek-shared*|*meatgeekterraformstate*)
      echo "refusing ${kind} '${value}': matches a legacy V1 shared identifier" >&2
      return 1 ;;
  esac
  return 0
}

# --------------------------------------------------------------------------
# Tool preflight: every external binary, checked before the first mutation
# --------------------------------------------------------------------------
# Every missing tool is reported at once. A tool found missing mid-run aborts
# with grants already issued and environments still unprotected. Keep the list in
# step with the commands this script runs.
REQUIRED_TOOLS="az gh jq mktemp awk sed sort tr cut grep wc paste rm head base64"

# The sha1 command, resolved once: `sha1sum` (Linux) or `shasum` (macOS). Both
# give the same digest, which stable_guid relies on so a re-run on either OS
# reuses the same scope id instead of minting a duplicate.
SHA1_CMD="${SHA1_CMD:-}"
resolve_sha1_cmd() {
  if [ -n "${SHA1_CMD:-}" ]; then printf '%s' "$SHA1_CMD"; return 0; fi
  if command -v sha1sum >/dev/null 2>&1; then
    SHA1_CMD="sha1sum"
  elif command -v shasum >/dev/null 2>&1; then
    SHA1_CMD="shasum -a 1"
  else
    return 1
  fi
  printf '%s' "$SHA1_CMD"
}

require_tools() {
  local missing="" t
  for t in $REQUIRED_TOOLS; do
    command -v "$t" >/dev/null 2>&1 || missing="${missing:+${missing} }${t}"
  done
  # sha1: EITHER implementation satisfies the requirement, so it cannot be
  # expressed as a plain name in REQUIRED_TOOLS.
  resolve_sha1_cmd >/dev/null 2>&1 \
    || missing="${missing:+${missing} }sha1sum-or-shasum"
  [ -z "$missing" ] \
    || die "missing required tool(s): ${missing}. Install them and re-run — this check runs BEFORE anything is provisioned, so nothing has been changed. On macOS: 'brew install azure-cli gh jq coreutils' ('shasum' ships with the system and is accepted in place of 'sha1sum')."
  # Authentication, not availability — kept here so the whole precondition set is
  # verified in one place before the first mutation.
  az account show >/dev/null 2>&1 || die "Not authenticated. Run: az login"
}

# --------------------------------------------------------------------------
# The state storage account's resource id: one lookup, asserted non-empty
# --------------------------------------------------------------------------
# Every container-scoped blob-data grant builds its scope from it.
# bootstrap_state_backend runs first, so absence here is an error: die rather than
# skip a grant and report success.
state_account_id() {
  local id status=0
  id="$(az storage account show \
    --name "$STATE_STORAGE_ACCOUNT" --resource-group "$STATE_RG" \
    --query id -o tsv 2>/dev/null)" || status=$?
  if [ "$status" -ne 0 ] || [ -z "$id" ]; then
    die "could not read the state storage account ${STATE_STORAGE_ACCOUNT} in ${STATE_RG} (az exited ${status}). It is created by bootstrap_state_backend, which runs FIRST, so this is a REAL error (auth / throttling / network / wrong subscription), not an account that is merely absent. No blob-data grant has been issued."
  fi
  printf '%s' "$id"
}

# Create-if-absent role assignment: list first (through az_discover), because
# `az role assignment create` fails on an existing assignment and would break
# re-runs.
ensure_role_assignment() {
  local object_id="$1" principal_type="$2" role="$3" scope="$4"
  local existing
  # `|| exit 1`, not a bare assignment: die inside `$( )` exits only the subshell,
  # and a caller that wraps this function in `||` or `if !` turns errexit off here,
  # so an errored or ambiguous discovery would fall through to the create below.
  existing="$(az_discover_unique "existing role assignment (${role} on ${scope})" \
    az role assignment list \
    --assignee "$object_id" \
    --role "$role" \
    --scope "$scope" \
    --query "[].id" -o tsv)" || exit 1
  if [ -n "$existing" ] && [ "$existing" != "null" ]; then
    return 0
  fi
  # The operator-facing diagnosis sits on the create, not on a call site: a failed
  # create here almost always means the signed-in principal cannot grant. Wrapping
  # the whole call in `||` instead would disable the guards above.
  az role assignment create \
    --assignee-object-id "$object_id" \
    --assignee-principal-type "$principal_type" \
    --role "$role" \
    --scope "$scope" \
    -o none \
    || die "failed to grant '${role}' on ${scope} — the signed-in principal likely lacks Owner / User Access Administrator at that scope."
}


# Blob-data RBAC is eventually consistent: poll (bounded, with backoff) until an
# AAD data-plane call succeeds, rather than a fixed sleep. The grant already
# succeeded, so this never hides an authorization error; it dies with a clear
# message if propagation never happens.
wait_for_blob_data_plane() {
  local account="$1" attempt=1 max_attempts=12 delay=5
  while :; do
    if az storage container list --account-name "$account" --auth-mode login -o none 2>/dev/null; then
      ok "Data-plane RBAC effective for --auth-mode login on ${account}"
      return 0
    fi
    if [ "$attempt" -ge "$max_attempts" ]; then
      die "Storage data-plane RBAC did not become effective on ${account} after ${max_attempts} attempts; the operator's Storage Blob Data grant has not propagated — re-run the bootstrap in a few minutes."
    fi
    log "Waiting for data-plane RBAC to propagate on ${account} (attempt ${attempt}/${max_attempts}, ${delay}s)…"
    sleep "$delay"
    attempt=$((attempt+1))
    [ "$delay" -lt 20 ] && delay=$((delay+5))
  done
}

# Object id of the signed-in principal, for the operator's Storage Blob Data
# grant. A service-principal session has no signed-in user and the grant does not
# apply: print SKIP_SP, which the caller logs as by design. A user session whose
# lookup fails (Graph down, token, network) dies, so it never reads as an SP
# session. The principal type is read first, through az_discover, so a failure
# there dies too. Prints SKIP_SP or the bare object id.
operator_state_grant_oid() {
  local ptype oid
  ptype="$(az_discover "signed-in principal type" \
    az account show --query user.type -o tsv)"
  if [ "$ptype" = "servicePrincipal" ]; then
    # (a) SP session — the per-operator Storage Blob Data grant is N/A by design.
    printf 'SKIP_SP'
    return 0
  fi
  # (b) USER session (or any non-SP type): resolve the object id WITHOUT a
  # masking `|| true`. A non-zero exit (Graph/auth/network) fails loud here.
  oid="$(az ad signed-in-user show --query id -o tsv)" \
    || die "could not resolve the signed-in USER's object id via 'az ad signed-in-user show' (Microsoft Graph unreachable / auth/token error / network). Refusing to SILENTLY SKIP the operator's 'Storage Blob Data Contributor' grant on ${STATE_STORAGE_ACCOUNT} — re-authenticate (az login) or retry once Graph is reachable, then re-run the bootstrap."
  # A user session that returns an EMPTY/null id is itself an anomaly (Graph
  # returned success but no id) — treat it as a genuine failure, not a skip.
  if [ -z "$oid" ] || [ "$oid" = "null" ]; then
    die "'az ad signed-in-user show' returned an EMPTY object id for a USER session (Graph/auth anomaly). Refusing to silently skip the operator's 'Storage Blob Data Contributor' grant on ${STATE_STORAGE_ACCOUNT}."
  fi
  printf '%s' "$oid"
}

# ===========================================================================
# The OIDC subject prefix: read from GitHub, then proven against GITHUB_REPO
# ===========================================================================
# GitHub lets a repository customize the `sub` claim, and this one injects the
# numeric owner and repo ids:
#   repo:stevebargelt@4857343/meatgeekv2@1304558512:environment:<env>
# so a hard-coded `repo:<owner>/<repo>` matches no token and every azure/login
# fails AADSTS700213. Reading part of the trust binding from an API is safe only
# because the value is admitted when it names the same owner/repo as GITHUB_REPO,
# and anything else, including a gh failure that is not a clear "no
# customization", dies (ADR 0016).

# Prove a candidate prefix names exactly ${GITHUB_REPO}, or die. A pure function,
# so the trust decision is testable offline.
#
# Accepted shapes, with either @<digits> optional:
#   repo:<owner>/<repo>                     (GitHub's default)
#   repo:<owner>@<digits>/<repo>@<digits>   (this account's id injection)
# The parse splits on the separators and compares the halves with `=`: a regex
# built from GITHUB_REPO would treat `.` as a wildcard, and a contains test would
# accept repo:attacker/meatgeekv2-fork. Extra claim segments die, because this
# script appends :environment:<env> itself.
#   usage: assert_oidc_subject_prefix "<prefix>" "<where it came from>"
assert_oidc_subject_prefix() {
  local prefix="$1" origin="$2"
  local want_owner="${GITHUB_REPO%%/*}" want_repo="${GITHUB_REPO##*/}"
  local rest got_owner got_repo id

  [ -n "$prefix" ] \
    || die "the OIDC subject prefix resolved EMPTY (${origin}). Refusing to compose a federated subject from it — the result would be ':environment:<env>', which matches no token GitHub can mint (or, worse, something unintended)."

  case "$prefix" in
    repo:*/*) ;;
    *) die "the OIDC subject prefix '${prefix}' (${origin}) is not of the form 'repo:<owner>/<repo>'. The subject IS the OIDC trust binding, so an unrecognised shape is refused rather than guessed at. Expected a prefix naming ${GITHUB_REPO}." ;;
  esac

  rest="${prefix#repo:}"
  got_owner="${rest%%/*}"
  got_repo="${rest#*/}"

  # Strip the optional numeric id on either half. `@` followed by anything but
  # digits is an unknown shape, and an unknown shape dies.
  case "$got_owner" in
    *@*) id="${got_owner##*@}"; got_owner="${got_owner%@*}"
         case "$id" in ''|*[!0-9]*)
           die "the OIDC subject prefix '${prefix}' (${origin}) has a non-numeric owner id ('@${id}'). Only GitHub's '@<digits>' owner-id/repo-id injection is recognised; refusing to bind OIDC trust to a prefix shape this script does not understand." ;;
         esac ;;
  esac
  case "$got_repo" in
    *@*) id="${got_repo##*@}"; got_repo="${got_repo%@*}"
         case "$id" in ''|*[!0-9]*)
           die "the OIDC subject prefix '${prefix}' (${origin}) has a non-numeric repo id ('@${id}'). Only GitHub's '@<digits>' owner-id/repo-id injection is recognised; refusing to bind OIDC trust to a prefix shape this script does not understand." ;;
         esac ;;
  esac

  if [ "$got_owner" != "$want_owner" ] || [ "$got_repo" != "$want_repo" ]; then
    die "OIDC TRUST-ROOT MISMATCH: the subject prefix '${prefix}' (${origin}) names '${got_owner}/${got_repo}', but this bootstrap's committed trust root is '${GITHUB_REPO}' (F16). Every identity it provisions — including the dev infra-apply identity that holds Contributor on ${DEV_WORKLOAD_RG} — would be federated to that other repository's workflows. Aborting before anything is provisioned. If the repository genuinely moved, that is a reviewed edit to GITHUB_REPO in a commit, not a value this script accepts from an API."
  fi
}

# Resolve OIDC_SUBJECT_PREFIX from the repository's live sub-claim customization.
# Fail closed: a wrong fallback rewrites live credentials to a subject no token
# carries (ensure_federated_credential reconciles on subject), and an unproven
# prefix re-points trust.
#
# `sub_claim_prefix` is the authority; `use_default` does not veto it. On this
# repository GitHub answers use_default:true together with the custom prefix:
# use_default describes the claim-key list, not the prefix (the observed body is
# in docs/infrastructure/mg23-live-acceptance.md).
#
#   prefix present and non-empty               -> use it
#   no prefix, use_default = true              -> GitHub's default prefix
#   no prefix, use_default = false             -> die: a customization exists
#                                                 but cannot be read
#   an exact 404, after the auth check         -> no customization: default prefix
#   any other status, gh failure or bad body   -> die
#
# `use_immutable_subject` is ignored on purpose. Sets the global, so main() must
# call it unsubshelled.
resolve_oidc_subject_prefix() {
  local raw body err errfile status_line http_code prefix use_default status=0 origin

  # gh must be authenticated first: an expired or mis-scoped token also 404s on a
  # private repository, which would read as "no customization" and write the default
  # subject over the custom one.
  command -v gh >/dev/null 2>&1 \
    || die "the GitHub CLI is required to read this repository's OIDC sub-claim customization, which decides every federated subject (MG-42). Install 'gh' and re-run — nothing has been provisioned."
  gh auth status >/dev/null 2>&1 \
    || die "the GitHub CLI is not authenticated, so this repository's OIDC sub-claim customization cannot be read (MG-42). This is NOT skippable: an unauthenticated gh is indistinguishable from 'no customization configured', and assuming the default prefix would rewrite every federated credential to a subject no GitHub token matches (AADSTS700213). Run 'gh auth login' and re-run — nothing has been provisioned."

  # `-i` makes gh print the response status line before the body: the only
  # authoritative statement of what this request returned. Deciding on gh's stderr
  # text ("HTTP 404") took the destructive fallback on proxy pages and unrelated
  # nested 404s. stderr goes to a file for the abort message only; nothing decides
  # on it.
  errfile="$(mktemp)" || die "could not create a temp file to capture the 'gh api' error output."
  raw="$(gh api -i "repos/${GITHUB_REPO}/actions/oidc/customization/sub" 2>"$errfile")" || status=$?
  err="$(cat "$errfile")"
  rm -f "$errfile"

  # Only line 1 can be the status line, matched anchored with the code ended by a
  # space or end of line, so a body containing "HTTP/2.0 404" or "500 ... (HTTP 404
  # upstream)" cannot pass as a 404. `tr -d '\r'`, not a sed \r class, which BSD
  # sed lacks.
  status_line="$(printf '%s\n' "$raw" | sed -n '1p' | tr -d '\r')"
  http_code="$(printf '%s' "$status_line" | sed -n \
    -e 's|^HTTP/[0-9][0-9.]* \([0-9][0-9][0-9]\)$|\1|p' \
    -e 's|^HTTP/[0-9][0-9.]* \([0-9][0-9][0-9]\) .*$|\1|p')"

  # No parseable status line (DNS failure, a proxy, a gh without -i) says nothing
  # about the repository, so it dies like a 403 or a 5xx.
  [ -n "$http_code" ] \
    || die "could not read an HTTP status line from 'gh api -i repos/${GITHUB_REPO}/actions/oidc/customization/sub' (gh exited ${status}), so this request has NO authoritative status — it cannot be read as 'no customization configured'. Only an exact 404 means that, and this is not one. Guessing the default prefix here would rewrite all three live federated credentials to a subject no GitHub token matches (AADSTS700213). Aborting before anything is provisioned. First line of the response was '${status_line}'; gh said: ${err}"

  if [ "$http_code" = "404" ]; then
    # An exact 404 on this endpoint, after the auth check above, is GitHub's "no
    # customization" answer: the only response read as a fact.
    prefix="repo:${GITHUB_REPO}"
    origin="GitHub reports no sub-claim customization (HTTP 404) — using the default prefix"
    warn "No OIDC sub-claim customization is configured on ${GITHUB_REPO} (HTTP 404); federating GitHub's DEFAULT subject prefix '${prefix}'. If a workflow later fails azure/login with AADSTS700213, the customization was added after this run — re-run the bootstrap."
  elif [ "$http_code" != "200" ] || [ "$status" -ne 0 ]; then
    # Every other status (403, 5xx, rate limit, redirect) and every gh failure
    # is an OUTAGE: it says nothing about the repo's configuration, so
    # proceeding on the default prefix would be a guess that rewrites live trust.
    die "could not read the OIDC sub-claim customization for ${GITHUB_REPO} (HTTP ${http_code}, gh exited ${status}) — this is a REAL GitHub error (auth / permission / throttling / network), NOT 'no customization configured'; only an exact 404 means that. The response decides every federated subject, so guessing the default prefix here could rewrite the live credentials to a subject no token matches (AADSTS700213). Aborting before anything is provisioned. gh said: ${err}"
  else
    # The body is everything after the first blank line (CRs stripped, so a plain
    # /^$/ works in any awk). No separator means an empty body, which dies below
    # rather than reading as "no customization".
    body="$(printf '%s\n' "$raw" | tr -d '\r' | awk 'seen { print; next } /^$/ { seen = 1 }')"
    [ -n "$body" ] \
      || die "the OIDC sub-claim customization endpoint for ${GITHUB_REPO} returned HTTP ${http_code} with an EMPTY body, so the subject prefix cannot be read from it — and an unreadable prefix is not 'no customization configured' (that answer is an exact 404). Aborting rather than guess. Response was: ${raw}"
    # jq, not `--jq`: use_default has to be inspected as well as the prefix, and
    # a malformed body must be a DEATH rather than an empty string that the
    # default-fallback branch would then read as "no customization".
    use_default="$(printf '%s' "$body" | jq -r '(.use_default // false) | tostring')" \
      || die "the OIDC sub-claim customization response for ${GITHUB_REPO} is not parseable JSON, so it cannot be read as 'no customization configured' either. Aborting rather than guess the subject prefix. Response: ${body}"
    prefix="$(printf '%s' "$body" | jq -r '.sub_claim_prefix // ""')" \
      || die "the OIDC sub-claim customization response for ${GITHUB_REPO} is not parseable JSON, so it cannot be read as 'no customization configured' either. Aborting rather than guess the subject prefix. Response: ${body}"
    origin="read from repos/${GITHUB_REPO}/actions/oidc/customization/sub"
    # `// ""` already turns a JSON null into the empty string; the literal "null"
    # test catches the other spelling, a STRING "null" someone configured by hand.
    if [ -n "$prefix" ] && [ "$prefix" != "null" ]; then
      # The authority. use_default is not consulted: see the table above.
      origin="sub_claim_prefix read from repos/${GITHUB_REPO}/actions/oidc/customization/sub (use_default=${use_default}, which describes the claim-KEY list and does not override this prefix)"
    elif [ "$use_default" = "true" ]; then
      # The only "no customization" the 200 path recognises: GitHub says default
      # AND hands back no prefix to contradict it. Both halves are required.
      prefix="repo:${GITHUB_REPO}"
      origin="GitHub reports the default sub claim and returned NO sub_claim_prefix — using the default prefix"
      log "Repository ${GITHUB_REPO} returned no OIDC sub_claim_prefix and reports use_default=true; federated subjects use the default prefix '${prefix}'."
    else
      die "the OIDC sub-claim customization for ${GITHUB_REPO} reports use_default=false — GitHub is stating that this repository DOES customize its sub claim — but the response carries NO readable sub_claim_prefix. That is not 'no customization configured'; it is a customization whose prefix could not be read, which says exactly as much about the subject as a 403 or a 5xx does, and those abort. Falling back to 'repo:${GITHUB_REPO}' here would rewrite all three federated credentials — the development-infra-apply one included — to a subject no GitHub token carries (AADSTS700213), which is the MG-42 outage. Aborting before anything is provisioned. If this repository genuinely uses the default sub claim, the endpoint says so with use_default=true and no prefix, or with an HTTP 404. Response: ${body}"
    fi
  fi

  # THE GATE. Nothing above is trusted until this returns; the value only
  # reaches the global on the other side of it.
  assert_oidc_subject_prefix "$prefix" "$origin"
  OIDC_SUBJECT_PREFIX="$prefix"
  log "OIDC subject prefix: ${OIDC_SUBJECT_PREFIX} (${origin}); every federated subject is composed from this and verified to name ${GITHUB_REPO}"
}

# Compose the federated subject for one GitHub Environment: the one place a
# subject string is built, so no call site can bypass the proven prefix.
# Environment-scoped only; there is no ref-scoped variant. Dies on an unresolved
# prefix or an empty environment.
#   usage: subject="$(federated_environment_subject "$env")" || exit 1
federated_environment_subject() {
  local env="$1"
  [ -n "$OIDC_SUBJECT_PREFIX" ] \
    || die "a federated subject was requested before resolve_oidc_subject_prefix() ran (environment '${env}'). main() must resolve the prefix before any identity is provisioned; composing a subject from an empty prefix would federate ':environment:${env}'."
  [ -n "$env" ] \
    || die "a federated subject was requested for an EMPTY GitHub Environment name; the result would be '${OIDC_SUBJECT_PREFIX}:environment:' and would match nothing (or, worse, something unintended)."
  printf '%s:environment:%s' "$OIDC_SUBJECT_PREFIX" "$env"
}

# Compose one of the zero-role agent-verify identity's two repository-claim
# subjects: the proven prefix, then `ref:refs/heads/main` or `pull_request`. The one place a
# subject that is not environment-scoped is built, and it accepts only those two
# claims, so no other identity can reuse it to gate trust by branch.
#   usage: subject="$(federated_agent_verify_subject "<claim>")" || exit 1
federated_agent_verify_subject() {
  local claim="$1"
  [ -n "$OIDC_SUBJECT_PREFIX" ] \
    || die "an agent-verify subject was requested before resolve_oidc_subject_prefix() ran (claim '${claim}'). main() must resolve the prefix before any identity is provisioned."
  case "$claim" in
    ref:refs/heads/main|pull_request) ;;
    *) die "ENVIRONMENT MAP COLLISION: the agent-verify identity '${AAD_AGENT_VERIFY_APP_NAME}' may federate ONLY '<prefix>:ref:refs/heads/main' and '<prefix>:pull_request', but was asked for '<prefix>:${claim}'. Refusing to compose it: an environment subject would let it stand in for that environment's identity, and any other ref widens who can sign in as it." ;;
  esac
  printf '%s:%s' "$OIDC_SUBJECT_PREFIX" "$claim"
}

# --------------------------------------------------------------------------
# Reconcile a federated credential on SUBJECT, not just name: the subject is the
# trust binding, so a right-named credential with a stale subject trusts the
# wrong thing. Create if absent, no-op if the subject matches, delete and
# recreate if it drifted. One helper for every identity.
# --------------------------------------------------------------------------
ensure_federated_credential() {
  local app_id="$1" cred_name="$2" subject="$3" description="$4"
  local fc_params existing_subject
  fc_params="$(cat <<JSON
{
  "name": "${cred_name}",
  "issuer": "${OIDC_ISSUER}",
  "subject": "${subject}",
  "audiences": ["${OIDC_AUDIENCE}"],
  "description": "${description}"
}
JSON
)"
  existing_subject="$(az_discover "federated credential '${cred_name}' on app ${app_id}" \
    az ad app federated-credential list --id "$app_id" \
    --query "[?name=='${cred_name}'].subject | [0]" -o tsv)"
  if [ -z "$existing_subject" ] || [ "$existing_subject" = "null" ]; then
    log "Creating federated credential: ${cred_name} -> ${subject}"
    az ad app federated-credential create --id "$app_id" --parameters "$fc_params" -o none
    ok "Federated credential created: ${cred_name}"
  elif [ "$existing_subject" = "$subject" ]; then
    ok "Federated credential already exists (subject matches): ${cred_name} (${subject})"
  else
    log "Reconciling federated credential subject: ${cred_name} (${existing_subject} -> ${subject})"
    az ad app federated-credential delete --id "$app_id" \
      --federated-credential-id "$cred_name" -o none
    az ad app federated-credential create --id "$app_id" --parameters "$fc_params" -o none
    ok "Federated credential subject reconciled: ${cred_name} -> ${subject}"
  fi
}

# --------------------------------------------------------------------------
# Delete every federated credential on an app that is not in the expected set
# --------------------------------------------------------------------------
# ensure_federated_credential only reconciles credentials it knows by name, so an
# identity bootstrapped under an earlier map would keep its old trust (for
# example on `development`). Trust is revoked by deleting the credential, not by
# no longer mentioning it.
#
#   usage: prune_unexpected_federated_credentials <app_id> <keep_name>...
prune_unexpected_federated_credentials() {
  local app_id="$1"; shift
  local keep=" $* " existing name
  existing="$(az_discover "federated credentials on app ${app_id}" \
    az ad app federated-credential list --id "$app_id" --query "[].name" -o tsv)"
  for name in $existing; do
    [ -z "$name" ] && continue
    case "$keep" in
      *" $name "*) continue ;;
    esac
    warn "Deleting UNEXPECTED federated credential '${name}' on app ${app_id} — it is not in this identity's expected set (${*}). A credential nobody expects is a trust path nobody reviews."
    az ad app federated-credential delete --id "$app_id" \
      --federated-credential-id "$name" -o none \
      || die "failed to delete the unexpected federated credential '${name}' on app ${app_id}; the identity would keep an unreviewed OIDC trust path. Remove it manually before continuing."
    ok "Unexpected federated credential deleted: ${name}"
  done
}

# ===========================================================================
# The apply and recovery-approval GitHub Environments: created, then verified
# ===========================================================================
# GitHub auto-creates a referenced environment with no protection rules, so an
# environment nobody created is a gate that reads like one in the YAML and stops
# nothing. Both are created here and their protection verified;
# DEV_TF_BACKEND_READY must not be set until both report PROTECTED
# (docs/infrastructure/mg23-live-acceptance.md).
#
#   development-infra-apply            automatic reconciliation: main-only branch
#                                      policy and NO required reviewer. A stray
#                                      reviewer would silently stop
#                                      reconciliation, so its absence is checked.
#   development-infra-apply-recovery   the workflow_dispatch recovery path:
#                                      main-only and required reviewers.
#
# These are GitHub resources, so this uses gh. When gh is missing or
# unauthenticated the status stays UNVERIFIED and the final summary prints a
# blocking banner with the commands to run; it is never a silent skip.
APPLY_ENV_STATUS="UNVERIFIED"
RECOVERY_ENV_STATUS="UNVERIFIED"

# --------------------------------------------------------------------------
# The blocking pre-activation gate
# --------------------------------------------------------------------------
# A failure, with a non-zero return, before main() prints its success line, so
# "bootstrap exited 0" means activation may proceed (CODING_STANDARDS.md "Every
# check can fail"). Callers must propagate the status. The Azure work is
# idempotent and already done when this runs: the response to a failure is to fix
# the GitHub-side protection (usually `gh auth login`) and re-run.
assert_environments_protected() {
  # BOTH statuses gate activation. Reporting only one would let the other ship
  # unprotected behind a green summary.
  if [ "$APPLY_ENV_STATUS" != "PROTECTED" ] || [ "$RECOVERY_ENV_STATUS" != "PROTECTED" ]; then
    printf '\033[0;31m❌ %s\033[0m\n' "BLOCKING PRE-ACTIVATION CHECK NOT SATISFIED — '${INFRA_APPLY_ENVIRONMENT}' is ${APPLY_ENV_STATUS} and '${RECOVERY_APPROVAL_ENVIRONMENT}' is ${RECOVERY_ENV_STATUS}. BOTH must report PROTECTED before DEV_TF_BACKEND_READY is set true: the apply environment needs a main-only branch policy and NO required reviewer (automatic reconciliation), the recovery environment needs a main-only branch policy AND a non-empty required_reviewers rule. See docs/infrastructure/mg23-live-acceptance.md." >&2
    return 1
  fi
  return 0
}

# Print the manual procedure for one environment. Also used as the failure
# message, so the operator always ends up with a runnable next step rather than a
# diagnosis. $1=env name, $2=yes|no (does it need a required reviewer)
deployment_environment_manual_procedure() {
  local env="$1" want_reviewer="$2"
  if [ "$want_reviewer" = "yes" ]; then
    cat <<PROCEDURE
  # 1. Create/patch the environment WITH a required reviewer (prevent_self_review
  #    is false so a solo maintainer can approve their own recovery run):
  REVIEWER_ID=\$(gh api /user --jq .id)
  gh api --method PUT "repos/${GITHUB_REPO}/environments/${env}" \\
    --input - <<'JSON'
  {"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true},
   "prevent_self_review": false, "reviewers": [{"type": "User", "id": REVIEWER_ID}]}
JSON
PROCEDURE
  else
    cat <<PROCEDURE
  # 1. Create/patch the environment with NO required reviewer (the automatic
  #    reconciliation path must not wait on a human):
  gh api --method PUT "repos/${GITHUB_REPO}/environments/${env}" \\
    --input - <<'JSON'
  {"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
JSON
PROCEDURE
  fi
  cat <<PROCEDURE
  # 2. Restrict deployments to main ONLY:
  gh api --method POST "repos/${GITHUB_REPO}/environments/${env}/deployment-branch-policies" \\
    -f name=main
  # 3. VERIFY (this is the blocking check). Expect EXACTLY ONE policy named main:
  gh api "repos/${GITHUB_REPO}/environments/${env}/deployment-branch-policies" \\
    --jq '.branch_policies[].name'
  # 4. VERIFY the reviewer rule is $( [ "$want_reviewer" = "yes" ] && echo "PRESENT and non-empty" || echo "ABSENT" ):
  gh api "repos/${GITHUB_REPO}/environments/${env}" \\
    --jq '[.protection_rules[]? | select(.type=="required_reviewers")] | length'
PROCEDURE
}

# Count reviewers on an environment. Echoes an integer, or "error".
environment_reviewer_count() {
  local env="$1" n
  n="$(gh api "repos/${GITHUB_REPO}/environments/${env}" \
    --jq '[.protection_rules[]? | select(.type=="required_reviewers") | .reviewers[]?] | length' \
    2>/dev/null)" || { echo "error"; return 0; }
  case "$n" in
    ''|null) echo "error" ;;
    *)       echo "$n" ;;
  esac
}

# Echo the environment's custom deployment-branch-policy names, one per line.
environment_branch_policies() {
  local env="$1"
  gh api "repos/${GITHUB_REPO}/environments/${env}/deployment-branch-policies" \
    --jq '.branch_policies[]?.name' 2>/dev/null || true
}

# --------------------------------------------------------------------------
# Create and verify one deployment environment.
#   usage: ensure_deployment_environment <env-name> <yes|no require_reviewer>
# --------------------------------------------------------------------------
# Sets the matching *_ENV_STATUS to PROTECTED | UNPROTECTED | UNVERIFIED. A
# successful PUT is not evidence: every property is read back before PROTECTED
# is recorded.
ensure_deployment_environment() {
  local env="$1" want_reviewer="$2"
  local reviewer_id body policies policy_count reviewers status_var

  case "$env" in
    "$INFRA_APPLY_ENVIRONMENT")       status_var="APPLY_ENV_STATUS" ;;
    "$RECOVERY_APPROVAL_ENVIRONMENT") status_var="RECOVERY_ENV_STATUS" ;;
    *) die "ensure_deployment_environment called with an unmanaged environment '${env}'" ;;
  esac

  log "── GitHub Environment '${env}' (required reviewer: ${want_reviewer})"

  if ! command -v gh >/dev/null 2>&1 || ! gh auth status >/dev/null 2>&1; then
    eval "${status_var}=UNVERIFIED"
    warn "The GitHub CLI is unavailable or unauthenticated, so '${env}' could NOT be created or verified. This is NOT a pass — GitHub auto-creates an UNPROTECTED environment on first workflow reference. Run this before setting DEV_TF_BACKEND_READY=true:"
    deployment_environment_manual_procedure "$env" "$want_reviewer"
    return 0
  fi

  # custom_branch_policies=true lets deployments be pinned to main below.
  # protected_branches=false: "protected branches" would follow whichever branches
  # are protected, not main alone.
  if [ "$want_reviewer" = "yes" ]; then
    # Reuse the reviewer resolution verbatim, including its die-on-empty
    # behaviour: an approval environment with no reviewer approves everything.
    if [ -n "$RECOVERY_APPROVAL_REVIEWER_LOGIN" ]; then
      reviewer_id="$(gh api "/users/${RECOVERY_APPROVAL_REVIEWER_LOGIN}" --jq .id 2>/dev/null)" \
        || die "could not resolve the GitHub user '${RECOVERY_APPROVAL_REVIEWER_LOGIN}' named in RECOVERY_APPROVAL_REVIEWER_LOGIN. Refusing to create '${env}' with no reviewer — an environment with no required reviewer is an approval gate that approves everything."
    else
      reviewer_id="$(gh api /user --jq .id 2>/dev/null)" \
        || die "could not resolve the authenticated GitHub user id. Refusing to create '${env}' with no reviewer — an environment with no required reviewer is an approval gate that approves everything."
    fi
    if [ -z "$reviewer_id" ] || [ "$reviewer_id" = "null" ]; then
      die "resolved an EMPTY GitHub reviewer id for '${env}'. Refusing to create an approval environment with no required reviewer."
    fi
    # prevent_self_review=false: this repo has one maintainer, and a gate nobody
    # can satisfy is a gate that gets deleted. The reviewer's value here is the
    # deliberate pause plus the audit record, not two-person control.
    body="$(printf '{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}, "prevent_self_review": false, "reviewers": [{"type": "User", "id": %s}]}' "$reviewer_id")"
  else
    body='{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}'
  fi

  # PUT is create-or-update and idempotent: it both creates the environment on a
  # first run and REPAIRS one GitHub already auto-created without protection —
  # the dangerous state this function exists for.
  printf '%s' "$body" \
    | gh api --method PUT "repos/${GITHUB_REPO}/environments/${env}" --input - >/dev/null \
    || die "failed to create/update the GitHub Environment '${env}'. Do NOT set DEV_TF_BACKEND_READY=true."

  # Pin deployments to main. POSTing an existing policy name errors, so create it
  # only when no `main` policy exists. The list is captured and searched with a
  # here-string: under pipefail, `| grep -q` can SIGPIPE the writer and read a match
  # as "no policy". A failed read counts as "no main policy".
  policies="$(environment_branch_policies "$env")" || policies=""
  if ! grep -qx 'main' <<<"$policies"; then
    log "Restricting '${env}' deployments to main"
    gh api --method POST \
      "repos/${GITHUB_REPO}/environments/${env}/deployment-branch-policies" \
      -f name=main >/dev/null \
      || die "failed to add the main-only deployment branch policy to '${env}'. Without it the environment would accept a deployment from ANY branch, which for the apply environment means an arbitrary branch could reach Contributor on ${DEV_WORKLOAD_RG}."
  fi

  # --- VERIFY by read-back. A PUT that returned 200 proves nothing. ----------
  policies="$(environment_branch_policies "$env")"
  policy_count="$(printf '%s\n' "$policies" | grep -c '[^[:space:]]' || true)"
  if [ "$policy_count" != "1" ] || ! grep -qx 'main' <<<"$policies"; then
    eval "${status_var}=UNPROTECTED"
    die "'${env}' does NOT have EXACTLY ONE deployment branch policy named 'main' (found ${policy_count}: $(printf '%s' "$policies" | tr '\n' ' ')). Do NOT set DEV_TF_BACKEND_READY=true until it does:
$(deployment_environment_manual_procedure "$env" "$want_reviewer")"
  fi

  reviewers="$(environment_reviewer_count "$env")"
  if [ "$reviewers" = "error" ]; then
    eval "${status_var}=UNVERIFIED"
    warn "Could not read the protection rules of '${env}' back. NOT a pass."
    deployment_environment_manual_procedure "$env" "$want_reviewer"
    return 0
  fi

  if [ "$want_reviewer" = "yes" ]; then
    if [ "$reviewers" -gt 0 ] 2>/dev/null; then
      eval "${status_var}=PROTECTED"
      ok "'${env}': main-only branch policy + ${reviewers} required reviewer(s) (verified live)"
    else
      eval "${status_var}=UNPROTECTED"
      die "'${env}' does NOT report a required-reviewer protection rule after configuration. The recovery path's approval gate would be a NO-OP. Do NOT set DEV_TF_BACKEND_READY=true until this reports a non-empty required_reviewers rule:
$(deployment_environment_manual_procedure "$env" "$want_reviewer")"
    fi
  else
    # THE NEGATIVE CHECK. A reviewer here does not make things safer — it stops
    # automatic reconciliation dead while the workflow still claims to be
    # automatic.
    if [ "$reviewers" -eq 0 ] 2>/dev/null; then
      eval "${status_var}=PROTECTED"
      ok "'${env}': main-only branch policy, NO required reviewer (verified live — automatic reconciliation is unblocked)"
    else
      eval "${status_var}=UNPROTECTED"
      die "'${env}' reports ${reviewers} required reviewer(s), but the AUTOMATIC reconciliation path must have NONE. Every merge to main would queue for a human while infra-apply-dev.yml still reads as automatic, so reconciliation would silently stop. Remove the reviewer rule from '${env}' (the RECOVERY environment '${RECOVERY_APPROVAL_ENVIRONMENT}' is where the human gate belongs)."
    fi
  fi
}

# --------------------------------------------------------------------------
# Normalize an ABAC condition for comparison only, never for authoring
# --------------------------------------------------------------------------
# Azure returns the condition it stored, not the bytes sent: whitespace differs
# and identifiers and GUIDs are case-insensitive. A raw compare would reconcile
# the grant on every run.
normalize_condition() {
  printf '%s' "$1" | tr '\n\t' '  ' | tr -s ' ' | sed -e 's/^ //' -e 's/ $//' \
    | tr '[:upper:]' '[:lower:]'
}

# --------------------------------------------------------------------------
# Idempotent conditioned role assignment, reconciled on the CONDITION
# --------------------------------------------------------------------------
# Deciding idempotence from (assignee, role, scope) alone would freeze the first
# condition ever written: add a role to the allowlist, re-run, and the live
# condition still allowlists the old set until an apply dies mid-run with
# AuthorizationFailed. So the live condition is read back, normalized, compared
# and reconciled on mismatch (CODING_STANDARDS.md "Concurrent and duplicate
# writes"; ADR 0017).
#
# Reconciliation is an in-place `az role assignment update`, never
# delete+create, so the grant is never absent and never unconditioned, and there
# is no delete+create fallback on failure: the live grant keeps its stale
# condition (still fail-closed) and bootstrap exits non-zero.
#
# In-place update does not make this safe under an in-flight apply: narrowing a
# condition mid-apply denies a role write just as a delete would. Run bootstrap
# only when no infra-apply-dev run is queued or running
# (docs/infrastructure/mg23-live-acceptance.md).
ensure_conditioned_role_assignment() {
  local object_id="$1" principal_type="$2" role="$3" scope="$4" condition="$5"
  local existing_id existing_condition existing_json updated_json assignment_file verify_condition
  local created_id attempt max_attempts delay

  [ -n "$condition" ] || die "refusing to create an UNCONDITIONED '${role}' assignment on ${scope} — a conditioned grant with an empty condition is a full RBAC-administrator grant."

  # `|| exit 1` on every discovery here, as in ensure_role_assignment, and it
  # matters more: this mints the RBAC-administrator grant. Without it an errored or
  # ambiguous discovery falls through to the create and issues a second
  # conditioned assignment.
  existing_id="$(az_discover_unique "existing role assignment (${role} on ${scope})" \
    az role assignment list \
    --assignee "$object_id" \
    --role "$role" \
    --scope "$scope" \
    --query "[].id" -o tsv)" || exit 1

  if [ -z "$existing_id" ] || [ "$existing_id" = "null" ]; then
    log "Creating CONDITIONED role assignment: ${role} on ${scope}"
    az role assignment create \
      --assignee-object-id "$object_id" \
      --assignee-principal-type "$principal_type" \
      --role "$role" \
      --scope "$scope" \
      --condition "$condition" \
      --condition-version "2.0" \
      -o none \
      || die "failed to create the CONDITIONED '${role}' assignment on ${scope}."

    # Verify the create landed with the condition sent: a 2xx says ARM accepted the
    # request, and a create stored without its condition is an unconditioned RBAC
    # administrator at RG scope. The `[].id` read also proves the uniqueness the
    # `[0].condition` read below relies on, which was never proven on this branch.
    # Bounded retry for absence only (create-then-read is eventually consistent); a
    # condition that differs fails at once. Bounds are overridable only for tests.
    attempt=1
    max_attempts="${COND_READBACK_ATTEMPTS:-5}"
    delay="${COND_READBACK_DELAY:-3}"
    while :; do
      # `|| exit 1`: an ambiguous read-back must fail as AMBIGUOUS, not be retried
      # until the budget runs out under a generic message.
      created_id="$(az_discover_unique "created role assignment (${role} on ${scope})" \
        az role assignment list \
        --assignee "$object_id" \
        --role "$role" \
        --scope "$scope" \
        --query "[].id" -o tsv)" || exit 1
      # A single-value read through az_discover, never az_discover_unique: the
      # condition spans several lines, which the line-counting uniqueness guard would
      # read as several objects. `|| exit 1` still aborts on a real az error; an empty
      # answer is propagation lag, which the retry covers.
      verify_condition="$(az_discover "post-create condition on ${role} @ ${scope}" \
        az role assignment list \
        --assignee "$object_id" \
        --role "$role" \
        --scope "$scope" \
        --query "[0].condition" -o tsv)" || exit 1
      if [ -n "$created_id" ] && [ -n "$(normalize_condition "$verify_condition")" ]; then
        break
      fi
      if [ "$attempt" -ge "$max_attempts" ]; then
        die "created the '${role}' assignment on ${scope} but could not read it back with a condition after ${max_attempts} attempts. The grant may be live WITHOUT the ABAC condition — i.e. an UNCONDITIONED RBAC-administrator grant at that scope. Treat it as UNVERIFIED and do NOT activate the apply loop: inspect it with 'az role assignment list' for assignee ${object_id}, role '${role}', scope '${scope}', then re-run this bootstrap."
      fi
      attempt=$((attempt + 1))
      sleep "$delay"
    done

    # Normalized compare, as in the reconcile path below.
    if [ "$(normalize_condition "$verify_condition")" != "$(normalize_condition "$condition")" ]; then
      die "the '${role}' assignment on ${scope} was created but the condition read back afterwards DIFFERS from the one this bootstrap authored. The grant is live carrying a condition this bootstrap did not author — treat it as UNVERIFIED and do not activate the apply loop against it. Inspect the live condition with 'az role assignment list' for assignee ${object_id}, role '${role}', scope '${scope}', then re-run this bootstrap."
    fi

    ok "Conditioned ${role} granted on ${scope} and VERIFIED by read-back"
    return 0
  fi

  # The condition of that one assignment, as a single value through az_discover,
  # not az_discover_unique: a multi-line condition would read as N matches and every
  # re-run would die AMBIGUOUS. Uniqueness is already proven by the `[].id` read
  # above, so `[0]` is that assignment. `|| exit 1`, so a real az error never
  # collapses to "" and sends a blind update.
  existing_condition="$(az_discover "live condition on ${role} @ ${scope}" \
    az role assignment list \
    --assignee "$object_id" \
    --role "$role" \
    --scope "$scope" \
    --query "[0].condition" -o tsv)" || exit 1

  if [ "$(normalize_condition "$existing_condition")" = "$(normalize_condition "$condition")" ]; then
    ok "Conditioned ${role} already correct on ${scope} (live condition matches)"
    return 0
  fi

  log "Reconciling the ABAC condition on ${role} @ ${scope} IN PLACE (live condition differs from the allowlist-derived one)"

  # require_tools already checks jq before anything is provisioned. This repeats it
  # where the policy applies: without jq there is no safe in-place update, and
  # bootstrap refuses rather than fall back to delete+create.
  command -v jq >/dev/null 2>&1 \
    || die "jq is required to reconcile the ABAC condition on '${role}' @ ${scope} in place. Install jq and re-run. Refusing to fall back to delete+create: that momentarily strips the grant, and an automatic apply running in that window fails mid-write with a partially-applied stack."

  # Re-read the same assignment as one JSON object: uniqueness is proven above, so
  # `[0]` is that assignment; az_discover, not _unique, for one document.
  existing_json="$(az_discover "live role assignment object (${role} @ ${scope})" \
    az role assignment list \
    --assignee "$object_id" \
    --role "$role" \
    --scope "$scope" \
    --query "[0]" -o json)" || exit 1
  [ -n "$existing_json" ] && [ "$existing_json" != "null" ] \
    || die "could not read back the live '${role}' assignment on ${scope} as an object; refusing to reconcile blind."

  # Change ONLY the condition and its version. Everything else — id, name,
  # principalId, roleDefinitionId, scope — is carried through verbatim, so the
  # PUT cannot silently re-point the grant at a different principal or role.
  updated_json="$(printf '%s' "$existing_json" \
    | jq --arg cond "$condition" '.condition = $cond | .conditionVersion = "2.0"')" \
    || die "failed to build the updated role-assignment document for '${role}' on ${scope}; nothing was changed."

  # A temp FILE, not an inline argument: the condition is a multi-line
  # expression full of quotes and braces, and `@file` hands az the bytes
  # directly instead of routing them through another layer of shell quoting.
  assignment_file="$(mktemp)" || die "could not create a temporary file for the role-assignment update."
  printf '%s' "$updated_json" > "$assignment_file" \
    || { rm -f "$assignment_file"; die "could not write the role-assignment update document."; }
  if ! az role assignment update --role-assignment "@${assignment_file}" -o none; then
    rm -f "$assignment_file"
    die "failed to update the ABAC condition on '${role}' @ ${scope} IN PLACE. NOTHING WAS DELETED — the identity still holds its grant with the PREVIOUS condition, which still constrains role writes to the previously-allowlisted set (so an apply needing a newly-allowlisted role fails closed rather than being handed an unconditioned grant). Fix the cause and re-run; do NOT work around this by deleting the assignment by hand while an automatic apply may be in flight."
  fi
  rm -f "$assignment_file"

  # Verify the update took: a 2xx says ARM accepted the PUT, not that the new
  # condition is enforced, and an unverified "reconciled" over a stale condition is
  # the frozen-condition failure again. Read the live condition back (single value,
  # as above; `|| exit 1` on a real az error) with the create path's
  # COND_READBACK_* retry: write-then-read is eventually consistent, so only a
  # mismatch that outlasts the budget fails.
  attempt=1
  max_attempts="${COND_READBACK_ATTEMPTS:-5}"
  delay="${COND_READBACK_DELAY:-3}"
  while :; do
    verify_condition="$(az_discover "post-update condition on ${role} @ ${scope}" \
      az role assignment list \
      --assignee "$object_id" \
      --role "$role" \
      --scope "$scope" \
      --query "[0].condition" -o tsv)" || exit 1

    # Normalized compare, as in the drift check above.
    if [ "$(normalize_condition "$verify_condition")" = "$(normalize_condition "$condition")" ]; then
      break
    fi

    if [ "$attempt" -ge "$max_attempts" ]; then
      die "the ABAC condition on '${role}' @ ${scope} did NOT take: ARM accepted the in-place update but the condition read back afterwards still differs from the intended one after ${max_attempts} attempts. The grant is live with a condition this bootstrap did not author — treat it as UNVERIFIED and do not activate the apply loop against it. NOTHING WAS DELETED. Inspect the live condition by hand with 'az role assignment list' for assignee ${object_id}, role '${role}', scope '${scope}', then re-run this bootstrap."
    fi
    attempt=$((attempt + 1))
    sleep "$delay"
  done

  ok "ABAC condition reconciled IN PLACE on ${role} @ ${scope} and VERIFIED by read-back (no no-grant window)"
}

# --------------------------------------------------------------------------
# The Terraform-managed role allowlist: read, never inlined
# --------------------------------------------------------------------------
# tf-managed-role-allowlist.tsv is the one list. This script builds the ABAC
# condition from it and scripts/tf-static-checks.sh CHECK 13 diffs it against
# every `role_definition_name` in the graph; a second list here would leave the
# check guarding a list this script does not use.
allowlist_role_names() {
  [ -f "$ROLE_ALLOWLIST_FILE" ] \
    || die "role allowlist not found: ${ROLE_ALLOWLIST_FILE}. It is the single source of truth for the apply identity's ABAC condition; refusing to author a condition without it (an empty allowlist would deny every Terraform-managed role grant and break every apply)."
  awk -F'\t' '$0 !~ /^#/ && NF >= 2 && $1 != "" { print $1 }' "$ROLE_ALLOWLIST_FILE"
}

# The GUID column as COMMITTED (may be the literal PENDING before the first run).
allowlist_committed_guid() {
  awk -F'\t' -v role="$1" '$0 !~ /^#/ && NF >= 2 && $1 == role { print $2; exit }' \
    "$ROLE_ALLOWLIST_FILE"
}

# --------------------------------------------------------------------------
# Resolve every allowlisted role's definition GUID live, fail-closed
# --------------------------------------------------------------------------
# The ABAC condition matches GUIDs, not names, so they are resolved from the
# tenant on every run, never remembered. Emits `role<TAB>guid` on stdout; logs go
# to stderr.
resolve_allowlist_role_guids() {
  local names role live committed out=""
  names="$(allowlist_role_names)"
  # A here-string, not `allowlist_role_names | while`: in a pipeline the loop is a
  # subshell, and a die there would let the caller continue with a partial
  # allowlist.
  while IFS= read -r role; do
    [ -z "$role" ] && continue
    live="$(az_discover_unique "role definition '${role}'" \
      az role definition list --name "$role" --query "[].name" -o tsv)"
    if [ -z "$live" ] || [ "$live" = "null" ]; then
      die "could not resolve a role-definition id for '${role}' in this tenant. The allowlist names a role Azure does not know here; the ABAC condition would silently omit it and every Terraform grant of that role would fail mid-apply."
    fi
    committed="$(allowlist_committed_guid "$role")"
    if [ -n "$committed" ] && [ "$committed" != "PENDING" ] \
       && [ "$(printf '%s' "$committed" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "$live" | tr '[:upper:]' '[:lower:]')" ]; then
      die "role-definition GUID MISMATCH for '${role}': committed '${committed}' but this tenant resolves '${live}'. Refusing to guess which is authoritative — a wrong GUID authors a condition that does not mean what it reads. Investigate, then update ${ROLE_ALLOWLIST_FILE}."
    fi
    out="${out}${role}	${live}"$'\n'
    printf 'resolved role definition: %s -> %s\n' "$role" "$live" >&2
  done <<< "$names"
  printf '%s' "$out"
}

# --------------------------------------------------------------------------
# The ABAC condition on the apply identity's RBAC-administrator grant (ADR 0017)
# --------------------------------------------------------------------------
# Two clauses, condition version 2.0:
#   WRITE   @Request: the role granted is allowlisted AND the grantee is a
#           ServicePrincipal, so the identity cannot grant Owner, Contributor or
#           User Access Administrator to itself or anyone.
#   DELETE  @Resource: the role revoked is allowlisted. Without it, deletes are
#           unconstrained at RG scope: the identity could revoke the Function
#           App's role assignments, or its own, and take dev down.
# No `!(Exists ...) OR ...` tolerance on any attribute: omitting the attribute
# would satisfy the clause. If the provider does not send principalType, set
# `principal_type = "ServicePrincipal"` on every azurerm_role_assignment instead.
# Whether GuidEquals matches a full roleDefinitionId path is blocking check B3
# in docs/infrastructure/mg23-live-acceptance.md; if not, it fails shut.
build_rbac_admin_condition() {
  local resolved="$1" guids
  guids="$(printf '%s\n' "$resolved" \
    | awk -F'\t' 'NF >= 2 && $2 != "" { printf "%s%s", sep, $2; sep=", " }')"
  [ -n "$guids" ] \
    || die "the resolved role allowlist is EMPTY — refusing to author an RBAC-administrator condition with no allowlisted roles (it would deny every Terraform role grant, breaking every apply)."
  cat <<CONDITION
(
 (
  !(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})
 )
 OR
 (
  @Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals{${guids}}
  AND
  @Request[Microsoft.Authorization/roleAssignments:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase{'ServicePrincipal'}
 )
)
AND
(
 (
  !(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})
 )
 OR
 (
  @Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals{${guids}}
 )
)
CONDITION
}

# --------------------------------------------------------------------------
# 1. Durable remote-state storage + per-env containers (create-if-absent)
# --------------------------------------------------------------------------
bootstrap_state_backend() {
  local sub_id
  sub_id="$(az account show --query id -o tsv)"
  log "Subscription: ${sub_id}"

  # Derived from the subscription id, never overridden, so bootstrap, the
  # backend-*.hcl init and the workflows resolve the same name.
  STATE_STORAGE_ACCOUNT="$(state_account_name "$sub_id")" \
    || die "could not derive the state-account name from the subscription id"
  log "State storage account (subscription-derived): ${STATE_STORAGE_ACCOUNT}"

  assert_v2_name "resource group"   "$STATE_RG"              || die "state RG failed V2 guard"
  assert_v2_name "storage account"  "$STATE_STORAGE_ACCOUNT" || die "state storage failed V2 guard"

  log "State RG: ${STATE_RG}"
  # `az group create` is idempotent.
  az group create \
    --name "$STATE_RG" \
    --location "$STATE_LOCATION" \
    --tags Project="MeatGeek V2" ManagedBy="bootstrap.sh" Purpose="terraform-remote-state" \
    -o none
  ok "Resource group ready: ${STATE_RG}"

  # resource_absent_or_die: not-found creates, a real error dies. Never a bare
  # `if az ... show`, which treats every non-zero as absence.
  if resource_absent_or_die "storage account ${STATE_STORAGE_ACCOUNT}" \
      az storage account show --name "$STATE_STORAGE_ACCOUNT" --resource-group "$STATE_RG" -o none; then
    log "Creating state storage account: ${STATE_STORAGE_ACCOUNT}"
    # Hardened for a state store: TLS1.2 floor, no public blob access,
    # HTTPS-only, key-based & AAD auth both usable by the backend.
    az storage account create \
      --name "$STATE_STORAGE_ACCOUNT" \
      --resource-group "$STATE_RG" \
      --location "$STATE_LOCATION" \
      --sku Standard_LRS \
      --kind StorageV2 \
      --min-tls-version TLS1_2 \
      --allow-blob-public-access false \
      --https-only true \
      --tags Project="MeatGeek V2" ManagedBy="bootstrap.sh" Purpose="terraform-remote-state" \
      -o none
    ok "Storage account created: ${STATE_STORAGE_ACCOUNT}"
  else
    ok "Storage account already exists: ${STATE_STORAGE_ACCOUNT}"
  fi

  # State-file protection: blob versioning + soft delete so a bad apply/lock
  # can be recovered. Idempotent.
  az storage account blob-service-properties update \
    --account-name "$STATE_STORAGE_ACCOUNT" \
    --resource-group "$STATE_RG" \
    --enable-versioning true \
    --enable-delete-retention true \
    --delete-retention-days 30 \
    -o none
  ok "Blob versioning + 30-day soft delete enabled on ${STATE_STORAGE_ACCOUNT}"

  # Per-environment containers (create-if-absent), so state access is RBAC-scoped
  # per environment. The container calls use `--auth-mode login`, never the account
  # key on argv (visible in process listings): the operator gets a Storage Blob Data
  # role below instead, and no account key is fetched.
  local operator_oid state_sa_id
  # SKIP_SP for a service-principal session; the object id, or a loud death, for a
  # user session (see operator_state_grant_oid).
  operator_oid="$(operator_state_grant_oid)"
  state_sa_id="$(state_account_id)"
  if [ "$operator_oid" = "SKIP_SP" ]; then
    # A service-principal session: the per-operator grant does not apply, by design.
    # Whatever principal runs `terraform init` against this backend must already hold
    # a Storage Blob Data role on the state account.
    log "Signed-in principal is a SERVICE PRINCIPAL — skipping the per-operator 'Storage Blob Data Contributor' grant on ${STATE_STORAGE_ACCOUNT} (not applicable to an SP session; by design, not a failure)."
  else
    # A user session: Storage Blob Data Contributor on the state account, so
    # `--auth-mode login` can create and list containers. A bare call on purpose:
    # `|| die` or `if !` around it would turn errexit off inside
    # ensure_role_assignment, whose create carries the diagnosis.
    ensure_role_assignment "$operator_oid" User "Storage Blob Data Contributor" "$state_sa_id"
    ok "Storage Blob Data Contributor granted to the operator on ${STATE_STORAGE_ACCOUNT}"
    # Wait (bounded poll, not a blind sleep) for the just-granted data-plane role
    # to become effective before the first `--auth-mode login` container call.
    wait_for_blob_data_plane "$STATE_STORAGE_ACCOUNT"
  fi

  # STATE_ENVIRONMENTS, not GITHUB_ENVIRONMENTS: one container per Terraform
  # environment. The other GitHub Environments federate trust; they own no state.
  local env container
  for env in $STATE_ENVIRONMENTS; do
    container="$(state_container_for "$env")"
    # resource_absent_or_die: a genuine ContainerNotFound creates, a real error dies.
    if resource_absent_or_die "state container ${container}" \
        az storage container show \
        --name "$container" \
        --account-name "$STATE_STORAGE_ACCOUNT" \
        --auth-mode login -o none; then
      az storage container create \
        --name "$container" \
        --account-name "$STATE_STORAGE_ACCOUNT" \
        --auth-mode login \
        -o none
      ok "State container created: ${container}"
    else
      ok "State container already exists: ${container}"
    fi
  done
}

# --------------------------------------------------------------------------
# 2. Per-environment OIDC plan/read identities (create-if-absent)
#    One AAD app + SP per environment: Reader, plus that environment's state
#    container only. They never publish code (see bootstrap_deploy_identity).
# --------------------------------------------------------------------------
bootstrap_oidc_identity() {
  local sub_id tenant_id state_sa_id
  sub_id="$(az account show --query id -o tsv)"
  tenant_id="$(az account show --query tenantId -o tsv)"
  # Asserted non-empty (see state_account_id): the account exists by now, so a
  # failure is a real error, not a reason to skip the grant.
  state_sa_id="$(state_account_id)"

  # PLAN_IDENTITY_ENVIRONMENTS, not GITHUB_ENVIRONMENTS: one environment, one
  # identity. Today that is `production` alone; the dev environments belong to the
  # app-deploy and infra-apply identities.
  local env tfenv app_name app_id sp_id cred_name subject container container_scope
  local state_role
  for env in $PLAN_IDENTITY_ENVIRONMENTS; do
    tfenv="$(tf_env_for "$env")"
    app_name="${AAD_APP_NAME}-${tfenv}"
    container="$(state_container_for "$env")"
    # Write-capable: infra-deploy-prod.yml runs a locked plan, and taking the blob
    # lease needs blob write.
    state_role="Storage Blob Data Contributor"

    log "── Environment '${env}' (tf: ${tfenv}) — PLAN/READ identity ${app_name}"

    # AAD application PER ENVIRONMENT (create-if-absent, keyed by display name).
    # Discovery distinguishes absent (empty, exit 0 → create) from a real error.
    app_id="$(az_discover_unique "AAD application '${app_name}'" \
      az ad app list --display-name "$app_name" --query '[].appId' -o tsv)"
    if [ -z "$app_id" ] || [ "$app_id" = "null" ]; then
      log "Creating AAD application: ${app_name}"
      app_id="$(az ad app create --display-name "$app_name" --query appId -o tsv)" \
        || die "failed to create the AAD application '${app_name}' for the ${env} plan/read identity — check tenant app-registration permissions."
      ok "AAD application created: ${app_id}"
    else
      ok "AAD application already exists: ${app_id}"
    fi

    # Service principal (create-if-absent), with no secret: federation is the only
    # credential. `sp list --filter`, not `sp show`, so absent is empty with exit 0.
    sp_id="$(az_discover_unique "service principal for app ${app_id}" \
      az ad sp list --filter "appId eq '${app_id}'" --query '[].id' -o tsv)"
    if [ -z "$sp_id" ] || [ "$sp_id" = "null" ]; then
      log "Creating service principal for ${app_id}"
      sp_id="$(az ad sp create --id "$app_id" --query id -o tsv)" \
        || die "failed to create the service principal for the ${env} plan/read identity (${app_id}) — check you may create service principals in the tenant."
      ok "Service principal created: ${sp_id}"
    else
      ok "Service principal already exists: ${sp_id}"
    fi

    # One federated credential per environment, subject
    # `<proven prefix>:environment:<env>` (federated_environment_subject). `|| exit 1`:
    # that helper reports a bad prefix or environment by dying in the subshell.
    cred_name="github-${env}"
    subject="$(federated_environment_subject "$env")" || exit 1
    # Reconcile on subject, not just name (see ensure_federated_credential).
    ensure_federated_credential "$app_id" "$cred_name" "$subject" \
      "GitHub Actions OIDC for the '${env}' environment of ${GITHUB_REPO}"
    # This identity trusts exactly one environment: drop any older credential, such
    # as one on `development`, which now belongs to the app-deploy identity.
    prune_unexpected_federated_credentials "$app_id" "$cred_name"

    # Reader at subscription scope, so `terraform plan` can read live state. It cannot
    # change infrastructure, so an accidental apply fails closed.
    log "Assigning ${CI_PLAN_ROLE} (plan/read-only) at subscription scope for ${env}"
    ensure_role_assignment "$sp_id" ServicePrincipal "$CI_PLAN_ROLE" "/subscriptions/${sub_id}"
    ok "${CI_PLAN_ROLE} granted to the ${env} CI identity (no write/apply role)"

    # Data-plane access to this environment's state container only, not the whole
    # account and not the other environment's container.
    container_scope="${state_sa_id}/blobServices/default/containers/${container}"
    ensure_role_assignment "$sp_id" ServicePrincipal "$state_role" "$container_scope"
    ok "${state_role} granted on container ${container} ONLY"

    # Emit the coordinates the operator wires into the matching GitHub Environment.
    # They are identifiers, not secrets: OIDC issues short-lived tokens at run time.
    cat <<SUMMARY

────────────────────────────────────────────────────────────────────
GitHub Environment '${env}' — PLAN/READ identity. Add these as *Environment*
variables (NO client secret exists or is needed):

  AZURE_CLIENT_ID        = ${app_id}
  AZURE_TENANT_ID        = ${tenant_id}
  AZURE_SUBSCRIPTION_ID  = ${sub_id}

  Federated subject: ${subject}
  State container:   ${container} (this env's isolated tfstate)
  CI role: ${CI_PLAN_ROLE} (plan/read-only) + ${state_role}
           on container ${container} ONLY. This identity can NEVER apply.
           The dev CI-run apply is the SEPARATE infra-apply identity
           (AZURE_INFRA_APPLY_CLIENT_ID, MG-23); publishing app code is the
           SEPARATE deployment identity (AZURE_APP_DEPLOY_CLIENT_ID). Prod
           infra remains plan-only until MG-25 activates it.
  NOTE: this environment's plan is LOCKED, so its identity keeps a
           write-capable blob-data role on state. It is NOT PR-reachable
           (workflow_dispatch behind the environment's protection rules).
           Narrowing it belongs with MG-25, where that workflow changes.
────────────────────────────────────────────────────────────────────
SUMMARY
  done
}

# --------------------------------------------------------------------------
# Deterministic GUID (8-4-4-4-12) derived from a seed via sha1, so a re-run
# reuses the same delegated-permission scope id instead of minting a duplicate.
# --------------------------------------------------------------------------
stable_guid() {
  local h cmd
  # `sha1sum` (Linux) or `shasum -a 1` (macOS): the same digest either way.
  # require_tools already found one; this keeps the function honest when the tests
  # source and call it directly.
  cmd="$(resolve_sha1_cmd)" \
    || die "no sha1 implementation found (need 'sha1sum' or 'shasum') — cannot derive the stable scope GUID."
  # shellcheck disable=SC2086  # $cmd is a resolved command + flags, split intentionally.
  h="$(printf '%s' "$1" | $cmd | cut -c1-32)"
  printf '%s-%s-%s-%s-%s\n' "${h:0:8}" "${h:8:4}" "${h:12:4}" "${h:16:4}" "${h:20:12}"
}

# --------------------------------------------------------------------------
# 3. dev app-deploy identity (create-if-absent)
#    Publishes the dev Function App only: Website Contributor on that app (granted
#    by Terraform) + Storage Blob Data Reader on the dev state container. Emitted
#    as AZURE_APP_DEPLOY_CLIENT_ID. This script creates no prod app-deploy identity.
# --------------------------------------------------------------------------
bootstrap_deploy_identity() {
  local sub_id tenant_id state_sa_id
  sub_id="$(az account show --query id -o tsv)"
  tenant_id="$(az account show --query tenantId -o tsv)"
  # Fail-loud, non-empty-asserted — see state_account_id.
  state_sa_id="$(state_account_id)"

  # Dev only. The bare `development` GitHub Environment belongs to this identity
  # alone.
  local env="$APP_DEPLOY_ENVIRONMENT" tfenv
  tfenv="$(tf_env_for "$env")"
  local app_name="${AAD_DEPLOY_APP_NAME}-${tfenv}"
  local container app_id sp_id cred_name subject container_scope
  container="$(state_container_for "$env")"

  log "── dev APP-DEPLOYMENT identity ${app_name} (publish-only, separate SP)"

  app_id="$(az_discover_unique "AAD application '${app_name}'" \
    az ad app list --display-name "$app_name" --query '[].appId' -o tsv)"
  if [ -z "$app_id" ] || [ "$app_id" = "null" ]; then
    log "Creating AAD application: ${app_name}"
    app_id="$(az ad app create --display-name "$app_name" --query appId -o tsv)" \
      || die "failed to create the AAD application '${app_name}' for the dev app-deployment identity — check tenant app-registration permissions."
    ok "AAD application created: ${app_id}"
  else
    ok "AAD application already exists: ${app_id}"
  fi

  # Service principal (create-if-absent), no secret. `sp list --filter`, not
  # `sp show`, so absent is empty with exit 0.
  sp_id="$(az_discover_unique "service principal for app ${app_id}" \
    az ad sp list --filter "appId eq '${app_id}'" --query '[].id' -o tsv)"
  if [ -z "$sp_id" ] || [ "$sp_id" = "null" ]; then
    log "Creating service principal for ${app_id}"
    sp_id="$(az ad sp create --id "$app_id" --query id -o tsv)" \
      || die "failed to create the service principal for the dev app-deployment identity (${app_id}) — check you may create service principals in the tenant."
    ok "Service principal created: ${sp_id}"
  else
    ok "Service principal already exists: ${sp_id}"
  fi

  # Federate `development`, this identity's environment alone, so the privilege a
  # job gets is decided by the environment it declares and that environment's
  # protection rules, not by the client id it passes.
  cred_name="github-appdeploy-${env}"
  # Subject built from the LIVE sub-claim prefix (MG-42), not a literal; `|| exit 1`
  # so a die inside the command substitution cannot be swallowed.
  subject="$(federated_environment_subject "$env")" || exit 1
  # Reconcile on subject, not just name (see ensure_federated_credential).
  ensure_federated_credential "$app_id" "$cred_name" "$subject" \
    "GitHub Actions OIDC (app-deploy) for the '${env}' environment of ${GITHUB_REPO}"
  prune_unexpected_federated_credentials "$app_id" "$cred_name"

  # The publish role (${DEPLOY_APP_ROLE}, Website Contributor on the dev Function
  # App) is granted by Terraform in the apply that creates the app
  # (azurerm_role_assignment "functions_app_deploy_publisher", guarded by
  # var.app_deploy_principal_object_id), not here: the app does not exist before the
  # apply, and a CLI grant afterwards would collide with Terraform's. Bootstrap
  # emits this SP's object id ($sp_id) for dev.tfvars instead.

  # State read for publish (resolve outputs) — READER, not Contributor, on the
  # dev container ONLY. The deploy identity must never write state.
  container_scope="${state_sa_id}/blobServices/default/containers/${container}"
  ensure_role_assignment "$sp_id" ServicePrincipal "Storage Blob Data Reader" "$container_scope"
  ok "Storage Blob Data Reader granted on container ${container} ONLY (read-only)"

  cat <<SUMMARY

────────────────────────────────────────────────────────────────────
dev APP-DEPLOYMENT identity — separate SP, publish-only.

  1) Add as an *Environment* variable on the GitHub 'development' environment
     (NO client secret exists or is needed):

       AZURE_APP_DEPLOY_CLIENT_ID = ${app_id}
       (AZURE_TENANT_ID / AZURE_SUBSCRIPTION_ID are shared with the plan identity)

  2) Set this SP OBJECT ID in environments/dev.tfvars BEFORE the apply so
     Terraform grants '${DEPLOY_APP_ROLE}' scoped to the Function App alone in
     the SAME apply that creates it (then \`func publish\` works immediately):

       AZURE_APP_DEPLOY_PRINCIPAL_OBJECT_ID = ${sp_id}
       # → app_deploy_principal_object_id = "${sp_id}"

  Federated subject: ${subject}
  Role: ${DEPLOY_APP_ROLE} on the dev Function App ONLY (Terraform-managed via
        app_deploy_principal_object_id) + Storage Blob Data Reader on
        ${container} ONLY (granted above). This identity publishes code; it
        cannot plan/mutate other infra and cannot write state.
  MG-25 GAP: the PROD app-deployment identity + its publish role are NOT
             created here — they are provisioned under MG-25 (prod activation).
────────────────────────────────────────────────────────────────────
SUMMARY
}

# --------------------------------------------------------------------------
# 3a. dev acceptance peer identity (create-if-absent)
#     A second caller of the dev API, for the live proof that a User who does
#     not own the simulated device receives nothing from it over SignalR.
#       WHO    One federated credential on the app-deploy identity's subject
#              (<prefix>:environment:development): the one exception
#              assert_federated_environment_map allows (see
#              ACCEPTANCE_PEER_ENVIRONMENT).
#       WHAT   No Azure role at any scope. The dev API admits it because its
#              appId is in the Easy Auth allowed client applications (dev.tfvars).
#       HOW    OIDC only; no secret.
#     Zero roles is enforced, not assumed: every run lists the SP's role
#     assignments and dies on any, and this function never grants one (a test
#     checks that).
# --------------------------------------------------------------------------
bootstrap_acceptance_peer_identity() {
  local env="$ACCEPTANCE_PEER_ENVIRONMENT"
  local app_name="$AAD_ACCEPTANCE_PEER_APP_NAME"
  local app_id sp_id roles cred_name subject

  # main() already ran assert_federated_environment_map; this holds even when the
  # function is called on its own.
  [ -n "$env" ] && [ "$env" = "$APP_DEPLOY_ENVIRONMENT" ] \
    || die "the acceptance peer may federate ONLY '${APP_DEPLOY_ENVIRONMENT}' (the app-deploy environment), but ACCEPTANCE_PEER_ENVIRONMENT is '${env}'. Refusing to mint a federated credential anywhere else."

  log "── dev ACCEPTANCE PEER identity ${app_name} (zero Azure roles, second caller for HAR-55)"

  app_id="$(az_discover_unique "AAD application '${app_name}'" \
    az ad app list --display-name "$app_name" --query '[].appId' -o tsv)" || exit 1
  if [ -z "$app_id" ] || [ "$app_id" = "null" ]; then
    log "Creating AAD application: ${app_name}"
    app_id="$(az ad app create --display-name "$app_name" --query appId -o tsv)" \
      || die "failed to create the AAD application '${app_name}' for the dev acceptance peer — check tenant app-registration permissions."
    ok "AAD application created: ${app_id}"
  else
    ok "AAD application already exists: ${app_id}"
  fi

  # Service principal (create-if-absent). NO password/secret.
  sp_id="$(az_discover_unique "service principal for app ${app_id}" \
    az ad sp list --filter "appId eq '${app_id}'" --query '[].id' -o tsv)" || exit 1
  if [ -z "$sp_id" ] || [ "$sp_id" = "null" ]; then
    log "Creating service principal for ${app_id}"
    sp_id="$(az ad sp create --id "$app_id" --query id -o tsv)" \
      || die "failed to create the service principal for the dev acceptance peer (${app_id}) — check you may create service principals in the tenant."
    ok "Service principal created: ${sp_id}"
  else
    ok "Service principal already exists: ${sp_id}"
  fi

  # Zero roles, checked before the credential is reconciled, so a peer that picked
  # up a role gains no fresh trust path. az_discover, not _unique: any count above
  # zero fails, and a real Azure error dies.
  roles="$(az_discover "role assignments held by the acceptance peer ${sp_id}" \
    az role assignment list --assignee "$sp_id" --all \
    --query '[].[roleDefinitionName, scope]' -o tsv)" || exit 1
  roles="$(printf '%s\n' "$roles" | grep -v '^[[:space:]]*$' | grep -v '^null$' || true)"
  if [ -n "$roles" ]; then
    die "the dev acceptance peer ${app_name} (SP ${sp_id}) holds Azure role assignments. This identity must hold NONE: it shares the '${env}' OIDC subject with the app-deploy identity, and that is safe only while switching to it can never ADD privilege. Remove every assignment below, then re-run. If its federated credential already exists, it is a live path into these roles until they are removed.
$(printf '%s\n' "$roles" | sed 's/^/    /')"
  fi
  ok "Acceptance peer holds no Azure role assignments (verified across the subscription)"

  cred_name="github-acceptance-peer-${env}"
  # Subject built from the LIVE sub-claim prefix (MG-42), never a literal.
  subject="$(federated_environment_subject "$env")" || exit 1
  ensure_federated_credential "$app_id" "$cred_name" "$subject" \
    "GitHub Actions OIDC (zero-role acceptance peer) for the '${env}' environment of ${GITHUB_REPO}"
  prune_unexpected_federated_credentials "$app_id" "$cred_name"

  cat <<SUMMARY

────────────────────────────────────────────────────────────────────
dev ACCEPTANCE PEER identity — separate SP, ZERO Azure roles (HAR-61).

  1) Add as an *Environment* variable on the GitHub '${env}' environment
     (NO client secret exists or is needed):

       AZURE_ACCEPTANCE_PEER_CLIENT_ID = ${app_id}

  2) Add the SAME id to the dev Easy Auth allow-list in
     environments/dev.tfvars, so the dev API accepts this caller:

       # → functions_auth_allowed_client_app_ids gains "${app_id}"

  Both are done in a follow-up issue after this run, not by bootstrap.

  Federated subject: ${subject} (shared with the app-deploy identity;
                     the one exception the environment map allows)
  Roles: NONE, verified on this run. Re-running bootstrap re-verifies it and
         fails if any role has been added.
────────────────────────────────────────────────────────────────────
SUMMARY
}

# Set a REPOSITORY variable (not an environment one) only if it differs.
# Identifiers, not secrets, so the value may be an argument.
#   usage: ensure_repository_variable <name> <value>
ensure_repository_variable() {
  local name="$1" value="$2" listing current
  listing="$(gh variable list --repo "$GITHUB_REPO")" \
    || die "could not list the repository variables of ${GITHUB_REPO}."
  current="$(printf '%s\n' "$listing" | awk -F'\t' -v n="$name" '$1 == n { print $2 }')"
  if [ "$current" = "$value" ]; then
    ok "GitHub repository variable ${name} already = ${value}"
    return 0
  fi
  gh variable set "$name" --repo "$GITHUB_REPO" --body "$value" >/dev/null \
    || die "failed to set the GitHub repository variable ${name} on ${GITHUB_REPO}."
  ok "GitHub repository variable ${name} = ${value}"
}

# The credential name for one agent-verify claim. Dies on any other claim, like
# federated_agent_verify_subject.
agent_verify_credential_name() {
  case "$1" in
    ref:refs/heads/main) echo "github-agent-verify-main" ;;
    pull_request) echo "github-agent-verify-pull-request" ;;
    *) die "ENVIRONMENT MAP COLLISION: '${1}' is not one of the agent-verify identity's two claims (ref:refs/heads/main, pull_request)." ;;
  esac
}

# --------------------------------------------------------------------------
# 3a'. dev agent-verify identity (create-if-absent)
#     The caller pipeline agents (agent.yml runs) sign in as to drive the real
#     app against the dev API with the verify-meatgeek skill. Its own identity
#     keeps agent-made Devices and Cooks apart from acceptance's and the owner's.
#       WHO    Two federated credentials, on the repository's own claims:
#              <prefix>:ref:refs/heads/main and <prefix>:pull_request. Never an
#              environment subject (see AGENT_VERIFY_CLAIMS).
#       WHAT   No Azure role at any scope, no Graph permission. The dev API
#              admits it once its appId is in the Easy Auth allowed client
#              applications (dev.tfvars, a follow-up).
#       HOW    OIDC only; no secret.
#     Zero roles is enforced like the acceptance peer's: every run lists the SP's
#     role assignments and dies on any, before any credential is reconciled.
# --------------------------------------------------------------------------
bootstrap_agent_verify_identity() {
  local app_name="$AAD_AGENT_VERIFY_APP_NAME"
  local app_id sp_id roles claim cred_name subject cred_names="" subjects=""
  local tenant_id api_app_id scope

  # main() already ran assert_federated_environment_map; this holds even when the
  # function is called on its own.
  assert_agent_verify_claims

  log "── dev AGENT-VERIFY identity ${app_name} (zero Azure roles, the pipeline agents' dev API caller)"

  # The token's tenant and audience, resolved before anything is created. The
  # scope is the dev API's App ID URI (api://<appId>, as
  # bootstrap_dev_api_registration writes it) plus /.default, so this step runs
  # after that one in main().
  tenant_id="$(az account show --query tenantId -o tsv)" \
    || die "could not read the tenant id of the signed-in az account."
  assert_uuid "$tenant_id" "the tenant id"
  api_app_id="$(require_dev_api_app_id)" || exit 1
  scope="api://${api_app_id}/.default"

  app_id="$(az_discover_unique "AAD application '${app_name}'" \
    az ad app list --display-name "$app_name" --query '[].appId' -o tsv)" || exit 1
  if [ -z "$app_id" ] || [ "$app_id" = "null" ]; then
    log "Creating AAD application: ${app_name}"
    app_id="$(az ad app create --display-name "$app_name" --query appId -o tsv)" \
      || die "failed to create the AAD application '${app_name}' for the dev agent-verify identity — check tenant app-registration permissions."
    ok "AAD application created: ${app_id}"
  else
    ok "AAD application already exists: ${app_id}"
  fi

  # Service principal (create-if-absent). NO password/secret.
  sp_id="$(az_discover_unique "service principal for app ${app_id}" \
    az ad sp list --filter "appId eq '${app_id}'" --query '[].id' -o tsv)" || exit 1
  if [ -z "$sp_id" ] || [ "$sp_id" = "null" ]; then
    log "Creating service principal for ${app_id}"
    sp_id="$(az ad sp create --id "$app_id" --query id -o tsv)" \
      || die "failed to create the service principal for the dev agent-verify identity (${app_id}) — check you may create service principals in the tenant."
    ok "Service principal created: ${sp_id}"
  else
    ok "Service principal already exists: ${sp_id}"
  fi

  # Zero roles, checked before the credentials are reconciled, so an identity that
  # picked up a role gains no fresh trust path. A failed listing dies (az_discover).
  roles="$(az_discover "role assignments held by the agent-verify identity ${sp_id}" \
    az role assignment list --assignee "$sp_id" --all \
    --query '[].[roleDefinitionName, scope]' -o tsv)" || exit 1
  roles="$(printf '%s\n' "$roles" | grep -v '^[[:space:]]*$' | grep -v '^null$' || true)"
  if [ -n "$roles" ]; then
    die "ENVIRONMENT MAP COLLISION: the dev agent-verify identity ${app_name} (SP ${sp_id}) holds Azure role assignments. This identity must hold NONE: any workflow on main and any pull request can sign in as it, so a role here is that role for every pull request. Remove every assignment below, then re-run. If its federated credentials already exist, they are a live path into these roles until they are removed.
$(printf '%s\n' "$roles" | sed 's/^/    /')"
  fi
  ok "Agent-verify identity holds no Azure role assignments (verified across the subscription)"

  for claim in $AGENT_VERIFY_CLAIMS; do
    cred_name="$(agent_verify_credential_name "$claim")" || exit 1
    # Subject built from the LIVE sub-claim prefix (MG-42), never a literal.
    subject="$(federated_agent_verify_subject "$claim")" || exit 1
    ensure_federated_credential "$app_id" "$cred_name" "$subject" \
      "GitHub Actions OIDC (zero-role agent-verify) for ${claim} of ${GITHUB_REPO}"
    cred_names="${cred_names} ${cred_name}"
    subjects="${subjects}
                      ${subject}"
  done
  # shellcheck disable=SC2086  # the credential names are split on purpose.
  prune_unexpected_federated_credentials "$app_id" $cred_names

  ensure_repository_variable "$AGENT_VERIFY_VARIABLE" "$app_id"
  ensure_repository_variable "$AGENT_VERIFY_TENANT_VARIABLE" "$tenant_id"
  ensure_repository_variable "$AGENT_VERIFY_SCOPE_VARIABLE" "$scope"

  cat <<SUMMARY

────────────────────────────────────────────────────────────────────
dev AGENT-VERIFY identity — separate SP, ZERO Azure roles, no Graph permission.

  Set on this run, as REPOSITORY variables (agent runs have no environment;
  NO client secret exists or is needed):

       ${AGENT_VERIFY_VARIABLE} = ${app_id}
       ${AGENT_VERIFY_TENANT_VARIABLE} = ${tenant_id}
       ${AGENT_VERIFY_SCOPE_VARIABLE} = ${scope}

  FOLLOW-UP (a pull request, not bootstrap): add the SAME id to the dev Easy Auth
  allow-list in apps/infrastructure/environments/dev.tfvars, so the dev API
  accepts this caller:

       # → functions_auth_allowed_client_app_ids gains "${app_id}"

  Federated subjects (the only two):${subjects}
  Roles: NONE, verified on this run. Re-running bootstrap re-verifies it and
         fails if any role has been added.
────────────────────────────────────────────────────────────────────
SUMMARY
}

# --------------------------------------------------------------------------
# 3b. dev infra-apply identity (create-if-absent)
#     What infra-apply-dev.yml assumes to apply dev after a green merge: the only
#     identity here that can write infrastructure, bounded on every axis (ADR 0017):
#       WHERE  Contributor on meatgeek-v2-dev-rg only; nothing at subscription
#              scope.
#       WHAT   RBAC Administrator on the same RG, with an ABAC condition that
#              allowlists the Terraform-managed roles and ServicePrincipal
#              grantees, on write and delete (build_rbac_admin_condition).
#       STATE  Storage Blob Data Contributor on the tfstate-dev container only.
#       WHO    One federated credential: <prefix>:environment:development-infra-apply.
#       HOW    OIDC only; no secret.
#     Threat-model preconditions (F18): no Graph permission (it cannot mint a
#     second identity), no subscription scope (so the operator registers resource
#     providers), and the state account in its own resource group. A change that
#     breaks any of them INVALIDATES this threat model. Accepted residuals (F4,
#     F6, F17) are in docs/infrastructure/mg23-live-acceptance.md.
# --------------------------------------------------------------------------
bootstrap_infra_apply_identity() {
  local sub_id tenant_id state_sa_id
  sub_id="$(az account show --query id -o tsv)"
  tenant_id="$(az account show --query tenantId -o tsv)"
  state_sa_id="$(state_account_id)"

  # The blast radius is a literal, checked by the V1-safety guard before any grant:
  # a mistyped RG here is a Contributor grant on the wrong resource group.
  assert_v2_name "resource group" "$DEV_WORKLOAD_RG" \
    || die "the dev workload resource group failed the V2 guard; refusing to grant ${INFRA_APPLY_ROLE} anywhere"

  local env="$INFRA_APPLY_ENVIRONMENT" tfenv
  tfenv="$(tf_env_for "$env")"
  local app_name="${AAD_INFRA_APPLY_APP_NAME}-${tfenv}"
  local container app_id sp_id cred_name subject container_scope rg_scope
  local resolved condition
  container="$(state_container_for "$env")"
  rg_scope="/subscriptions/${sub_id}/resourceGroups/${DEV_WORKLOAD_RG}"

  log "── dev INFRA-APPLY identity ${app_name} (MG-23 automated dev GitOps reconciliation)"

  app_id="$(az_discover_unique "AAD application '${app_name}'" \
    az ad app list --display-name "$app_name" --query '[].appId' -o tsv)"
  if [ -z "$app_id" ] || [ "$app_id" = "null" ]; then
    log "Creating AAD application: ${app_name}"
    app_id="$(az ad app create --display-name "$app_name" --query appId -o tsv)" \
      || die "failed to create the AAD application '${app_name}' for the dev infra-apply identity — check tenant app-registration permissions."
    ok "AAD application created: ${app_id}"
  else
    ok "AAD application already exists: ${app_id}"
  fi

  # Service principal (create-if-absent), no secret. `sp list --filter`, not
  # `sp show`, so absent is empty with exit 0.
  sp_id="$(az_discover_unique "service principal for app ${app_id}" \
    az ad sp list --filter "appId eq '${app_id}'" --query '[].id' -o tsv)"
  if [ -z "$sp_id" ] || [ "$sp_id" = "null" ]; then
    log "Creating service principal for ${app_id}"
    sp_id="$(az ad sp create --id "$app_id" --query id -o tsv)" \
      || die "failed to create the service principal for the dev infra-apply identity (${app_id}) — check you may create service principals in the tenant."
    ok "Service principal created: ${sp_id}"
  else
    ok "Service principal already exists: ${sp_id}"
  fi

  # One federated credential, one subject, nothing else on this app: the
  # environment's main-only branch policy decides which refs can mint a token, and
  # another credential would be a trust path outside it.
  cred_name="github-infra-apply-${env}"
  # From the proven live prefix, never a literal: a literal subject here would be
  # "reconciled" back onto this credential on every re-run and break the dev apply
  # loop. `|| exit 1` so a die cannot be swallowed.
  subject="$(federated_environment_subject "$env")" || exit 1
  ensure_federated_credential "$app_id" "$cred_name" "$subject" \
    "GitHub Actions OIDC (dev infra apply, MG-23) for the '${env}' environment of ${GITHUB_REPO}"
  prune_unexpected_federated_credentials "$app_id" "$cred_name"

  # WHERE: Contributor on the dev workload RG and nowhere else. Contributor cannot
  # grant RBAC, hence the conditioned RBAC-administrator grant below rather than
  # User Access Administrator.
  log "Assigning ${INFRA_APPLY_ROLE} scoped ONLY to ${DEV_WORKLOAD_RG} (no subscription scope)"
  ensure_role_assignment "$sp_id" ServicePrincipal "$INFRA_APPLY_ROLE" "$rg_scope"
  ok "${INFRA_APPLY_ROLE} granted on ${DEV_WORKLOAD_RG} ONLY"

  # WHAT: the conditioned RBAC-administrator grant, its condition built from the
  # allowlist file with live-resolved GUIDs.
  resolved="$(resolve_allowlist_role_guids)" \
    || die "could not resolve the Terraform-managed role allowlist; refusing to author an RBAC-administrator condition from an incomplete list."
  condition="$(build_rbac_admin_condition "$resolved")"
  log "Assigning CONDITIONED ${INFRA_APPLY_RBAC_ROLE} scoped ONLY to ${DEV_WORKLOAD_RG}"
  ensure_conditioned_role_assignment "$sp_id" ServicePrincipal \
    "$INFRA_APPLY_RBAC_ROLE" "$rg_scope" "$condition"

  # STATE: the dev container ONLY — the same per-env isolation every other
  # identity here gets. Contributor (not Reader) because an apply WRITES state.
  container_scope="${state_sa_id}/blobServices/default/containers/${container}"
  ensure_role_assignment "$sp_id" ServicePrincipal "Storage Blob Data Contributor" "$container_scope"
  ok "Storage Blob Data Contributor granted on container ${container} ONLY"

  cat <<SUMMARY

────────────────────────────────────────────────────────────────────
dev INFRA-APPLY identity (MG-23) — CI-run automated dev GitOps reconciliation.

  Add as an *Environment* variable on the GitHub '${env}' environment
  (NO client secret exists or is needed):

    AZURE_INFRA_APPLY_CLIENT_ID = ${app_id}
    (AZURE_TENANT_ID / AZURE_SUBSCRIPTION_ID are shared with the other identities)

  Federated subject: ${subject}
  This client id is DISTINCT from AZURE_CLIENT_ID (the read-only plan identity)
  and AZURE_APP_DEPLOY_CLIENT_ID (the publish identity). Do not cross-wire them.

  Grants — the complete set, nothing else:
    ${INFRA_APPLY_ROLE} on /resourceGroups/${DEV_WORKLOAD_RG}
    ${INFRA_APPLY_RBAC_ROLE} on /resourceGroups/${DEV_WORKLOAD_RG}, CONDITIONED
      to the allowlist in $(basename "$ROLE_ALLOWLIST_FILE") (write AND delete)
    Storage Blob Data Contributor on container ${container} ONLY
  No subscription-wide role. No Microsoft Graph permission. No client secret.

  ⚠ BLOCKING PRE-ACTIVATION CHECKS — the ABAC condition above encodes three
    facts about Azure that have NOT been verified live. Verify each BEFORE you
    set DEV_TF_BACKEND_READY=true; do not assume either outcome. Both branches
    of each are designed in docs/infrastructure/mg23-live-acceptance.md
    (B1/B2/B3), together with the T1-T7 live acceptance tests:

      B1  Does the azurerm provider send principalType in the roleAssignments
          request body? If it does NOT, the PrincipalType clause fails SHUT
          against every apply. Remedy: the explicit principal_type on every
          azurerm_role_assignment in the graph — NEVER an attribute-existence
          tolerance clause, which is a one-field bypass (a caller that simply
          omits principalType would then satisfy the clause unconditionally).
      B2  Does Azure validate a caller-declared principalType against the
          directory, or is "SP/MI-only" decorative? (Acceptance test T3.)
      B3  Does GuidEquals match when the provider sends a full ARM
          roleDefinitionId PATH rather than a bare GUID? If not, the condition
          fails shut — loudly, which is the correct direction.

  ⚠ Run the T1-T7 acceptance tests AS THIS SERVICE PRINCIPAL, via TERRAFORM (not
    via 'az'): the az CLI always sends principalType, which false-greens B1.

  This bootstrap creates the identity. It does NOT set DEV_TF_BACKEND_READY and
  runs no apply — activation is a separate, gated operator step.
────────────────────────────────────────────────────────────────────
SUMMARY
}

# The dev API's access_as_user scope id. Derived, never stored: the API step
# defines the scope under this id and the web step references the same id, so
# both compute it from the API's appId.
dev_api_scope_id() {
  stable_guid "meatgeek-v2-dev-api-${DEV_API_SCOPE_NAME}-$1"
}

# --------------------------------------------------------------------------
# Pre-authorize client app ids on the dev API's scope, merging.
#   usage: ensure_api_preauthorized <api-appId> <scope-id> <client-appId>...
# --------------------------------------------------------------------------
# The API step and the web step both write api.preAuthorizedApplications, and
# Graph replaces the whole array on PATCH. So this reads what is there, adds each
# id (or the scope to its existing entry), and PATCHes only on a change
# (CODING_STANDARDS.md "Shared data: concurrent writes, every page"). It never removes an
# entry: dropping a caller is a deliberate manual edit.
ensure_api_preauthorized() {
  local api_app_id="$1" scope_id="$2"; shift 2
  local existing merged cid status=0
  for cid in "$@"; do assert_uuid "$cid" "a pre-authorized client id"; done

  # `show`, not a list: the app exists (the caller just created or found it),
  # so any non-zero exit is a real error and must not read as "no entries".
  existing="$(az ad app show --id "$api_app_id" \
    --query 'api.preAuthorizedApplications' -o json)" || status=$?
  [ "$status" -eq 0 ] \
    || die "could not read api.preAuthorizedApplications on the dev API (${api_app_id}) (az exited ${status}). Refusing to PATCH blind: a replacing write could drop a caller that is already pre-authorized."
  case "$existing" in ""|null) existing="[]" ;; esac

  merged="$(printf '%s' "$existing" | jq -c --arg scope "$scope_id" '
    reduce $ARGS.positional[] as $id (.;
      if any(.[]; (.appId | ascii_downcase) == ($id | ascii_downcase))
      then map(if (.appId | ascii_downcase) == ($id | ascii_downcase)
               then .delegatedPermissionIds = (((.delegatedPermissionIds // []) + [$scope]) | unique)
               else . end)
      else . + [{appId: $id, delegatedPermissionIds: [$scope]}]
      end)' --args "$@")" \
    || die "could not merge pre-authorized clients into the dev API's existing list (unexpected JSON from Graph)."

  if [ "$(printf '%s' "$existing" | jq -cS 'sort_by(.appId)')" = "$(printf '%s' "$merged" | jq -cS 'sort_by(.appId)')" ]; then
    ok "Already pre-authorized for '${DEV_API_SCOPE_NAME}': $*"
    return 0
  fi

  az rest --method PATCH \
    --uri "https://graph.microsoft.com/v1.0/applications(appId='${api_app_id}')" \
    --headers "Content-Type=application/json" \
    --body "{\"api\": {\"preAuthorizedApplications\": ${merged}}}" \
    -o none \
    || die "failed to pre-authorize [$*] for '${DEV_API_SCOPE_NAME}' on the dev API (Graph preAuthorizedApplications PATCH)"
}

# --------------------------------------------------------------------------
# 4. dev API auth registration (create-if-absent)
#    The API app Easy Auth validates tokens against: distinct from every OIDC
#    app, one delegated scope (access_as_user), no secret. Emits what the
#    operator wires into environments/dev.tfvars (functions_auth_*).
# --------------------------------------------------------------------------
bootstrap_dev_api_registration() {
  local tenant_id app_id app_uri scope_id api_body
  tenant_id="$(az account show --query tenantId -o tsv)"

  log "── dev ENTRA API auth registration ${DEV_API_APP_NAME} (scope ${DEV_API_SCOPE_NAME})"

  app_id="$(az_discover_unique "dev API registration '${DEV_API_APP_NAME}'" \
    az ad app list --display-name "$DEV_API_APP_NAME" --query '[].appId' -o tsv)"
  if [ -z "$app_id" ] || [ "$app_id" = "null" ]; then
    log "Creating dev API registration: ${DEV_API_APP_NAME}"
    # Single tenant (AzureADMyOrg): the dev API is not multi-tenant.
    app_id="$(az ad app create --display-name "$DEV_API_APP_NAME" \
      --sign-in-audience AzureADMyOrg --query appId -o tsv)" \
      || die "failed to create the dev API registration '${DEV_API_APP_NAME}' — check tenant app-registration permissions."
    ok "Dev API registration created: ${app_id}"
  else
    ok "Dev API registration already exists: ${app_id}"
  fi

  app_uri="api://${app_id}"
  # Stable scope id (idempotent — no randomness) so re-runs reuse the scope.
  scope_id="$(dev_api_scope_id "$app_id")"

  # Pre-authorize the calling smoke-test client ids for access_as_user, so the
  # authenticated smoke test gets a token without a consent prompt. They must match
  # Easy Auth's functions_auth_allowed_client_app_ids. Deduplicated; empties skipped.
  local cid seen=" " preauth_ids=""
  for cid in $SMOKE_TEST_CLIENT_IDS; do
    [ -z "$cid" ] && continue
    # Rendered verbatim into the Graph manifest and the emitted HCL: a bare GUID or die.
    assert_uuid "$cid" "SMOKE_TEST_CLIENT_IDS"
    case "$seen" in *" $cid "*) continue ;; esac
    seen="${seen}${cid} "
    preauth_ids="${preauth_ids:+${preauth_ids} }${cid}"
    log "Pre-authorizing calling client ${cid} for ${DEV_API_SCOPE_NAME}"
  done

  # Scope, App ID URI and v2 access tokens in one Graph PATCH (the stable scope id
  # makes it converge). It must land before the preAuthorizedApplications PATCH:
  # Graph checks delegatedPermissionIds against scopes already on the app, so one
  # combined PATCH returns 400 and sets nothing.
  api_body="$(cat <<JSON
{
  "identifierUris": ["${app_uri}"],
  "api": {
    "requestedAccessTokenVersion": 2,
    "oauth2PermissionScopes": [
      {
        "id": "${scope_id}",
        "value": "${DEV_API_SCOPE_NAME}",
        "type": "User",
        "isEnabled": true,
        "adminConsentDisplayName": "Access MeatGeek V2 dev API",
        "adminConsentDescription": "Allow the app to access the MeatGeek V2 dev API as the signed-in user.",
        "userConsentDisplayName": "Access MeatGeek V2 dev API",
        "userConsentDescription": "Allow the app to access the MeatGeek V2 dev API on your behalf."
      }
    ]
  }
}
JSON
)"
  az rest --method PATCH \
    --uri "https://graph.microsoft.com/v1.0/applications(appId='${app_id}')" \
    --headers "Content-Type=application/json" \
    --body "$api_body" \
    -o none \
    || die "failed to expose the delegated scope '${DEV_API_SCOPE_NAME}' on ${app_uri} (Graph PATCH 1)"
  ok "Delegated scope '${DEV_API_SCOPE_NAME}' exposed on ${app_uri} (no client secret)"

  # The second PATCH, now the scope exists: preAuthorizedApplications, merged with
  # what is on the app (the web SPA pre-authorizes itself from its own step).
  # Skipped when nothing would change.
  if [ -n "$preauth_ids" ]; then
    # shellcheck disable=SC2086  # preauth_ids is a validated, space-separated GUID list.
    ensure_api_preauthorized "$app_id" "$scope_id" $preauth_ids
    ok "Pre-authorized calling client(s) for '${DEV_API_SCOPE_NAME}': ${preauth_ids}"
  else
    log "No calling client ids supplied — skipping preAuthorizedApplications PATCH"
  fi

  # Enterprise app (SP), so the API can get tenant-wide admin consent.
  # Create-if-absent via `sp list --filter`; the create fails loud.
  local api_sp_id
  api_sp_id="$(az_discover_unique "service principal for the dev API registration (${app_id})" \
    az ad sp list --filter "appId eq '${app_id}'" --query '[].id' -o tsv)"
  if [ -z "$api_sp_id" ] || [ "$api_sp_id" = "null" ]; then
    az ad sp create --id "$app_id" -o none \
      || die "failed to create the service principal for the dev API registration (${app_id})"
    ok "Service principal created for the dev API registration"
  fi

  cat <<SUMMARY

────────────────────────────────────────────────────────────────────
dev ENTRA API auth registration — emitted coordinates (identifiers, NOT
secrets). COPY THESE — the App ID URI is what the operator authenticated
smoke test needs; it is NOT a Terraform output (this app is bootstrap-created,
not TF-managed), so there is no 'terraform output' for it:

  DEV_API_CLIENT_ID   = ${app_id}
  DEV_API_TENANT_ID   = ${tenant_id}
  DEV_API_APP_ID_URI  = ${app_uri}          # the audience (aud) Easy Auth validates

  Retrieve the App ID URI later (already-bootstrapped env, no re-run needed):
    az ad app show --id ${app_id} --query 'identifierUris[0]' -o tsv

Wire these into environments/dev.tfvars (functions_auth_*) post-bootstrap:

  functions_auth_client_id          = "${app_id}"
  functions_auth_tenant_id          = "${tenant_id}"
  functions_auth_allowed_audiences  = ["${app_uri}"]

  functions_auth_allowed_client_app_ids = $(hcl_string_list "$preauth_ids" "SMOKE_TEST_CLIENT_IDS")  # calling client(s)

  Delegated scope: ${app_uri}/${DEV_API_SCOPE_NAME}
  Operator token:  APP_ID_URI=\$(az ad app show --id ${app_id} --query 'identifierUris[0]' -o tsv)
                   az account get-access-token --scope "\$APP_ID_URI/${DEV_API_SCOPE_NAME}"
  Pre-authorized calling client(s) (allowed_applications): ${preauth_ids}
  These are the CALLING client(s) Easy Auth accepts (validates appid/azp), NOT the
  API registration. A token minted by any OTHER client is rejected. The default is
  the Azure CLI public client (04b07795-8ddb-461a-bbee-02f9e1bf7b46).
  This app is SEPARATE from the OIDC/deployment apps and has NO client secret.
  (See docs/infrastructure/bootstrap-runbook.md for the authenticated smoke test.)
────────────────────────────────────────────────────────────────────
SUMMARY
}

# --------------------------------------------------------------------------
# 5. dev web SPA registration and TOTP-enrolled acceptance test user
#     WHAT     App `meatgeek-v2-dev-web`: single tenant, SPA platform (auth-code
#              + PKCE), the exact redirect URIs, no implicit grant, no secret and
#              no certificate (read back every run). It requests the dev API's
#              access_as_user (pre-authorized) and Graph openid/profile/
#              offline_access (admin-consented tenant-wide).
#              User `meatgeek-dev-acceptance@<default domain>`, which Playwright
#              signs in as: no directory role and no Azure role, re-verified on
#              every later run.
#     SECRETS  Its password and TOTP key go to GitHub `development` secrets on
#              stdin, never argv or a log. The password is generated on create or
#              with RESET_ACCEPTANCE_USER_PASSWORD=1. The TOTP key takes one
#              interactive sign-in, read with `read -rs`;
#              RESET_ACCEPTANCE_USER_TOTP=1 redoes it. A run that writes both
#              also writes LIVE_PROOF_ENV to the `live-proof` environment, with
#              a new iOS device key (#1093, write_live_proof_env).
#     VARS     DEV_WEB_CLIENT_ID and ACCEPTANCE_USER_UPN, as `development`
#              variables; LIVE_PROOF_DEVICE_CERT_B64 with LIVE_PROOF_ENV.
# --------------------------------------------------------------------------

# Send a Graph request whose body holds a SECRET (a password). The body arrives
# on stdin, goes into a private (0600) temp file, and is passed as
# `--body @file`, so the secret never appears in any process's argv (readable by
# every local user through ps) and is never logged. The file is removed whether
# or not the call succeeds. Extra args go to `az rest` (e.g. --query id -o tsv).
#   usage: printf '%s' "$json" | graph_send_secret_body <METHOD> <uri> [az args...]
graph_send_secret_body() {
  local method="$1" uri="$2"; shift 2
  local f status=0
  f="$(umask 077 && mktemp)" || die "could not create a private temp file for a Graph request body."
  if ! cat > "$f"; then rm -f "$f"; die "could not write a Graph request body to a private temp file."; fi
  az rest --method "$method" --uri "$uri" \
    --headers "Content-Type=application/json" --body "@${f}" "$@" || status=$?
  rm -f "$f"
  return "$status"
}

# A random password for the acceptance user: 32 characters from /dev/urandom,
# letters and digits only (so it needs no JSON or shell escaping), and at least
# one upper-case letter, lower-case letter and digit (Entra's complexity rule
# wants three of four character classes). Printed to stdout for capture by
# `$(…)`, which runs in-process: it never becomes an argument of anything.
new_acceptance_password() {
  local pw="" tries=0
  while :; do
    tries=$((tries+1))
    pw="$(head -c 96 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | cut -c1-32)"
    if [ "${#pw}" -ge 24 ] && [[ "$pw" =~ [A-Z] ]] && [[ "$pw" =~ [a-z] ]] && [[ "$pw" =~ [0-9] ]]; then
      printf '%s' "$pw"
      return 0
    fi
    [ "$tries" -lt 5 ] || die "could not generate a password from /dev/urandom (5 attempts gave fewer than 24 usable characters)."
  done
}

# Write a value to a GitHub secret on the acceptance environment, from stdin.
# `gh secret set` with no --body reads the value from stdin, so it is never an
# argument.   usage: put_acceptance_secret <NAME> <value>
put_acceptance_secret() {
  printf '%s' "$2" \
    | gh secret set "$1" --env "$WEB_ACCEPTANCE_ENVIRONMENT" --repo "$GITHUB_REPO" >/dev/null \
    || die "failed to write the GitHub secret $1 on the '${WEB_ACCEPTANCE_ENVIRONMENT}' environment of ${GITHUB_REPO}."
}

# Set a GitHub environment VARIABLE only if it differs (identifiers, not
# secrets, so the value may be an argument).
ensure_acceptance_variable() {
  local name="$1" value="$2" env="$WEB_ACCEPTANCE_ENVIRONMENT" listing current
  listing="$(gh variable list --env "$env" --repo "$GITHUB_REPO")" \
    || die "could not list the variables of the GitHub '${env}' environment."
  current="$(printf '%s\n' "$listing" | awk -F'\t' -v n="$name" '$1 == n { print $2 }')"
  if [ "$current" = "$value" ]; then
    ok "GitHub '${env}' variable ${name} already = ${value}"
    return 0
  fi
  gh variable set "$name" --env "$env" --repo "$GITHUB_REPO" --body "$value" >/dev/null \
    || die "failed to set the GitHub variable ${name} on the '${env}' environment."
  ok "GitHub '${env}' variable ${name} = ${value}"
}

# Tenant-wide (AllPrincipals) admin consent for a client's Graph scopes
# (GRAPH_CONSENT_SCOPES), created if absent and widened if it lacks one. Never
# narrowed. Shared by the web SPA and the iOS app; <label> names the client.
#   usage: ensure_graph_admin_consent <client-sp-id> <label>
ensure_graph_admin_consent() {
  local client_sp_id="$1" label="$2" graph_sp_id rows grant_id grant_scope s missing="" new_scope
  graph_sp_id="$(az_discover_unique "the Microsoft Graph service principal" \
    az ad sp list --filter "appId eq '${MS_GRAPH_APP_ID}'" --query '[].id' -o tsv)" || exit 1
  [ -n "$graph_sp_id" ] \
    || die "this tenant has no Microsoft Graph service principal (appId ${MS_GRAPH_APP_ID}), so admin consent cannot be granted."

  rows="$(az_discover "admin-consent grants held by the ${label} (${client_sp_id})" \
    az rest --method GET \
    --uri "https://graph.microsoft.com/v1.0/oauth2PermissionGrants?\$filter=clientId%20eq%20'${client_sp_id}'" \
    --query "value[?resourceId=='${graph_sp_id}' && consentType=='AllPrincipals'].[id, scope]" -o tsv)" || exit 1
  rows="$(printf '%s\n' "$rows" | grep -v '^[[:space:]]*$' || true)"

  if [ -z "$rows" ]; then
    # BOUNDED RETRY: on a first run the client's service principal was created
    # moments ago, and Graph can answer "does not exist" for it until the
    # directory has replicated. Delay overridable only so tests do not sleep.
    local attempt=1 max_attempts="${WEB_CONSENT_ATTEMPTS:-6}" delay="${WEB_CONSENT_RETRY_DELAY:-5}"
    until az rest --method POST --uri "https://graph.microsoft.com/v1.0/oauth2PermissionGrants" \
      --headers "Content-Type=application/json" \
      --body "{\"clientId\": \"${client_sp_id}\", \"consentType\": \"AllPrincipals\", \"resourceId\": \"${graph_sp_id}\", \"scope\": \"${GRAPH_CONSENT_SCOPES}\"}" \
      -o none; do
      [ "$attempt" -lt "$max_attempts" ] \
        || die "failed to grant tenant-wide admin consent for Graph '${GRAPH_CONSENT_SCOPES}' to the ${label} after ${max_attempts} attempts. You need a role that may grant consent (Global Administrator, Privileged Role Administrator or Cloud Application Administrator); if you hold one, re-run (its service principal may still be replicating)."
      warn "Admin consent POST failed (attempt ${attempt} of ${max_attempts}); retrying in ${delay}s in case the new service principal has not replicated yet."
      attempt=$((attempt + 1))
      sleep "$delay"
    done
    ok "Admin consent granted tenant-wide for Graph to the ${label}: ${GRAPH_CONSENT_SCOPES}"
    return 0
  fi

  [ "$(printf '%s\n' "$rows" | wc -l | tr -d ' ')" -eq 1 ] \
    || die "the ${label} holds more than one AllPrincipals Graph grant; refusing to guess which to update:
$(printf '%s\n' "$rows" | sed 's/^/    /')"
  grant_id="$(printf '%s' "$rows" | cut -f1)"
  grant_scope="$(printf '%s' "$rows" | cut -f2-)"
  for s in $GRAPH_CONSENT_SCOPES; do
    case " ${grant_scope} " in *" ${s} "*) ;; *) missing="${missing} ${s}" ;; esac
  done
  if [ -z "$missing" ]; then
    ok "Admin consent for the ${label} already covers Graph: ${GRAPH_CONSENT_SCOPES}"
    return 0
  fi
  new_scope="$(printf '%s %s' "$grant_scope" "$missing" | tr -s ' ' | sed 's/^ //; s/ $//')"
  az rest --method PATCH --uri "https://graph.microsoft.com/v1.0/oauth2PermissionGrants/${grant_id}" \
    --headers "Content-Type=application/json" \
    --body "{\"scope\": \"${new_scope}\"}" -o none \
    || die "failed to widen the ${label}'s admin consent to include:${missing}"
  ok "Admin consent for the ${label} widened to: ${new_scope}"
}

# The dev API registration's appId, for a client step (web SPA, iOS) that
# requests its access_as_user scope. Printed to stdout; dies if the API
# registration is absent or ambiguous.
#   usage: api_app_id="$(require_dev_api_app_id)" || exit 1
require_dev_api_app_id() {
  local id
  id="$(az_discover_unique "dev API registration '${DEV_API_APP_NAME}'" \
    az ad app list --display-name "$DEV_API_APP_NAME" --query '[].appId' -o tsv)" || exit 1
  [ -n "$id" ] \
    || die "the dev API registration '${DEV_API_APP_NAME}' does not exist. bootstrap_dev_api_registration creates it and runs before this step in main()."
  assert_uuid "$id" "the dev API registration's appId"
  printf '%s' "$id"
}

# The requiredResourceAccess every dev sign-in client asks for: exactly the dev
# API's access_as_user and Graph openid/profile/offline_access. Shared so the
# web SPA and the iOS app cannot drift apart.
#   usage: dev_client_required_resource_access <api-appId> <scope-id>
dev_client_required_resource_access() {
  jq -cn --arg api "$1" --arg scope "$2" --arg graph "$MS_GRAPH_APP_ID" \
    --arg openid "$GRAPH_SCOPE_ID_OPENID" --arg profile "$GRAPH_SCOPE_ID_PROFILE" \
    --arg offline "$GRAPH_SCOPE_ID_OFFLINE_ACCESS" '
    [ { resourceAppId: $api, resourceAccess: [ { id: $scope, type: "Scope" } ] },
      { resourceAppId: $graph, resourceAccess: [
          { id: $openid, type: "Scope" }, { id: $profile, type: "Scope" },
          { id: $offline, type: "Scope" } ] } ]'
}

# NO SECRET, NO CERTIFICATE, proven by read-back on every run: a public client
# (SPA or native app) authenticates with PKCE alone, so a credential on it is
# something someone added by hand.
#   usage: assert_app_has_no_credentials <appId> <label> <"A SPA"|"A public client">
assert_app_has_no_credentials() {
  local app_id="$1" label="$2" kind="$3" creds
  creds="$(az ad app credential list --id "$app_id" --query '[].keyId' -o tsv)" \
    || die "could not read back the client secrets of the ${label} registration ${app_id}."
  creds="${creds}
$(az ad app credential list --id "$app_id" --cert --query '[].keyId' -o tsv)" \
    || die "could not read back the certificates of the ${label} registration ${app_id}."
  creds="$(printf '%s\n' "$creds" | grep -v '^[[:space:]]*$' | grep -v '^null$' || true)"
  [ -z "$creds" ] \
    || die "the ${label} registration ${app_id} carries a client secret or certificate. ${kind} must have neither; remove them (keyIds below), then re-run:
$(printf '%s\n' "$creds" | sed 's/^/    /')"
}

# The acceptance user (create-if-absent). Sets the globals ACCEPTANCE_USER_UPN,
# ACCEPTANCE_USER_CREATED (yes|"") and ACCEPTANCE_USER_FRESH_PASSWORD (the
# password, ONLY when this run generated it; the TOTP step shows it once and
# the caller unsets it). Called directly, never inside `$(…)`, so the globals
# survive.
ensure_acceptance_user() {
  local domain upn user_id pw roles dir_roles
  ACCEPTANCE_USER_CREATED=""
  ACCEPTANCE_USER_FRESH_PASSWORD=""

  # The tenant's default verified domain, read from Graph rather than written
  # down, so the UPN follows the tenant.
  domain="$(az_discover_unique "the tenant's default verified domain" \
    az rest --method GET --uri "https://graph.microsoft.com/v1.0/domains" \
    --query 'value[?isDefault].id' -o tsv)" || exit 1
  [ -n "$domain" ] || die "Graph reports no default verified domain for this tenant, so the acceptance user's UPN cannot be formed."
  upn="${ACCEPTANCE_USER_NICKNAME}@${domain}"
  ACCEPTANCE_USER_UPN="$upn"

  user_id="$(az_discover_unique "user '${upn}'" \
    az ad user list --filter "userPrincipalName eq '${upn}'" --query '[].id' -o tsv)" || exit 1

  if [ -z "$user_id" ]; then
    log "Creating acceptance test user ${upn}"
    require_live_proof_simdevice "creating the acceptance user"
    pw="$(new_acceptance_password)" || exit 1
    # The secret is written BEFORE the user exists. If the create then fails,
    # the next run (user still absent) generates a new password and overwrites
    # the secret. The other order could leave a live user whose password nobody
    # holds.
    put_acceptance_secret ACCEPTANCE_USER_PASSWORD "$pw"
    user_id="$(printf '{"accountEnabled": true, "displayName": "%s", "mailNickname": "%s", "userPrincipalName": "%s", "userType": "Member", "passwordProfile": {"password": "%s", "forceChangePasswordNextSignIn": false}}' \
        "$ACCEPTANCE_USER_DISPLAY_NAME" "$ACCEPTANCE_USER_NICKNAME" "$upn" "$pw" \
      | graph_send_secret_body POST "https://graph.microsoft.com/v1.0/users" --query id -o tsv)" \
      || die "failed to create the acceptance test user ${upn}. ACCEPTANCE_USER_PASSWORD was written first; a re-run creates the user with a new password and rewrites it."
    ACCEPTANCE_USER_CREATED=yes
    ACCEPTANCE_USER_FRESH_PASSWORD="$pw"
    ok "Acceptance test user created: ${upn} (password written to the '${WEB_ACCEPTANCE_ENVIRONMENT}' secret ACCEPTANCE_USER_PASSWORD)"
  else
    ok "Acceptance test user already exists: ${upn}"
    if [ "${RESET_ACCEPTANCE_USER_PASSWORD:-}" = "1" ]; then
      log "RESET_ACCEPTANCE_USER_PASSWORD=1: setting a new password for ${upn}"
      pw="$(new_acceptance_password)" || exit 1
      put_acceptance_secret ACCEPTANCE_USER_PASSWORD "$pw"
      printf '{"passwordProfile": {"password": "%s", "forceChangePasswordNextSignIn": false}}' "$pw" \
        | graph_send_secret_body PATCH "https://graph.microsoft.com/v1.0/users/${user_id}" -o none \
        || die "failed to set the new password on ${upn}. ACCEPTANCE_USER_PASSWORD now holds a password the user does not have; re-run with RESET_ACCEPTANCE_USER_PASSWORD=1."
      ACCEPTANCE_USER_FRESH_PASSWORD="$pw"
      ok "Password reset; ACCEPTANCE_USER_PASSWORD rewritten"
    fi
  fi
  pw=""
  assert_uuid "$user_id" "the acceptance user's object id"

  # A user this run created holds nothing by construction, and reading its
  # memberOf straight after the create can 404 while the directory replicates.
  # Every later run checks.
  if [ "$ACCEPTANCE_USER_CREATED" = "yes" ]; then
    return 0
  fi

  # NO PRIVILEGE, enforced on every later run. The password and TOTP key sit in a
  # GitHub environment secret any workflow in that environment can read; that
  # is acceptable only while the account can do nothing but use the app.
  # Filtered client-side on principalId, so no Graph lookup of the assignee.
  roles="$(az_discover "Azure role assignments held by ${upn}" \
    az role assignment list --all \
    --query "[?principalId=='${user_id}'].[roleDefinitionName, scope]" -o tsv)" || exit 1
  roles="$(printf '%s\n' "$roles" | grep -v '^[[:space:]]*$' || true)"
  [ -z "$roles" ] || die "the acceptance user ${upn} holds Azure role assignments. It must hold NONE: its credentials live in GitHub secrets. Remove these, then re-run:
$(printf '%s\n' "$roles" | sed 's/^/    /')"
  dir_roles="$(az_discover "directory roles held by ${upn}" \
    az rest --method GET \
    --uri "https://graph.microsoft.com/v1.0/users/${user_id}/memberOf/microsoft.graph.directoryRole" \
    --query 'value[].displayName' -o tsv)" || exit 1
  dir_roles="$(printf '%s\n' "$dir_roles" | grep -v '^[[:space:]]*$' || true)"
  [ -z "$dir_roles" ] || die "the acceptance user ${upn} holds Entra directory roles. It must hold NONE: its credentials live in GitHub secrets. Remove these, then re-run:
$(printf '%s\n' "$dir_roles" | sed 's/^/    /')"
  ok "Acceptance user holds no Azure role and no directory role (verified)"
}

# Whether this run can prompt a person. A function so the tests can stand in a
# terminal; the real check is "stdin is a TTY".
acceptance_totp_interactive() { [ -t 0 ]; }

# One-time TOTP enrolment. Sets ACCEPTANCE_TOTP_STATUS for the summary.
enrol_acceptance_user_totp() {
  local env="$WEB_ACCEPTANCE_ENVIRONMENT" upn="$ACCEPTANCE_USER_UPN"
  local secrets secret_names reason="" key attempt b32_re='^[A-Z2-7]{16,}=*$'

  secrets="$(gh secret list --env "$env" --repo "$GITHUB_REPO")" \
    || die "could not list the secrets of the GitHub '${env}' environment."
  if [ "${RESET_ACCEPTANCE_USER_TOTP:-}" = "1" ]; then
    reason="RESET_ACCEPTANCE_USER_TOTP=1"
  elif [ "${ACCEPTANCE_USER_CREATED:-}" = "yes" ]; then
    # A brand-new user has no authenticator registered, so any key already in
    # the secret belongs to a deleted predecessor and is useless.
    reason="the user was just created"
  # Names are cut out first and searched with a here-string (HAR-125): in a
  # `cut | grep -q` pipe an early match SIGPIPEs cut, and pipefail reads that as
  # "no secret". A failed cut still counts as "no secret", as it did in the pipe.
  elif ! secret_names="$(cut -f1 <<<"$secrets")" \
       || ! grep -qx 'ACCEPTANCE_USER_TOTP_SECRET' <<<"$secret_names"; then
    reason="the '${env}' environment has no ACCEPTANCE_USER_TOTP_SECRET"
  fi
  if [ -z "$reason" ]; then
    ACCEPTANCE_TOTP_STATUS="already set (not changed)"
    ok "ACCEPTANCE_USER_TOTP_SECRET already set on '${env}' (RESET_ACCEPTANCE_USER_TOTP=1 to redo it)"
    return 0
  fi

  if ! acceptance_totp_interactive; then
    ACCEPTANCE_TOTP_STATUS="NOT SET: run bootstrap from a terminal"
    warn "TOTP enrolment for ${upn} needs a person at a terminal (${reason}), and this run has no TTY. ACCEPTANCE_USER_TOTP_SECRET was NOT written. Re-run bootstrap.sh from a terminal to set it."
    return 0
  fi
  if [ -z "${ACCEPTANCE_USER_FRESH_PASSWORD:-}" ]; then
    ACCEPTANCE_TOTP_STATUS="NOT SET: re-run with RESET_ACCEPTANCE_USER_PASSWORD=1"
    warn "TOTP enrolment for ${upn} is needed (${reason}), and it takes one browser sign-in with the user's password. This run did not generate that password, so it cannot show it. Re-run with RESET_ACCEPTANCE_USER_PASSWORD=1 to set a new one (it is shown once, during enrolment). ACCEPTANCE_USER_TOTP_SECRET was NOT written."
    return 0
  fi

  cat <<STEPS

────────────────────────────────────────────────────────────────────
ONE-TIME TOTP ENROLMENT for ${upn}  (${reason})

  1. Open a PRIVATE browser window at
       https://mysignins.microsoft.com/security-info
  2. Sign in as ${upn} with the password below.
  3. When asked to set up Microsoft Authenticator, choose
       "I want to use a different authenticator app", then Next,
       then "Can't scan image?".
  4. Copy the SECRET KEY it shows and paste it at the prompt here.
  5. The wizard then asks for a 6-digit code. Add the same key to any
     authenticator app (or run: oathtool --totp -b '<key>') and enter
     the code to finish the registration.

STEPS
  # printf, a builtin: the password goes to the terminal and nowhere else.
  printf '  ⚠️  PASSWORD (shown ONCE, never again; it is also in the GitHub secret\n      ACCEPTANCE_USER_PASSWORD, which cannot be read back):\n\n      %s\n\n' "$ACCEPTANCE_USER_FRESH_PASSWORD"
  printf '────────────────────────────────────────────────────────────────────\n'

  for attempt in 1 2 3; do
    key=""
    if ! IFS= read -rs -p "Paste the secret key (input hidden): " key; then
      printf '\n' >&2
      ACCEPTANCE_TOTP_STATUS="NOT SET: no key entered"
      warn "No key was entered. ACCEPTANCE_USER_TOTP_SECRET was NOT written. Re-run with RESET_ACCEPTANCE_USER_PASSWORD=1 RESET_ACCEPTANCE_USER_TOTP=1 to try again."
      return 0
    fi
    printf '\n' >&2
    # Strip whitespace and upper-case (the portal shows the key in spaced,
    # lower-case groups). Through a pipe, never as an argument.
    key="$(printf '%s' "$key" | tr -d '[:space:]' | tr '[:lower:]' '[:upper:]')"
    if [[ "$key" =~ $b32_re ]]; then
      put_acceptance_secret ACCEPTANCE_USER_TOTP_SECRET "$key"
      # Held for write_live_proof_env; the caller clears it.
      ACCEPTANCE_USER_FRESH_TOTP_SECRET="$key"
      key=""
      ACCEPTANCE_TOTP_STATUS="written"
      ok "ACCEPTANCE_USER_TOTP_SECRET written to the '${env}' environment"
      return 0
    fi
    key=""
    warn "That is not a base32 TOTP key (letters A-Z and digits 2-7, at least 16 of them). Attempt ${attempt} of 3."
  done
  ACCEPTANCE_TOTP_STATUS="NOT SET: no valid key entered"
  warn "No valid key after 3 attempts. ACCEPTANCE_USER_TOTP_SECRET was NOT written. Re-run with RESET_ACCEPTANCE_USER_PASSWORD=1 RESET_ACCEPTANCE_USER_TOTP=1 to try again."
}

# The iOS live proof's device id, <simulated_device_id>-ios, from the committed
# dev.tfvars. Printed to stdout; dies if the value is missing or not a device id.
live_proof_ios_device_id() {
  local id
  id="$(sed -n 's/^[[:space:]]*simulated_device_id[[:space:]]*=[[:space:]]*"\([^"]*\)".*$/\1/p' "$DEV_TFVARS" | head -n 1)"
  [[ "$id" =~ ^[A-Za-z0-9._:-]{1,124}$ ]] \
    || die "could not read simulated_device_id from ${DEV_TFVARS} (got '${id}'), so the iOS live proof's device id cannot be formed."
  printf '%s-ios' "$id"
}

# Whether a run about to generate a password can also make the device identity.
# A new password at a terminal can be followed by a new TOTP key, and a run
# holding both writes LIVE_PROOF_ENV, whose device key simdevice makes. Called
# before the password is generated (<why> names the cause), so a missing Go
# never costs a password and a browser sign-in. With no terminal no TOTP key is
# enrolled, LIVE_PROOF_ENV is not written, and Go is not needed.
#   usage: require_live_proof_simdevice <why>
require_live_proof_simdevice() {
  acceptance_totp_interactive || return 0
  [ -n "$LIVE_PROOF_SIMDEVICE" ] || command -v go >/dev/null 2>&1 \
    || die "${1} at a terminal generates a new password and can enrol a TOTP key, and a run holding both writes ${LIVE_PROOF_ENV_SECRET}, whose iOS device key simdevice makes. Go is not installed to build it. Install Go (or set LIVE_PROOF_SIMDEVICE to a simdevice binary) and re-run; the acceptance user's secrets have not been written."
}

# A simdevice binary: LIVE_PROOF_SIMDEVICE, or one built into <dir> with Go.
# Printed to stdout.   usage: bin="$(live_proof_simdevice <dir>)"
live_proof_simdevice() {
  if [ -n "$LIVE_PROOF_SIMDEVICE" ]; then
    printf '%s' "$LIVE_PROOF_SIMDEVICE"
    return 0
  fi
  (cd "${BOOTSTRAP_DIR}/../../data-pusher" && go build -o "$1/simdevice" ./cmd/simdevice) >&2 || return 1
  printf '%s' "$1/simdevice"
}

# The live-proof environment, created when missing with no protection and no
# branch policy (any branch may use it): the Kit's prove job runs a pull
# request's branch in it. An existing environment is left as it is.
ensure_live_proof_environment() {
  local env="$LIVE_PROOF_ENVIRONMENT" err status=0
  err="$(gh api "repos/${GITHUB_REPO}/environments/${env}" --jq .name 2>&1 >/dev/null)" || status=$?
  if [ "$status" -eq 0 ]; then
    return 0
  fi
  case "$err" in
    *"HTTP 404"*) ;;
    *) die "could not read the GitHub '${env}' environment (gh exited ${status}): ${err}" ;;
  esac
  printf '{"deployment_branch_policy": null}' \
    | gh api --method PUT "repos/${GITHUB_REPO}/environments/${env}" --input - >/dev/null \
    || die "failed to create the GitHub '${env}' environment."
  ok "GitHub '${env}' environment created (any branch)"
}

# LIVE_PROOF_ENV (#1093): written in the run that holds both the password and
# the TOTP key it generated, so it never drifts from ACCEPTANCE_USER_PASSWORD
# and ACCEPTANCE_USER_TOTP_SECRET. The same run makes the iOS device a new
# identity: its key goes into LIVE_PROOF_ENV (IOS_DEVICE_KEY_B64), its
# certificate into the development variable LIVE_PROOF_DEVICE_CERT_B64, which
# the proof's resolve step enrols. The secret goes on stdin, never argv; no
# value of it is printed. Sets LIVE_PROOF_ENV_STATUS for the summary.
write_live_proof_env() {
  local pw="${ACCEPTANCE_USER_FRESH_PASSWORD:-}" totp="${ACCEPTANCE_USER_FRESH_TOTP_SECRET:-}"
  local reset_hint="Re-run from a terminal with RESET_ACCEPTANCE_USER_PASSWORD=1 RESET_ACCEPTANCE_USER_TOTP=1 to write both and ${LIVE_PROOF_ENV_SECRET}."
  local device dir bin cert key_b64 cert_b64

  if [ -z "$pw" ] && [ -z "$totp" ]; then
    LIVE_PROOF_ENV_STATUS="not changed (this run wrote neither the password nor the TOTP key)"
    return 0
  fi
  # A TOTP key is enrolled only with a password this run generated (the
  # enrolment shows it), so the one partial case is a password with no key.
  if [ -z "$pw" ] || [ -z "$totp" ]; then
    LIVE_PROOF_ENV_STATUS="NOT WRITTEN: needs a reset of both"
    warn "This run wrote a new ACCEPTANCE_USER_PASSWORD but no TOTP key, so ${LIVE_PROOF_ENV_SECRET} on '${LIVE_PROOF_ENVIRONMENT}' was NOT written and still holds the old password. ${reset_hint}"
    return 0
  fi

  device="$(live_proof_ios_device_id)" || exit 1
  dir="$(umask 077 && mktemp -d)" || die "could not create a private temp directory for the iOS device identity."
  if ! bin="$(live_proof_simdevice "$dir")"; then
    rm -rf "$dir"
    LIVE_PROOF_ENV_STATUS="NOT WRITTEN: simdevice did not build"
    warn "simdevice did not build, so ${LIVE_PROOF_ENV_SECRET} was NOT written. ${reset_hint}"
    return 0
  fi
  if ! cert="$("$bin" identity init --device-id "$device" --state-dir "$dir/state")" \
     || [ ! -s "$dir/state/identity/device.key" ] || [[ "$cert" != *"BEGIN CERTIFICATE"* ]]; then
    rm -rf "$dir"
    die "simdevice identity init for ${device} failed or printed no certificate. The password and TOTP key were written; ${reset_hint}"
  fi
  key_b64="$(base64 < "$dir/state/identity/device.key" | tr -d '\n')"
  rm -rf "$dir"
  cert_b64="$(printf '%s\n' "$cert" | base64 | tr -d '\n')"

  ensure_live_proof_environment
  printf 'ACCEPTANCE_USER_UPN=%s\nACCEPTANCE_USER_PASSWORD=%s\nACCEPTANCE_USER_TOTP_SECRET=%s\nIOS_DEVICE_KEY_B64=%s\n' \
      "$ACCEPTANCE_USER_UPN" "$pw" "$totp" "$key_b64" \
    | gh secret set "$LIVE_PROOF_ENV_SECRET" --env "$LIVE_PROOF_ENVIRONMENT" --repo "$GITHUB_REPO" >/dev/null \
    || die "failed to write the GitHub secret ${LIVE_PROOF_ENV_SECRET} on the '${LIVE_PROOF_ENVIRONMENT}' environment. ${reset_hint}"
  key_b64=""; pw=""; totp=""
  ok "${LIVE_PROOF_ENV_SECRET} written to the '${LIVE_PROOF_ENVIRONMENT}' environment (UPN, password, TOTP key, iOS device key for ${device})"
  # Its certificate after the key: a failure here leaves the old certificate
  # enrolled against a new key, which the same reset puts right.
  gh variable set "$LIVE_PROOF_DEVICE_CERT_VARIABLE" --env "$WEB_ACCEPTANCE_ENVIRONMENT" --repo "$GITHUB_REPO" --body "$cert_b64" >/dev/null \
    || die "failed to set the GitHub variable ${LIVE_PROOF_DEVICE_CERT_VARIABLE} on the '${WEB_ACCEPTANCE_ENVIRONMENT}' environment; ${LIVE_PROOF_ENV_SECRET} now holds a key whose certificate is not published. ${reset_hint}"
  ok "GitHub '${WEB_ACCEPTANCE_ENVIRONMENT}' variable ${LIVE_PROOF_DEVICE_CERT_VARIABLE} = the certificate of ${device}"
  LIVE_PROOF_ENV_STATUS="written, with a new iOS device identity (${device})"
}

bootstrap_dev_web_registration() {
  local api_app_id scope_id web_app_id web_sp_id redirects_json body
  ACCEPTANCE_TOTP_STATUS=""
  LIVE_PROOF_ENV_STATUS=""
  ACCEPTANCE_USER_FRESH_TOTP_SECRET=""
  DEV_WEB_CLIENT_ID_RESOLVED=""

  log "── dev WEB SPA registration ${DEV_WEB_APP_NAME} + acceptance test user (HAR-82)"

  # Before anything is created: this step writes the user's password straight
  # into a GitHub secret, and without gh it would make a user whose password
  # nobody holds.
  gh auth status >/dev/null 2>&1 \
    || die "the GitHub CLI is unavailable or not authenticated. The dev web step stores the acceptance user's password in a GitHub secret, so it cannot run without it. Run 'gh auth login' and re-run bootstrap (every earlier step is idempotent)."
  if [ "${RESET_ACCEPTANCE_USER_PASSWORD:-}" = "1" ]; then
    require_live_proof_simdevice "RESET_ACCEPTANCE_USER_PASSWORD=1"
  fi

  api_app_id="$(require_dev_api_app_id)" || exit 1
  scope_id="$(dev_api_scope_id "$api_app_id")"

  web_app_id="$(az_discover_unique "dev web SPA registration '${DEV_WEB_APP_NAME}'" \
    az ad app list --display-name "$DEV_WEB_APP_NAME" --query '[].appId' -o tsv)" || exit 1
  if [ -z "$web_app_id" ]; then
    log "Creating dev web SPA registration: ${DEV_WEB_APP_NAME}"
    web_app_id="$(az ad app create --display-name "$DEV_WEB_APP_NAME" \
      --sign-in-audience AzureADMyOrg --query appId -o tsv)" \
      || die "failed to create the dev web SPA registration '${DEV_WEB_APP_NAME}' — check tenant app-registration permissions."
    ok "Dev web SPA registration created: ${web_app_id}"
  else
    ok "Dev web SPA registration already exists: ${web_app_id}"
  fi
  assert_uuid "$web_app_id" "the dev web SPA registration's appId"

  # The whole sign-in shape in one idempotent PATCH, converged on every run:
  # redirect URIs on the SPA platform ONLY (web and publicClient emptied, so a
  # URI added by hand on another platform does not survive), implicit grant
  # off, and exactly the four delegated permissions.
  redirects_json="$(jq -cn --arg u "$DEV_WEB_REDIRECT_URIS" '$u | split(" ")')"
  body="$(jq -cn \
    --argjson redirects "$redirects_json" \
    --argjson rra "$(dev_client_required_resource_access "$api_app_id" "$scope_id")" '
    { spa: { redirectUris: $redirects },
      web: { redirectUris: [],
             implicitGrantSettings: { enableAccessTokenIssuance: false, enableIdTokenIssuance: false } },
      publicClient: { redirectUris: [] },
      requiredResourceAccess: $rra }')"
  az rest --method PATCH \
    --uri "https://graph.microsoft.com/v1.0/applications(appId='${web_app_id}')" \
    --headers "Content-Type=application/json" \
    --body "$body" -o none \
    || die "failed to configure the dev web SPA registration ${web_app_id} (SPA redirect URIs, implicit grant off, permissions)."
  ok "SPA platform: ${DEV_WEB_REDIRECT_URIS// /, } (auth-code + PKCE, implicit grant off)"

  # NO SECRET, NO CERTIFICATE, proven by read-back: a SPA is a public client.
  assert_app_has_no_credentials "$web_app_id" "dev web SPA" "A SPA"
  ok "No client secret and no certificate on ${DEV_WEB_APP_NAME} (verified)"

  web_sp_id="$(az_discover_unique "service principal for the dev web SPA (${web_app_id})" \
    az ad sp list --filter "appId eq '${web_app_id}'" --query '[].id' -o tsv)" || exit 1
  if [ -z "$web_sp_id" ]; then
    web_sp_id="$(az ad sp create --id "$web_app_id" --query id -o tsv)" \
      || die "failed to create the service principal for the dev web SPA (${web_app_id})."
    ok "Service principal created for the dev web SPA: ${web_sp_id}"
  fi
  assert_uuid "$web_sp_id" "the dev web SPA's service principal id"

  log "Pre-authorizing the dev web SPA ${web_app_id} for ${DEV_API_SCOPE_NAME}"
  ensure_api_preauthorized "$api_app_id" "$scope_id" "$web_app_id"
  ensure_graph_admin_consent "$web_sp_id" "dev web SPA"

  ensure_acceptance_user
  enrol_acceptance_user_totp
  write_live_proof_env
  ACCEPTANCE_USER_FRESH_PASSWORD=""
  ACCEPTANCE_USER_FRESH_TOTP_SECRET=""

  ensure_acceptance_variable DEV_WEB_CLIENT_ID "$web_app_id"
  # For the iOS step's summary, which prints both client ids side by side.
  DEV_WEB_CLIENT_ID_RESOLVED="$web_app_id"
  ensure_acceptance_variable ACCEPTANCE_USER_UPN "$ACCEPTANCE_USER_UPN"

  cat <<SUMMARY

────────────────────────────────────────────────────────────────────
dev WEB SPA registration + acceptance test user (HAR-82).

  Set on the GitHub '${WEB_ACCEPTANCE_ENVIRONMENT}' environment as VARIABLES:

    DEV_WEB_CLIENT_ID   = ${web_app_id}
    ACCEPTANCE_USER_UPN = ${ACCEPTANCE_USER_UPN}

  SECRETS on the same environment (values never printed here):
    ACCEPTANCE_USER_PASSWORD     set when the user is created, or with
                                 RESET_ACCEPTANCE_USER_PASSWORD=1
    ACCEPTANCE_USER_TOTP_SECRET  ${ACCEPTANCE_TOTP_STATUS}

  ${LIVE_PROOF_ENV_SECRET} on the '${LIVE_PROOF_ENVIRONMENT}' environment, with the
  '${WEB_ACCEPTANCE_ENVIRONMENT}' variable ${LIVE_PROOF_DEVICE_CERT_VARIABLE}:
    ${LIVE_PROOF_ENV_STATUS}

  For apps/web/public/config.json (a follow-up issue makes this change):

    "clientId": "${web_app_id}"

  The SPA is pre-authorized for ${DEV_API_SCOPE_NAME} on ${DEV_API_APP_NAME}
  and admin-consented for Graph ${GRAPH_CONSENT_SCOPES}. No client secret.
────────────────────────────────────────────────────────────────────
SUMMARY
}

# --------------------------------------------------------------------------
# 6. dev iOS public-client registration
#     WHAT     App `meatgeek-v2-dev-ios` for MSAL for iOS in the system browser
#              (auth-code + PKCE): single tenant, publicClient platform only with
#              the one redirect in DEV_IOS_REDIRECT_URIS (spa and web emptied),
#              implicit grant off, isFallbackPublicClient true, no secret and no
#              certificate (read back every run). The same permissions as the
#              web SPA.
#     VARS     DEV_IOS_CLIENT_ID, as a `development` variable.
#     NOT HERE Easy Auth's functions_auth_allowed_client_app_ids in
#              environments/dev.tfvars must also list this id, which exists only
#              after this runs: a dev.tfvars edit afterwards.
# --------------------------------------------------------------------------
bootstrap_dev_ios_registration() {
  local api_app_id scope_id ios_app_id ios_sp_id redirects_json body

  log "── dev iOS public-client registration ${DEV_IOS_APP_NAME} (HAR-159)"

  # Before anything is created: the step ends by publishing DEV_IOS_CLIENT_ID
  # to GitHub, so a missing gh should stop it while nothing has changed.
  gh auth status >/dev/null 2>&1 \
    || die "the GitHub CLI is unavailable or not authenticated. The dev iOS step publishes DEV_IOS_CLIENT_ID as a GitHub '${WEB_ACCEPTANCE_ENVIRONMENT}' variable, so it cannot run without it. Run 'gh auth login' and re-run bootstrap (every earlier step is idempotent)."

  api_app_id="$(require_dev_api_app_id)" || exit 1
  scope_id="$(dev_api_scope_id "$api_app_id")"

  ios_app_id="$(az_discover_unique "dev iOS registration '${DEV_IOS_APP_NAME}'" \
    az ad app list --display-name "$DEV_IOS_APP_NAME" --query '[].appId' -o tsv)" || exit 1
  if [ -z "$ios_app_id" ]; then
    log "Creating dev iOS registration: ${DEV_IOS_APP_NAME}"
    ios_app_id="$(az ad app create --display-name "$DEV_IOS_APP_NAME" \
      --sign-in-audience AzureADMyOrg --query appId -o tsv)" \
      || die "failed to create the dev iOS registration '${DEV_IOS_APP_NAME}' — check tenant app-registration permissions."
    ok "Dev iOS registration created: ${ios_app_id}"
  else
    ok "Dev iOS registration already exists: ${ios_app_id}"
  fi
  assert_uuid "$ios_app_id" "the dev iOS registration's appId"

  # The whole sign-in shape in one idempotent PATCH, converged on every run:
  # the redirect on the publicClient platform ONLY (spa and web emptied, so a
  # URI added by hand on another platform does not survive), implicit grant
  # off, public-client flows allowed (isFallbackPublicClient), and exactly the
  # four delegated permissions the web SPA also requests.
  redirects_json="$(jq -cn --arg u "$DEV_IOS_REDIRECT_URIS" '$u | split(" ")')"
  body="$(jq -cn \
    --argjson redirects "$redirects_json" \
    --argjson rra "$(dev_client_required_resource_access "$api_app_id" "$scope_id")" '
    { publicClient: { redirectUris: $redirects },
      spa: { redirectUris: [] },
      web: { redirectUris: [],
             implicitGrantSettings: { enableAccessTokenIssuance: false, enableIdTokenIssuance: false } },
      isFallbackPublicClient: true,
      requiredResourceAccess: $rra }')"
  az rest --method PATCH \
    --uri "https://graph.microsoft.com/v1.0/applications(appId='${ios_app_id}')" \
    --headers "Content-Type=application/json" \
    --body "$body" -o none \
    || die "failed to configure the dev iOS registration ${ios_app_id} (publicClient redirect URI, implicit grant off, permissions)."
  ok "Public-client platform: ${DEV_IOS_REDIRECT_URIS// /, } (auth-code + PKCE, implicit grant off, isFallbackPublicClient)"

  # A native app is a public client: PKCE, never a secret or a certificate.
  assert_app_has_no_credentials "$ios_app_id" "dev iOS" "A public client"
  ok "No client secret and no certificate on ${DEV_IOS_APP_NAME} (verified)"

  ios_sp_id="$(az_discover_unique "service principal for the dev iOS app (${ios_app_id})" \
    az ad sp list --filter "appId eq '${ios_app_id}'" --query '[].id' -o tsv)" || exit 1
  if [ -z "$ios_sp_id" ]; then
    ios_sp_id="$(az ad sp create --id "$ios_app_id" --query id -o tsv)" \
      || die "failed to create the service principal for the dev iOS app (${ios_app_id})."
    ok "Service principal created for the dev iOS app: ${ios_sp_id}"
  fi
  assert_uuid "$ios_sp_id" "the dev iOS app's service principal id"

  log "Pre-authorizing the dev iOS app ${ios_app_id} for ${DEV_API_SCOPE_NAME}"
  ensure_api_preauthorized "$api_app_id" "$scope_id" "$ios_app_id"
  ensure_graph_admin_consent "$ios_sp_id" "dev iOS app"

  ensure_acceptance_variable DEV_IOS_CLIENT_ID "$ios_app_id"

  cat <<SUMMARY

────────────────────────────────────────────────────────────────────
dev iOS public-client registration (HAR-159).

  Set on the GitHub '${WEB_ACCEPTANCE_ENVIRONMENT}' environment as VARIABLES:

    DEV_IOS_CLIENT_ID   = ${ios_app_id}
    DEV_WEB_CLIENT_ID   = ${DEV_WEB_CLIENT_ID_RESOLVED:-(see the dev WEB SPA summary above)}

  Redirect URI (MSAL for iOS): ${DEV_IOS_REDIRECT_URIS}

  STILL TO DO (a follow-up issue): the Function App's Easy Auth
  allowed_applications must include DEV_IOS_CLIENT_ID, or the API rejects
  the app's tokens. In environments/dev.tfvars add it to:

    functions_auth_allowed_client_app_ids  (+= "${ios_app_id}")

  The app is pre-authorized for ${DEV_API_SCOPE_NAME} on ${DEV_API_APP_NAME}
  and admin-consented for Graph ${GRAPH_CONSENT_SCOPES}. No client secret.
────────────────────────────────────────────────────────────────────
SUMMARY
}

# --------------------------------------------------------------------------
# 7. dev Device telemetry app (create-if-absent)
#     The one Entra app every Device's OpenTelemetry Collector signs in as to
#     export traces, metrics and logs to Azure Monitor (#433 decision 5,
#     ADR 0022).
#       WHAT     App registration ${DEV_DEVICE_TELEMETRY_APP_NAME} (single
#                tenant) and its service principal. Nothing else: no
#                credential, no Azure role, no Graph permission, no federated
#                trust.
#       CREDS    One certificate per Device, named by Device id, added by
#                onboarding (operator-run, has Graph) and removed by
#                revoke-device.sh. Bootstrap never writes or prunes one, so a
#                re-run keeps every Device's certificate. A client SECRET is
#                never right here and stops the run.
#       ROLE     Monitoring Metrics Publisher on the DCR, granted by Terraform
#                to device_telemetry_principal_object_id. CI's apply identity
#                gets no Graph permission for it (ADR 0017): Terraform reads the
#                object id from dev.tfvars, never from Graph.
#       VARS     DEV_DEVICE_TELEMETRY_CLIENT_ID and
#                DEV_DEVICE_TELEMETRY_PRINCIPAL_OBJECT_ID, as `development`
#                variables, for onboarding and anything else that needs them.
# --------------------------------------------------------------------------
bootstrap_dev_device_telemetry_registration() {
  local app_name="$DEV_DEVICE_TELEMETRY_APP_NAME" app_id sp_id secrets

  log "── dev Device telemetry app ${app_name} (#580)"

  # Before anything is created: the step ends by publishing the ids to GitHub.
  gh auth status >/dev/null 2>&1 \
    || die "the GitHub CLI is unavailable or not authenticated. The Device telemetry step publishes DEV_DEVICE_TELEMETRY_CLIENT_ID as a GitHub '${WEB_ACCEPTANCE_ENVIRONMENT}' variable, so it cannot run without it. Run 'gh auth login' and re-run bootstrap (every earlier step is idempotent)."
  assert_v2_name "Entra app" "$app_name" || exit 1

  app_id="$(az_discover_unique "Device telemetry app '${app_name}'" \
    az ad app list --display-name "$app_name" --query '[].appId' -o tsv)" || exit 1
  if [ -z "$app_id" ]; then
    log "Creating Device telemetry app: ${app_name}"
    app_id="$(az ad app create --display-name "$app_name" \
      --sign-in-audience AzureADMyOrg --query appId -o tsv)" \
      || die "failed to create the Device telemetry app '${app_name}' — check tenant app-registration permissions."
    ok "Device telemetry app created: ${app_id}"
  else
    ok "Device telemetry app already exists: ${app_id}"
  fi
  assert_uuid "$app_id" "the Device telemetry app's appId"

  # Certificates are the Devices' (onboarding adds them), so only secrets are
  # checked: a Device signs in with its certificate, never a shared secret.
  secrets="$(az ad app credential list --id "$app_id" --query '[].keyId' -o tsv)" \
    || die "could not read back the client secrets of the Device telemetry app ${app_id}."
  secrets="$(printf '%s\n' "$secrets" | grep -v '^[[:space:]]*$' | grep -v '^null$' || true)"
  [ -z "$secrets" ] \
    || die "the Device telemetry app ${app_id} carries a client secret. Devices sign in with their own certificates only, so a secret is a shared credential nobody should hold; remove it (keyIds below), then re-run:
$(printf '%s\n' "$secrets" | sed 's/^/    /')"
  ok "No client secret on ${app_name} (verified; Device certificates are onboarding's)"

  sp_id="$(az_discover_unique "service principal for the Device telemetry app (${app_id})" \
    az ad sp list --filter "appId eq '${app_id}'" --query '[].id' -o tsv)" || exit 1
  if [ -z "$sp_id" ]; then
    sp_id="$(az ad sp create --id "$app_id" --query id -o tsv)" \
      || die "failed to create the service principal for the Device telemetry app (${app_id})."
    ok "Service principal created for the Device telemetry app: ${sp_id}"
  else
    ok "Service principal already exists for the Device telemetry app: ${sp_id}"
  fi
  assert_uuid "$sp_id" "the Device telemetry app's service principal id"

  ensure_acceptance_variable DEV_DEVICE_TELEMETRY_CLIENT_ID "$app_id"
  ensure_acceptance_variable DEV_DEVICE_TELEMETRY_PRINCIPAL_OBJECT_ID "$sp_id"

  cat <<SUMMARY

────────────────────────────────────────────────────────────────────
dev Device telemetry app (#580): no credential, no role, no Graph permission.

  Set on the GitHub '${WEB_ACCEPTANCE_ENVIRONMENT}' environment as VARIABLES:

    DEV_DEVICE_TELEMETRY_CLIENT_ID = ${app_id}
    DEV_DEVICE_TELEMETRY_PRINCIPAL_OBJECT_ID = ${sp_id}

  For Terraform (Monitoring Metrics Publisher on the DCR), set in
  environments/dev.tfvars:

    device_telemetry_principal_object_id = "${sp_id}"

  Onboarding adds each Device's certificate to this app; revoke-device.sh
  removes it. Re-running bootstrap keeps them.
────────────────────────────────────────────────────────────────────
SUMMARY
}

# The agent-verify identity federates no environment at all: exactly the two
# repository claims in AGENT_VERIFY_CLAIMS. Called by
# assert_federated_environment_map and by bootstrap_agent_verify_identity.
assert_agent_verify_claims() {
  [ "$AGENT_VERIFY_CLAIMS" = "ref:refs/heads/main pull_request" ] \
    || die "ENVIRONMENT MAP COLLISION: the agent-verify identity '${AAD_AGENT_VERIFY_APP_NAME}' is configured to federate '${AGENT_VERIFY_CLAIMS}', but it may federate exactly 'ref:refs/heads/main pull_request' and nothing else. An environment subject would let it stand in for that environment's identity (the development one included), and any other ref widens who can sign in as it."
}

# --------------------------------------------------------------------------
# The environment/subject map, enforced before any identity is provisioned
# --------------------------------------------------------------------------
# Each identity federates its own environment (ADR 0016), which holds only while
# the environments stay distinct: two identities on one environment would bring
# back the shared-subject ambiguity, and both would bootstrap successfully. So a
# collision dies here. The recovery environment may never be federated: it exists
# to hold a human approval.
#
# One named exception: the zero-role acceptance peer shares
# ${APP_DEPLOY_ENVIRONMENT}, and nothing else. It is not in the collision loop;
# it must equal APP_DEPLOY_ENVIRONMENT exactly, so the exception cannot stretch to
# another environment.
#
# The agent-verify identity federates no environment at all: its claims are
# checked here too (assert_agent_verify_claims).
assert_federated_environment_map() {
  local env seen="" dupes=""

  assert_agent_verify_claims

  [ -n "$ACCEPTANCE_PEER_ENVIRONMENT" ] \
    || die "the acceptance peer is configured to federate an EMPTY GitHub Environment name; the resulting subject would end ':environment:' and would match nothing (or, worse, something unintended)."
  [ "$ACCEPTANCE_PEER_ENVIRONMENT" = "$APP_DEPLOY_ENVIRONMENT" ] \
    || die "ENVIRONMENT MAP COLLISION: the acceptance peer federates '${ACCEPTANCE_PEER_ENVIRONMENT}', but the only environment it may federate is '${APP_DEPLOY_ENVIRONMENT}' (shared with the app-deploy identity, HAR-61). That exception exists only because the peer holds no Azure role; it does not extend to any other environment."

  # Every environment an identity federates, in GITHUB_ENVIRONMENTS's derivation
  # order and with duplicates on purpose: duplicates are what this looks for.
  # shellcheck disable=SC2086
  for env in $PLAN_IDENTITY_ENVIRONMENTS "$APP_DEPLOY_ENVIRONMENT" "$INFRA_APPLY_ENVIRONMENT"; do
    [ -n "$env" ] || die "an identity is configured to federate an EMPTY GitHub Environment name; the resulting subject would end ':environment:' and would match nothing (or, worse, something unintended)."
    case " $seen " in
      *" $env "*) dupes="${dupes} ${env}" ;;
      *) seen="${seen} ${env}" ;;
    esac
  done

  if [ -n "$dupes" ]; then
    die "ENVIRONMENT MAP COLLISION: more than one identity federates${dupes}. That is the MG-23 F8 defect this map exists to remove — identities sharing one OIDC subject are selected only by the client id a workflow job passes, so a one-line client-id edit silently swaps a read-only identity for an apply-capable one. Give each identity its own GitHub Environment."
  fi

  # The recovery environment holds a human, never a machine.
  case " $GITHUB_ENVIRONMENTS " in
    *" $RECOVERY_APPROVAL_ENVIRONMENT "*)
      die "'${RECOVERY_APPROVAL_ENVIRONMENT}' must NOT be federated: it is the human-approval gate on the destructive recovery apply. Federating it would mint an OIDC trust for the one environment whose entire purpose is to require a person." ;;
  esac

  log "Environment/subject map: ${GITHUB_ENVIRONMENTS// /, } (one identity each, except '${APP_DEPLOY_ENVIRONMENT}', which the app-deploy identity shares with the zero-role acceptance peer '${AAD_ACCEPTANCE_PEER_APP_NAME}' (HAR-61); '${RECOVERY_APPROVAL_ENVIRONMENT}' is approval-only, unfederated)"
}

main() {
  log "🚀 MeatGeek V2 bootstrap (remote state + plan/deploy identities + dev API auth + dev web SPA + dev iOS app + dev Device telemetry app)"
  require_tools
  # BEFORE anything is provisioned: refuse to build a map that reintroduces F8.
  assert_federated_environment_map
  # ...and resolve the OIDC subject prefix, proving it names ${GITHUB_REPO}. Here,
  # like require_tools, so an untrustworthy prefix aborts before anything is
  # provisioned.
  resolve_oidc_subject_prefix
  bootstrap_state_backend
  bootstrap_oidc_identity        # per-env PLAN/READ identities (Reader)
  bootstrap_deploy_identity      # dev APP-DEPLOYMENT identity (publish-only)
  bootstrap_acceptance_peer_identity # dev ACCEPTANCE PEER (zero roles, HAR-61)
  bootstrap_infra_apply_identity # dev INFRA-APPLY identity (MG-23, RG-scoped)
  bootstrap_dev_api_registration # dev Entra API auth registration (access_as_user)
  bootstrap_dev_web_registration # dev web SPA + TOTP acceptance user (HAR-82)
  bootstrap_dev_ios_registration # dev iOS public client (HAR-159)
  bootstrap_dev_device_telemetry_registration # dev Device telemetry app (#580)
  bootstrap_agent_verify_identity # dev AGENT-VERIFY caller (zero roles, #723; needs the API's scope)
  # Both environments must exist with the right protection before activation, or
  # GitHub auto-creates them unprotected: the apply environment reaches Contributor
  # on ${DEV_WORKLOAD_RG}, and the recovery one is the only human gate on a
  # destructive recovery apply.
  ensure_deployment_environment "$INFRA_APPLY_ENVIRONMENT" no
  ensure_deployment_environment "$RECOVERY_APPROVAL_ENVIRONMENT" yes
  # The gate, before the success line: if either environment is not verifiably
  # PROTECTED this returns non-zero and "Bootstrap complete" is never printed.
  assert_environments_protected || return 1
  ok "Bootstrap complete. Next: follow docs/infrastructure/bootstrap-runbook.md"
}

# Only auto-run when executed directly; allows sourcing for unit tests.
if [ "${BASH_SOURCE[0]}" = "${0}" ]; then
  main "$@"
fi
