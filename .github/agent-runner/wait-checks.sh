#!/usr/bin/env bash
# wait-checks.sh — wait for a pull request's required checks, and only those.
#
#   .github/agent-runner/wait-checks.sh <pr> [--check <name>]... [--limit-minutes <n>]
#
# Exit 0: every required check passed. Exit 1: one failed or was cancelled (the failing
# checks of the whole pull request are printed). Exit 2: the time limit ran out, or the
# pull request or its checks could not be read (printed at once, never waited out).
#
# Reads with CHECKS_TOKEN when it is set: the workflow's own token, given `checks: read`.
# On a private repository the Claude App's token (GH_TOKEN in an agent run) gets HTTP 403
# on check runs, and every poll read as "not started" until the limit.
#
# Which checks: each --check, else WAIT_CHECKS (space-separated), else the base branch's
# required status checks, else `check`. Many apps require one aggregate job (`check`) that
# GitHub creates only after the jobs it gathers finish, so `gh pr checks --watch --required`
# exits at once with "no required checks reported": this waits until the check exists.
# An aggregate that passes in seconds is normal: it only reads its needed jobs' results.
# Optional workflows (an iOS build, a deploy preview) are never waited on.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change the template there.
set -euo pipefail

if [[ -n "${CHECKS_TOKEN:-}" ]]; then export GH_TOKEN="$CHECKS_TOKEN"; fi

pr="${1:-}"
[[ "$pr" =~ ^[0-9]+$ ]] || { echo "usage: wait-checks.sh <pr> [--check <name>]... [--limit-minutes <n>]" >&2; exit 2; }
shift
names=""
limit=45
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) names="$names $2"; shift 2 ;;
    --limit-minutes) limit="$2"; shift 2 ;;
    *) echo "wait-checks.sh: unknown argument $1" >&2; exit 2 ;;
  esac
done

if [[ -z "${names// /}" ]]; then names="${WAIT_CHECKS:-}"; fi
if [[ -z "${names// /}" ]]; then
  base=$(gh pr view "$pr" --json baseRefName --jq .baseRefName) \
    || { echo "CANNOT READ pull request #$pr"; exit 2; }
  # A failed `gh api` (an App token gets 403 here) prints its error body to stdout and ignores
  # --jq: use the answer only when the call succeeds and it reads as check names (no `{`, `"`
  # or `:`), so an error falls through to `check` instead of waiting on JSON until the deadline.
  if out=$(gh api "repos/{owner}/{repo}/branches/$base/protection/required_status_checks" \
    --jq '[.contexts[]] | join(" ")' 2>/dev/null) && [[ "$out" != *['{":']* ]]; then
    names="$out"
  fi
fi
if [[ -z "${names// /}" ]]; then names="check"; fi
echo "waiting on: $names (limit ${limit} min)"

deadline=$(( $(date +%s) + limit * 60 ))
last=""
errf=$(mktemp); trap 'rm -f "$errf"' EXIT
while :; do
  # A read that fails is not "missing": a denied one (a 401, 403 or 404) never passes, so
  # it stops here with the error instead of waiting the limit out. The one failure that is
  # "missing" is `gh pr checks` saying "no checks reported" before the first check starts.
  # A JSON list on stdout is a read whatever the exit code (gh exits 8 on pending checks).
  json=$(gh pr checks "$pr" --json name,bucket,link 2>"$errf") || true
  if ! jq -e 'type == "array"' >/dev/null 2>&1 <<<"$json"; then
    err="$(cat "$errf") $json"
    if [[ "$err" != *"no checks reported"* ]]; then
      echo "CANNOT READ the checks of #$pr, so they cannot be waited on: $err"
      echo "An agent run reads them with CHECKS_TOKEN, the workflow's token with checks: read."
      exit 2
    fi
    json='[]'
  fi
  missing=""; pending=""; failed=""
  for n in $names; do
    b=$(jq -r --arg n "$n" '[.[] | select(.name == $n) | .bucket] | if length == 0 then "missing" elif any(. == "fail" or . == "cancel") then "fail" elif any(. == "pending") then "pending" else "pass" end' <<<"$json")
    if [[ "$b" == missing ]]; then missing="$missing $n"
    elif [[ "$b" == pending ]]; then pending="$pending $n"
    elif [[ "$b" == fail ]]; then failed="$failed $n"
    fi
  done
  state="missing:${missing:- -} pending:${pending:- -} failed:${failed:- -}"
  if [[ "$state" != "$last" ]]; then echo "$(date -u +%H:%M:%S) $state"; last="$state"; fi
  if [[ -n "$failed" ]]; then
    echo "FAILED:$failed"
    echo "Failing checks on the pull request:"
    jq -r '.[] | select(.bucket == "fail" or .bucket == "cancel") | "  \(.name) (\(.bucket)): \(.link)"' <<<"$json"
    exit 1
  fi
  if [[ -z "$missing" && -z "$pending" ]]; then echo "PASSED:$names"; exit 0; fi
  if (( $(date +%s) >= deadline )); then
    echo "TIMED OUT after ${limit} min: still $state"
    exit 2
  fi
  sleep 30
done
