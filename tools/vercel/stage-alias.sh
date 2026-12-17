#!/usr/bin/env bash
#
# Points the staging host at one commit's staged web build (#917, prod by
# promotion), so Deploy Dev App's web-acceptance proves the very build that
# tools/vercel/promote-web.sh later promotes.
#
#   bash tools/vercel/stage-alias.sh SHA
#
# With the repository variable WEB_PROMOTION, web-deploy-prod.yml deploys each
# green main commit with --skip-domain and records the deployment URL as the
# commit status `web-staged`. A deployment URL is new for every build, so it can
# be neither a sign-in redirect URI nor a CORS origin of the dev API. The
# staging host (STAGING_HOST, default meatgeekv2-web-staging.vercel.app) is
# fixed: it is both, and this script runs `vercel alias set` to point it at
# SHA's staged deployment. app-deploy-dev.yml runs it in web-acceptance, inside
# the acceptance-user-totp concurrency group, so no other run's proof moves the
# host between this and the proof.
#
# web-deploy-prod.yml and Deploy Dev App both start after the same green CI,
# so the staging may still be running: a pending web-staged, or none yet, is
# read again, up to POLLS times WAIT seconds apart. Exit 1 (nothing aliased)
# when the newest web-staged failed, when none succeeded by then, or when its
# URL is not an https://*.vercel.app deployment; exit 1 when the alias fails.
#
# Environment:
#   GH_TOKEN, GITHUB_REPOSITORY   read the commit's statuses
#   VERCEL_TOKEN, VERCEL_ORG_ID, VERCEL_PROJECT_ID   the project's
#   STAGING_HOST  default meatgeekv2-web-staging.vercel.app
#   VERCEL        the CLI, default `npx --yes vercel@68.2.0` (web-deploy-prod.yml's pin)
#   POLLS, WAIT, SLEEP   default 60, 15, sleep (15 minutes)
# Never prints the token.
set -uo pipefail

if [ "$#" -ne 1 ] || ! printf '%s' "$1" | grep -qE '^[0-9a-f]{40}$'; then
  echo "usage: stage-alias.sh SHA (a full 40-character commit sha)" >&2
  exit 2
fi
sha="$1"
STAGING_HOST="${STAGING_HOST:-meatgeekv2-web-staging.vercel.app}"
VERCEL="${VERCEL:-npx --yes vercel@68.2.0}"
POLLS="${POLLS:-60}"
WAIT="${WAIT:-15}"
SLEEP="${SLEEP:-sleep}"

die() { echo "stage-alias: $*" >&2; exit 1; }

[ -n "${VERCEL_TOKEN:-}" ] || die "no VERCEL_TOKEN: nothing aliased"
[ -n "${VERCEL_ORG_ID:-}" ] && [ -n "${VERCEL_PROJECT_ID:-}" ] ||
  die "no VERCEL_ORG_ID or VERCEL_PROJECT_ID: nothing aliased"
export VERCEL_ORG_ID VERCEL_PROJECT_ID

# The newest web-staged of SHA as "STATE URL", or nothing when it has none.
# One page: the API lists a commit's statuses newest first.
newest() {
  gh api "repos/$GITHUB_REPOSITORY/commits/$sha/statuses?per_page=100" \
    -q '[.[] | select(.context == "web-staged")][0] // empty | "\(.state) \(.target_url // "")"'
}

i=0 state="" url=""
while [ "$i" -lt "$POLLS" ]; do
  i=$((i + 1))
  line="$(newest)" || die "could not read the statuses of $sha: nothing aliased"
  state="${line%% *}" url="${line#* }"
  case "$state" in
    success) break ;;
    failure | error) die "web-staged of $sha is $state: nothing aliased" ;;
  esac
  [ "$i" -lt "$POLLS" ] && $SLEEP "$WAIT"
done
[ "$state" = success ] ||
  die "no successful web-staged of $sha after $POLLS checks (last: ${state:-none}): nothing aliased"
printf '%s' "$url" | grep -qE '^https://[a-z0-9-]+\.vercel\.app/?$' ||
  die "web-staged of $sha names $url, which is not a vercel.app deployment URL: nothing aliased"

echo "stage-alias: point $STAGING_HOST at $url ($sha)"
# shellcheck disable=SC2086 # VERCEL is a command with its arguments
$VERCEL alias set "$url" "$STAGING_HOST" --token="$VERCEL_TOKEN" ||
  die "vercel alias set failed for $url"
echo "stage-alias: $STAGING_HOST serves the staged build of $sha"
