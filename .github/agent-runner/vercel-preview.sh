#!/usr/bin/env bash
# vercel-preview.sh — the steps of agent-vercel-preview.yml that decide something. The settings
# and deploy jobs read this file from the default branch into $RUNNER_TEMP (never from the pull
# request, whose code must not run beside the Vercel token), and run it from there:
#
#   vercel-preview.sh settings   refuses without VERCEL_TOKEN, VERCEL_ORG_ID or VERCEL_PROJECT_ID
#                                (without both IDs vercel pull --yes would link a project of its
#                                own, and deploy would upload the pull request's build to it), then
#                                vercel pull of the Preview settings into $RUNNER_TEMP/settings
#   vercel-preview.sh deploy     vercel deploy --prebuilt (never prod) of the build in the current
#                                folder; writes url= to GITHUB_OUTPUT, failing when it printed none
#   vercel-preview.sh comment    writes the preview's comment on pull request PR of REPO
#                                (`<!-- vercel-preview sha=SHA -->` and URL), editing this
#                                workflow's own comment when there is one
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change the template there.
set -euo pipefail

settings() {
  [[ -n "${VERCEL_TOKEN:-}" ]] || { echo "::error::the vercel-preview environment has no VERCEL_TOKEN secret"; exit 1; }
  local v
  for v in VERCEL_ORG_ID VERCEL_PROJECT_ID; do
    [[ -n "${!v:-}" ]] || { echo "::error::the vercel-preview environment has no $v variable"; exit 1; }
  done
  mkdir -p "$RUNNER_TEMP/settings" && cd "$RUNNER_TEMP/settings"
  vercel pull --yes --environment=preview --token="$VERCEL_TOKEN"
}

deploy() {
  local url
  url="$(vercel deploy --prebuilt --token="$VERCEL_TOKEN" | tail -1)"
  [[ "$url" == https://* ]] || { echo "::error::vercel deploy printed no URL: $url"; exit 1; }
  echo "url=$url" >> "$GITHUB_OUTPUT"
  echo "Preview: $url"
}

comment() {
  local body id
  body="$(printf '<!-- vercel-preview sha=%s -->\nVercel preview of %s: %s' "$SHA" "${SHA:0:7}" "$URL")"
  # Only this workflow's own comment: one anyone else wrote is never edited or trusted.
  id="$(gh api "repos/$REPO/issues/$PR/comments" --paginate \
    --jq '.[] | select(.user.login == "github-actions[bot]" and (.body | startswith("<!-- vercel-preview "))) | .id' | tail -1)"
  if [[ -n "$id" ]]; then
    gh api -X PATCH "repos/$REPO/issues/comments/$id" -f body="$body" > /dev/null
  else
    gh api "repos/$REPO/issues/$PR/comments" -f body="$body" > /dev/null
  fi
}

case "${1:-}" in
  settings|deploy|comment) "$1" ;;
  *) echo "usage: vercel-preview.sh settings|deploy|comment" >&2; exit 2 ;;
esac
