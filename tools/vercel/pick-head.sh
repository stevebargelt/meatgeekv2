#!/usr/bin/env bash
#
# Picks the commit web-deploy-prod.yml deploys after a green CI/CD Pipeline run
# (#568, #663): the newest commit on main among the one whose CI just went green
# (CI_SHA) and the green main push runs GitHub lists.
#
#   bash tools/vercel/pick-head.sh MAIN_REF CI_SHA [LISTED_SHA...]
#
# MAIN_REF is main in this clone (which needs full history). LISTED_SHA are the
# head commits of `actions/workflows/ci.yml/runs?branch=main&event=push&status=success`.
# That listing lags (a run green for over 20 minutes can be missing from it) and
# sorts by when a run was created, not by commit order, so neither its first
# entry nor any entry is trusted to be the newest: CI_SHA is always a candidate,
# and the newest is decided by git ancestry. A candidate that is not on MAIN_REF
# (not MAIN_REF or an ancestor of it) is ignored. With no candidate on main it
# picks CI_SHA. Prints the choice and writes sha=<commit> to $GITHUB_OUTPUT when
# that is set. Exit 0 with a pick; non-zero only on a usage error.
set -u

if [ "$#" -lt 2 ]; then
  echo "usage: pick-head.sh MAIN_REF CI_SHA [LISTED_SHA...]" >&2
  exit 2
fi
main_ref="$1"
ci_sha="$2"
shift 2

best=""
for candidate in "$ci_sha" "$@"; do
  [ -n "$candidate" ] || continue
  git merge-base --is-ancestor "$candidate" "$main_ref" 2>/dev/null || continue
  if [ -z "$best" ] || git merge-base --is-ancestor "$best" "$candidate" 2>/dev/null; then
    best="$candidate"
  fi
done

if [ -n "$best" ]; then
  echo "CI'd commit: $ci_sha; newest main commit with a green CI/CD Pipeline: $best"
else
  best="$ci_sha"
  echo "CI'd commit: $ci_sha; no green CI/CD Pipeline commit found on main: picking $best"
fi
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "sha=$best" >> "$GITHUB_OUTPUT"
fi
