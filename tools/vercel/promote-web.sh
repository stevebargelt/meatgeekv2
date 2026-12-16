#!/usr/bin/env bash
#
# Promotes the web app's staged production build of one commit to production
# (#917, prod by promotion). The web half of the prod environment's
# PROMOTE_COMMAND, which agent-promote.yml's promote job runs for a commit dev
# proved, with SHA and PROMOTE_SECRET set.
#
#   bash tools/vercel/promote-web.sh SHA
#
# web-deploy-prod.yml, with the repository variable WEB_PROMOTION set to true,
# builds each green main commit with production settings and deploys it with
# --skip-domain: a production deployment that serves nothing on the production
# domain yet. It records that deployment's URL as the commit status
# `web-staged`. This script reads the newest successful `web-staged` of SHA and
# runs `vercel promote` on it, which points the production domain at that same
# build (no rebuild), then reads production's /version.json until it reports
# SHA. So prod web only ever serves a staged build of a commit dev proved;
# that it is the very build dev's proof ran against waits on web-acceptance
# proving the staged build (#917, not yet built).
#
# Refuses (exit 1, nothing promoted) when SHA has no successful web-staged, or
# its URL is not an https://*.vercel.app deployment. Exit 0 when production
# already serves SHA. Exit 1 when vercel promote fails, or production does not
# report SHA after POLLS checks WAIT seconds apart.
#
# Environment:
#   GH_TOKEN, GITHUB_REPOSITORY   read the commit's statuses
#   VERCEL_TOKEN, VERCEL_ORG_ID, VERCEL_PROJECT_ID
#                 the project's; when VERCEL_TOKEN is empty they are read from
#                 PROMOTE_SECRET's dotenv lines (KEY=value), those three only
#   VERSION_URL   default https://meatgeekv2-web.vercel.app/version.json
#   VERCEL        the CLI, default `npx --yes vercel@68.2.0` (web-deploy-prod.yml's pin)
#   POLLS, WAIT, SLEEP   default 30, 10, sleep
# Never prints the token.
set -uo pipefail

if [ "$#" -ne 1 ] || ! printf '%s' "$1" | grep -qE '^[0-9a-f]{40}$'; then
  echo "usage: promote-web.sh SHA (a full 40-character commit sha)" >&2
  exit 2
fi
sha="$1"
VERSION_URL="${VERSION_URL:-https://meatgeekv2-web.vercel.app/version.json}"
VERCEL="${VERCEL:-npx --yes vercel@68.2.0}"
POLLS="${POLLS:-30}"
WAIT="${WAIT:-10}"
SLEEP="${SLEEP:-sleep}"

die() { echo "promote-web: $*" >&2; exit 1; }

if [ -z "${VERCEL_TOKEN:-}" ] && [ -n "${PROMOTE_SECRET:-}" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      VERCEL_TOKEN=*) VERCEL_TOKEN="${line#*=}" ;;
      VERCEL_ORG_ID=*) VERCEL_ORG_ID="${line#*=}" ;;
      VERCEL_PROJECT_ID=*) VERCEL_PROJECT_ID="${line#*=}" ;;
    esac
  done <<< "$PROMOTE_SECRET"
fi
[ -n "${VERCEL_TOKEN:-}" ] || die "no VERCEL_TOKEN (nor one in PROMOTE_SECRET): nothing promoted"
[ -n "${VERCEL_ORG_ID:-}" ] && [ -n "${VERCEL_PROJECT_ID:-}" ] ||
  die "no VERCEL_ORG_ID or VERCEL_PROJECT_ID: nothing promoted"
export VERCEL_ORG_ID VERCEL_PROJECT_ID

served() {
  curl --fail --silent --location --max-time 30 "$VERSION_URL" 2>/dev/null |
    jq -r '.sha? // empty' 2>/dev/null | tr 'A-F' 'a-f'
}

# One page is enough: the API lists a commit's statuses newest first, so the
# newest web-staged is on the first 100 unless 100 newer statuses came after
# it. Then this refuses (nothing promoted), which fails safe.
url="$(gh api "repos/$GITHUB_REPOSITORY/commits/$sha/statuses?per_page=100" \
  -q '[.[] | select(.context == "web-staged")][0] | select(.state == "success") | .target_url // empty')" ||
  die "could not read the statuses of $sha: nothing promoted"
[ -n "$url" ] || die "no staged web build of $sha (no successful web-staged status): nothing promoted"
printf '%s' "$url" | grep -qE '^https://[a-z0-9-]+\.vercel\.app/?$' ||
  die "web-staged of $sha names $url, which is not a vercel.app deployment URL: nothing promoted"

now="$(served)"
if [ "$now" = "$sha" ]; then
  echo "promote-web: production already serves $sha"
  exit 0
fi

echo "promote-web: promote $url ($sha); production serves ${now:-an unknown commit}"
# shellcheck disable=SC2086 # VERCEL is a command with its arguments
$VERCEL promote "$url" --yes --token="$VERCEL_TOKEN" || die "vercel promote failed for $url"

i=0
while [ "$i" -lt "$POLLS" ]; do
  i=$((i + 1))
  now="$(served)"
  if [ "$now" = "$sha" ]; then
    echo "promote-web: production serves $sha ($VERSION_URL)"
    exit 0
  fi
  [ "$i" -lt "$POLLS" ] && $SLEEP "$WAIT"
done
die "production still serves ${now:-an unknown commit} after $POLLS checks, not $sha"
