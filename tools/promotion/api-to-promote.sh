#!/usr/bin/env bash
#
# Names the commit the prod API should deploy (#917, prod by promotion), or
# nothing when prod already runs it.
#
#   bash tools/promotion/api-to-promote.sh
#
# With the repository variable API_PROMOTION, app-deploy-prod.yml no longer
# deploys main after green CI. It runs after each Agent promote run instead and
# deploys the commit this script prints: the newest of main's last COMMITS
# commits whose newest `prod-promoted` status is success (agent-promote.yml
# records it once PROMOTE_COMMAND has moved prod web to that dev-proven commit).
# So the prod API runs the same commit as prod web, and only one dev proved.
#
# Prints the full sha on stdout when that commit's newest `prod-api` status
# is not success yet (app-deploy-prod.yml records it after the deploy), and
# nothing when it is, or when no commit in the window was promoted. Exit 1,
# printing nothing, when the promoted commit's newest `dev-proven` is not
# success (promotion is never trusted alone), or when GitHub cannot be read.
#
# Environment:
#   GH_TOKEN, GITHUB_REPOSITORY   read main's commits and their statuses
#   BRANCH    default main
#   COMMITS   how many of BRANCH's newest commits to search, default 30
set -uo pipefail

BRANCH="${BRANCH:-main}"
COMMITS="${COMMITS:-30}"

die() { echo "api-to-promote: $*" >&2; exit 1; }

shas="$(gh api "repos/$GITHUB_REPOSITORY/commits?sha=$BRANCH&per_page=$COMMITS" -q '.[].sha')" ||
  die "could not read the commits of $BRANCH"

# The newest status of CONTEXT on SHA ("success", "failure", ...), or nothing.
# One page: the API lists a commit's statuses newest first.
newest() {
  gh api "repos/$GITHUB_REPOSITORY/commits/$1/statuses?per_page=100" \
    -q "[.[] | select(.context == \"$2\")][0].state // \"\""
}

for sha in $shas; do
  printf '%s' "$sha" | grep -qE '^[0-9a-f]{40}$' || die "unexpected commit sha: $sha"
  promoted="$(newest "$sha" prod-promoted)" || die "could not read the statuses of $sha"
  [ "$promoted" = success ] || continue
  proven="$(newest "$sha" dev-proven)" || die "could not read the statuses of $sha"
  [ "$proven" = success ] ||
    die "$sha is prod-promoted but its dev-proven is ${proven:-missing}: deploying nothing"
  deployed="$(newest "$sha" prod-api)" || die "could not read the statuses of $sha"
  if [ "$deployed" = success ]; then
    echo "api-to-promote: prod API already runs $sha, the newest promoted commit" >&2
    exit 0
  fi
  echo "api-to-promote: $sha is the newest promoted commit; prod API does not run it yet" >&2
  echo "$sha"
  exit 0
done
echo "api-to-promote: none of $BRANCH's last $COMMITS commits is prod-promoted: deploying nothing" >&2
