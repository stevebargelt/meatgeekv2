#!/usr/bin/env bash
#
# Names the commit prod should deploy next (#917, prod by promotion), or
# nothing when prod already runs it. The prod API (app-deploy-prod.yml) and
# prod infrastructure (infra-deploy-prod.yml) both use it.
#
#   bash tools/promotion/api-to-promote.sh
#   DEPLOYED_CONTEXT=prod-infra bash tools/promotion/api-to-promote.sh
#
# With the repository variable API_PROMOTION, app-deploy-prod.yml no longer
# deploys main after green CI; with INFRA_PROMOTION, infra-deploy-prod.yml
# applies prod. Each runs after Agent promote and deploys the commit this
# script prints: the newest of main's last COMMITS commits whose newest
# `prod-promoted` status is success (agent-promote.yml records it once
# PROMOTE_COMMAND has moved prod web to that dev-proven commit). So prod runs
# the same commit as prod web, and only one dev proved.
#
# Prints the full sha on stdout when that commit's newest DEPLOYED_CONTEXT
# status is not success yet (the deploying workflow records it), and nothing
# when it is, when it is `error` (the deploy is held for the owner: the prod
# infrastructure apply records it when a gate refuses the plan, and a retry
# would refuse again), when REQUIRE_CONTEXT is set and that commit's newest
# REQUIRE_CONTEXT status is not success (the API waits for prod infrastructure
# to run the commit first), or when no commit in the window was promoted.
# Exit 1, printing nothing, when the promoted commit's newest `dev-proven` is
# not success (promotion is never trusted alone), or when GitHub cannot be read.
#
# Environment:
#   GH_TOKEN, GITHUB_REPOSITORY   read main's commits and their statuses
#   BRANCH            default main
#   COMMITS           how many of BRANCH's newest commits to search, default 30
#   DEPLOYED_CONTEXT  the status the deploying workflow records, default prod-api
#   REQUIRE_CONTEXT   a status that must be success first, default none
set -uo pipefail

BRANCH="${BRANCH:-main}"
COMMITS="${COMMITS:-30}"
DEPLOYED_CONTEXT="${DEPLOYED_CONTEXT:-prod-api}"
REQUIRE_CONTEXT="${REQUIRE_CONTEXT:-}"

die() { echo "api-to-promote: $*" >&2; exit 1; }

# Contexts go into a jq filter below: names only.
printf '%s' "$DEPLOYED_CONTEXT" | grep -qE '^[a-z][a-z0-9-]*$' ||
  die "DEPLOYED_CONTEXT must be a status name like prod-api: $DEPLOYED_CONTEXT"
[ -z "$REQUIRE_CONTEXT" ] || printf '%s' "$REQUIRE_CONTEXT" | grep -qE '^[a-z][a-z0-9-]*$' ||
  die "REQUIRE_CONTEXT must be a status name like prod-infra: $REQUIRE_CONTEXT"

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
  deployed="$(newest "$sha" "$DEPLOYED_CONTEXT")" || die "could not read the statuses of $sha"
  if [ "$deployed" = success ]; then
    echo "api-to-promote: $DEPLOYED_CONTEXT already runs $sha, the newest promoted commit" >&2
    exit 0
  fi
  if [ "$deployed" = error ]; then
    echo "api-to-promote: $DEPLOYED_CONTEXT is held for the owner on $sha, the newest promoted commit: deploying nothing" >&2
    exit 0
  fi
  if [ -n "$REQUIRE_CONTEXT" ]; then
    required="$(newest "$sha" "$REQUIRE_CONTEXT")" || die "could not read the statuses of $sha"
    if [ "$required" != success ]; then
      echo "api-to-promote: $DEPLOYED_CONTEXT waits for $REQUIRE_CONTEXT on $sha (${required:-missing}): deploying nothing" >&2
      exit 0
    fi
  fi
  echo "api-to-promote: $sha is the newest promoted commit; $DEPLOYED_CONTEXT does not run it yet" >&2
  echo "$sha"
  exit 0
done
echo "api-to-promote: none of $BRANCH's last $COMMITS commits is prod-promoted: deploying nothing" >&2
