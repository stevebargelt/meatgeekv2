#!/usr/bin/env bash

set -euo pipefail

mode="${1:-}" issue="${2:-}"
[[ "$mode" =~ ^(blocked-by|blocking)$ && "$issue" =~ ^[0-9]+$ ]] \
  || { echo "usage: dependencies.sh blocked-by|blocking <issue number>" >&2; exit 2; }
: "${REPO:?REPO (owner/name) is required}"
retry_wait_seconds="${DEPENDENCIES_RETRY_SECONDS:-5}"
BLOCKED_BY_LINE_POSIX='^[^[:alnum:]_]*blocked by[^[:alnum:]_]*:'

err=$(mktemp); trap 'rm -f "$err"' EXIT

gh_read_3_tries() {
  local ok404=0 what out try
  [[ "$1" == --404-ok ]] && { ok404=1; shift; }
  what="$1"; shift
  for try in 1 2 3; do
    if out=$(gh "$@" 2>"$err"); then printf '%s\n' "$out"; return 0; fi
    (( ok404 )) && grep -q 'HTTP 404' "$err" && return 4
    (( try < 3 )) && sleep "$retry_wait_seconds"
  done
  echo "dependencies.sh: could not read $what: $(tr '\n' ' ' < "$err")" >&2
  return 1
}

api_dependencies_or_none_on_404() {
  local rc=0
  gh_read_3_tries --404-ok "#$issue's $1 dependencies" api "repos/$REPO/issues/$issue/dependencies/$1" --paginate --jq '.[].number' || rc=$?
  if (( rc == 4 )); then
    echo "dependencies.sh: $REPO has no issue dependencies API (HTTP 404): counting none there, reading only Blocked by lines" >&2
    return 0
  fi
  return "$rc"
}

grep_failing_only_on_error() {
  local rc=0
  grep "$@" || rc=$?
  (( rc <= 1 )) || { echo "dependencies.sh: grep $* failed (status $rc)" >&2; return 1; }
}

issues_named_on_blocked_by_lines() {
  local lines
  lines=$(grep_failing_only_on_error -iE "$BLOCKED_BY_LINE_POSIX" <<<"$1") || return 1
  [[ -n "$lines" ]] || return 0
  grep_failing_only_on_error -oE '#[0-9]+' <<<"$lines" | tr -d '#'
}

case "$mode" in
  blocked-by)
    from_api=$(api_dependencies_or_none_on_404 blocked_by)
    body=$(gh_read_3_tries "#$issue's body" api "repos/$REPO/issues/$issue" --jq '.body // ""') || exit 1
    from_body=$(issues_named_on_blocked_by_lines "$body")
    printf '%s\n' $from_api $from_body | grep_failing_only_on_error -vx "$issue" | sort -un | sed '/^$/d'
    ;;
  blocking)
    from_api=$(api_dependencies_or_none_on_404 blocking)
    list=$(gh_read_3_tries "the open ready-for-agent issues" issue list --repo "$REPO" --state open --label ready-for-agent \
      --limit 200 --json number,body --jq '.[] | "\(.number) \(.body // "" | @base64)"') || exit 1
    from_body=""
    while read -r n b; do
      [[ -n "$n" ]] || continue
      body=$(base64 -d <<<"$b") || { echo "dependencies.sh: could not decode #$n's body" >&2; exit 1; }
      refs=$(issues_named_on_blocked_by_lines "$body")
      [[ $'\n'"$refs"$'\n' == *$'\n'"$issue"$'\n'* ]] && from_body+="$n"$'\n'
    done <<<"$list"
    printf '%s\n' $from_api $from_body | sort -un | sed '/^$/d'
    ;;
esac
