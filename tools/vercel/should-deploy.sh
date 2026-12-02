#!/usr/bin/env bash
#
# Decides whether web-deploy-prod.yml deploys the web app to production (#568):
# it does when anything the web build reads (tools/vercel/web-inputs.txt)
# differs between the commit production serves now and HEAD_SHA. Comparing with
# what production serves, not with HEAD_SHA's parent, means a deploy that failed
# or was skipped is caught up by the next one.
#
#   bash tools/vercel/should-deploy.sh VERSION_URL HEAD_SHA
#
# VERSION_URL is production's version.json ({"sha":"<commit>"}); HEAD_SHA is
# the commit to deploy, in this clone (which needs full history). Prints the
# decision and its reason, and writes deploy=true or deploy=false to
# $GITHUB_OUTPUT when that is set. Any doubt deploys: production unreachable,
# version.json without a commit sha, a served commit that is not HEAD_SHA or one
# of its ancestors, or git failing to compare. Exit 0 whatever it decides;
# non-zero only on a usage error.
set -u

if [ "$#" -ne 2 ]; then
  echo "usage: should-deploy.sh VERSION_URL HEAD_SHA" >&2
  exit 2
fi
url="$1"
head="$2"

INPUTS_FILE="$(cd "$(dirname "$0")" && pwd)/web-inputs.txt"
WEB_INPUTS=()
while IFS= read -r path || [ -n "$path" ]; do
  [ -n "$path" ] && WEB_INPUTS+=("$path")
done < "$INPUTS_FILE"

decide() {
  echo "should-deploy: $2"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "deploy=$1" >> "$GITHUB_OUTPUT"
  fi
  exit 0
}

if ! body="$(curl --fail --silent --show-error --location --max-time 30 --retry 2 "$url" 2>&1)"; then
  decide true "could not read $url ($body): deploy $head"
fi
served="$(printf '%s' "$body" | jq -r '.sha? // empty' 2>/dev/null | tr 'A-F' 'a-f')"
if ! printf '%s' "$served" | grep -qE '^[0-9a-f]{40}$'; then
  decide true "$url reports no commit sha (\"$served\"): deploy $head"
fi
if ! git merge-base --is-ancestor "$served" "$head" 2>/dev/null; then
  decide true "production serves $served, which is not in this history (not $head or an ancestor of it): deploy $head"
fi

git diff --quiet "$served" "$head" -- "${WEB_INPUTS[@]}"
status=$?
case "$status" in
  0) decide false "nothing the web build reads changed between $served (production) and $head: skip" ;;
  1) decide true "the web build's inputs changed between $served (production) and $head: deploy $head" ;;
  *) decide true "git could not compare $served and $head (exit $status): deploy $head" ;;
esac
