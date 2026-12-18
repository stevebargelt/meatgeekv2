#!/usr/bin/env bash
# vercel-bootstrap.sh — the steps of agent-vercel-bootstrap.yml, with GH_TOKEN the owner's
# WORKFLOW_INSTALL_TOKEN, on repository REPO. Each job reads this file from the default branch
# into $RUNNER_TEMP and runs it from there: no checkout and no action. Nothing it reads is
# echoed: gh's error names the call and its HTTP status, never a value; values go by stdin or env.
#
#   vercel-bootstrap.sh read   writes complete=true to GITHUB_OUTPUT when the environment
#                              vercel-preview holds the secret VERCEL_TOKEN and the variables
#                              VERCEL_ORG_ID and VERCEL_PROJECT_ID, and the repository the secret
#                              VERCEL_AUTOMATION_BYPASS_SECRET, else complete=false. Only a
#                              missing environment or a missing name reads as incomplete: a read
#                              that fails (no token, a missing scope) fails, naming the scopes, so
#                              fill never enters the source environment only to be refused
#   vercel-bootstrap.sh fill   from the source environment SOURCE's VERCEL_TOKEN, VERCEL_ORG_ID and
#                              VERCEL_PROJECT_ID: creates vercel-preview if missing and sets only
#                              what it lacks, so a token the owner put there is never replaced
#   vercel-bootstrap.sh bypass when the repository lacks VERCEL_AUTOMATION_BYPASS_SECRET, reads the
#                              Vercel project's Protection Bypass for Automation through Vercel's
#                              API with SOURCE's VERCEL_TOKEN, or generates one when the project has
#                              none, and stores it as that repository secret (the Kit's #159). It
#                              lets a request past Deployment Protection to view a preview, never
#                              deploy, so the agent jobs hold it. The token goes to curl in a
#                              mode-600 header file, never on a command line; the value is masked
#   vercel-bootstrap.sh preview opens the Vercel project's newest READY preview deployment with the
#                              repository's VERCEL_AUTOMATION_BYPASS_SECRET: 200 and
#                              HTML pass, printing `preview <host>: 200`; Vercel's login (a 302 to
#                              vercel.com/sso-api) fails, naming the secret as wrong or rotated; no
#                              preview yet passes, saying so. It prints only the status and the host.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change the template there.
set -uo pipefail

scopes='WORKFLOW_INSTALL_TOKEN needs Read and write for "Secrets" and "Environments" (and "Administration" to create an environment) on a fine-grained token: edit it at https://github.com/settings/personal-access-tokens'
fail() { echo "::error::$1 ($(head -1 "$RUNNER_TEMP/gh.err")). $scopes"; exit 1; }
need_token() { [[ -n "${GH_TOKEN:-}" ]] || { echo "::error::the WORKFLOW_INSTALL_TOKEN secret is not set. $scopes"; exit 1; }; }
list() { # secret|variable -> the names vercel-preview holds
  gh "$1" list --env vercel-preview --repo "$REPO" --json name -q '.[].name' 2> "$RUNNER_TEMP/gh.err"
}
repo_secrets() { # -> the names of the repository's secrets
  gh secret list --repo "$REPO" --json name -q '.[].name' 2> "$RUNNER_TEMP/gh.err"
}

# The Vercel token goes to curl in a mode-600 header file (curl -H @file), never on its command
# line, and the bypass secret likewise; both files go when the step ends.
vercel_auth() {
  trap 'rm -f "$RUNNER_TEMP/vercel-auth" "$RUNNER_TEMP/vercel-bypass-header"' EXIT
  (umask 077; printf 'Authorization: Bearer %s' "$VERCEL_TOKEN" > "$RUNNER_TEMP/vercel-auth")
}
vercel_api() { # method, path, [JSON body] -> the response body; fails naming the call and its status
  local out code sep='?' q=""
  [[ "$2" == *'?'* ]] && sep='&'
  [[ "$VERCEL_ORG_ID" == team_* ]] && q="${sep}teamId=$VERCEL_ORG_ID"
  out="$(curl -sS -X "$1" -H @"$RUNNER_TEMP/vercel-auth" -H 'Content-Type: application/json' ${3:+--data "$3"} -w '\n%{http_code}' "https://api.vercel.com$2$q" 2> "$RUNNER_TEMP/curl.err")" \
    || { echo "::error::Vercel $1 $2: $(head -1 "$RUNNER_TEMP/curl.err")" >&2; return 1; }
  code="${out##*$'\n'}"; out="${out%$'\n'*}"
  local hint="Vercel's API failed: run the workflow again later"
  [[ "$code" == 40[134] ]] && hint="The token in $SOURCE needs access to the project"
  [[ "$code" == 2?? ]] || { echo "::error::Vercel $1 $2: HTTP $code ($(jq -r '.error.message // empty' <<<"$out" 2>/dev/null | head -1)). $hint" >&2; return 1; }
  printf '%s' "$out"
}

read_env() {
  need_token
  local complete=false secrets vars repo_secrets
  if gh api "repos/$REPO/environments/vercel-preview" > /dev/null 2> "$RUNNER_TEMP/gh.err"; then
    secrets="$(list secret)" || fail "could not list vercel-preview's secrets"
    vars="$(list variable)" || fail "could not list vercel-preview's variables"
    repo_secrets="$(repo_secrets)" || fail "could not list the repository's secrets"
    if grep -qx VERCEL_TOKEN <<<"$secrets" && [[ "$(grep -cxE 'VERCEL_(ORG|PROJECT)_ID' <<<"$vars")" == 2 ]] \
       && grep -qx VERCEL_AUTOMATION_BYPASS_SECRET <<<"$repo_secrets"; then
      complete=true
      echo "vercel-preview holds VERCEL_TOKEN, VERCEL_ORG_ID and VERCEL_PROJECT_ID, and the repository VERCEL_AUTOMATION_BYPASS_SECRET: nothing to do"
    fi
  else
    grep -q 'HTTP 404' "$RUNNER_TEMP/gh.err" || fail "could not read the environment vercel-preview"
  fi
  echo "complete=$complete" >> "$GITHUB_OUTPUT"
}

fill() {
  set -e
  need_token
  local v secrets vars
  for v in VERCEL_TOKEN VERCEL_ORG_ID VERCEL_PROJECT_ID; do
    [[ -n "${!v:-}" ]] || { echo "::error::the $SOURCE environment has no $v (a secret, or for an ID a variable)"; exit 1; }
  done
  if ! gh api "repos/$REPO/environments/vercel-preview" > /dev/null 2> "$RUNNER_TEMP/gh.err"; then
    grep -q 'HTTP 404' "$RUNNER_TEMP/gh.err" || fail "could not read the environment vercel-preview"
    gh api -X PUT "repos/$REPO/environments/vercel-preview" > /dev/null 2> "$RUNNER_TEMP/gh.err" || fail "could not create the environment vercel-preview"
    echo "vercel-preview: created"
  fi
  secrets="$(list secret)" || fail "could not list vercel-preview's secrets"
  vars="$(list variable)" || fail "could not list vercel-preview's variables"
  if grep -qx VERCEL_TOKEN <<<"$secrets"; then
    echo "secret VERCEL_TOKEN: already set, left as it is"
  else
    printf '%s' "$VERCEL_TOKEN" | gh secret set VERCEL_TOKEN --env vercel-preview --repo "$REPO" > /dev/null 2> "$RUNNER_TEMP/gh.err" || fail "could not set the secret VERCEL_TOKEN"
    echo "secret VERCEL_TOKEN: set from $SOURCE"
  fi
  for v in VERCEL_ORG_ID VERCEL_PROJECT_ID; do
    if grep -qx "$v" <<<"$vars"; then
      echo "variable $v: already set, left as it is"
    else
      gh variable set "$v" --env vercel-preview --repo "$REPO" --body "${!v}" > /dev/null 2> "$RUNNER_TEMP/gh.err" || fail "could not set the variable $v"
      echo "variable $v: set from $SOURCE"
    fi
  done
}

bypass() {
  set -e
  local scopes='WORKFLOW_INSTALL_TOKEN needs Read and write for "Secrets" on a fine-grained token: edit it at https://github.com/settings/personal-access-tokens'
  need_token
  local names pick project bypass from generated
  names="$(repo_secrets)" || fail "could not list the repository's secrets"
  if grep -qx VERCEL_AUTOMATION_BYPASS_SECRET <<<"$names"; then
    echo "repository secret VERCEL_AUTOMATION_BYPASS_SECRET: already set, left as it is"; return 0
  fi
  vercel_auth
  # One JSON object in, its automation bypass (or nothing) out. Anything else, an empty answer
  # included, fails, so a broken answer is never taken for a project without one.
  pick='input | if type == "object" then [.protectionBypass // {} | to_entries[] | select(.value.scope == "automation-bypass") | .key][0] // empty else error("not an object") end'
  project="$(vercel_api GET "/v9/projects/$VERCEL_PROJECT_ID")"
  bypass="$(jq -rn "$pick" <<<"$project" 2>/dev/null)" \
    || { echo "::error::Vercel GET /v9/projects/$VERCEL_PROJECT_ID: the answer is not the project's JSON"; exit 1; }
  from="the project's existing one"
  if [[ -z "$bypass" ]]; then
    generated="$(vercel_api PATCH "/v1/projects/$VERCEL_PROJECT_ID/protection-bypass" '{"generate":{"note":"Agent runner: view previews"}}')"
    bypass="$(jq -rn "$pick" <<<"$generated" 2>/dev/null)" \
      || { echo "::error::Vercel PATCH /v1/projects/$VERCEL_PROJECT_ID/protection-bypass: the answer is not JSON"; exit 1; }
    from="one generated now"
    [[ -n "$bypass" ]] || { echo "::error::Vercel generated no Protection Bypass for Automation"; exit 1; }
  fi
  echo "::add-mask::$bypass"
  printf '%s' "$bypass" | gh secret set VERCEL_AUTOMATION_BYPASS_SECRET --repo "$REPO" > /dev/null 2> "$RUNNER_TEMP/gh.err" \
    || fail "could not set the repository secret VERCEL_AUTOMATION_BYPASS_SECRET"
  echo "repository secret VERCEL_AUTOMATION_BYPASS_SECRET: set from the Vercel project's Protection Bypass for Automation, $from"
}

preview() {
  set -e
  local v list host out code type location
  [[ -n "${VERCEL_AUTOMATION_BYPASS_SECRET:-}" ]] || { echo "::error::the repository has no VERCEL_AUTOMATION_BYPASS_SECRET, so no agent can open a preview past Vercel's login. Run this workflow again: its fill job stores it"; exit 1; }
  for v in VERCEL_TOKEN VERCEL_ORG_ID VERCEL_PROJECT_ID; do
    [[ -n "${!v:-}" ]] || { echo "::error::the $SOURCE environment has no $v"; exit 1; }
  done
  vercel_auth
  list="$(vercel_api GET "/v6/deployments?projectId=$VERCEL_PROJECT_ID&target=preview&state=READY&limit=1")"
  host="$(jq -r 'if type == "object" and (.deployments | type) == "array" then .deployments[0].url // "" else error("not the list") end' <<<"$list" 2>/dev/null)" \
    || { echo "::error::Vercel GET /v6/deployments: the answer is not the project's deployments"; exit 1; }
  if [[ -z "$host" ]]; then
    echo "preview: no preview yet (the project has no READY preview deployment), nothing to open"; return 0
  fi
  [[ "$host" =~ ^[A-Za-z0-9.-]+$ ]] || { echo "::error::Vercel GET /v6/deployments: the newest preview's url is not a host name"; exit 1; }
  (umask 077; printf 'x-vercel-protection-bypass: %s' "$VERCEL_AUTOMATION_BYPASS_SECRET" > "$RUNNER_TEMP/vercel-bypass-header")
  out="$(curl -sS -o /dev/null -H @"$RUNNER_TEMP/vercel-bypass-header" -w '%{http_code}\n%{content_type}\n%{redirect_url}' "https://$host/" 2> "$RUNNER_TEMP/curl.err")" \
    || { echo "::error::preview $host: $(head -1 "$RUNNER_TEMP/curl.err")"; exit 1; }
  { IFS= read -r code; IFS= read -r type; IFS= read -r location; } <<<"$out" || true
  echo "preview $host: $code"
  if [[ "$code" == 200 && "$type" == text/html* ]]; then
    return 0
  elif [[ "$code" == 30? && "$location" == https://vercel.com/sso-api* ]]; then
    echo "::error::preview $host: Vercel answered $code to its login (vercel.com/sso-api), so VERCEL_AUTOMATION_BYPASS_SECRET does not open this project's previews: it is for another project, or was rotated. Delete it (gh secret delete VERCEL_AUTOMATION_BYPASS_SECRET --repo $REPO) and run this workflow again: its fill job stores the project's current one"
  else
    echo "::error::preview $host: wanted 200 and HTML, got $code (${type:-no content type})"
  fi
  exit 1
}

case "${1:-}" in
  read) read_env ;;
  fill) fill ;;
  bypass) bypass ;;
  preview) preview ;;
  *) echo "usage: vercel-bootstrap.sh read|fill|bypass|preview" >&2; exit 2 ;;
esac
