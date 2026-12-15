#!/usr/bin/env bash

set -euo pipefail

mode="${1:-}" issue="${2:-}"
[[ "$mode" =~ ^(blocked-by|blocking|open-blockers)$ && "$issue" =~ ^[0-9]+$ || "$mode" == read && $# -ge 3 ]] \
  || { echo "usage: dependencies.sh blocked-by|blocking|open-blockers <issue number> | read <what> <gh args...>" >&2; exit 2; }
: "${REPO:?REPO (owner/name) is required}"
retry_wait_seconds="${DEPENDENCIES_RETRY_SECONDS:-5}"
read_timeout_seconds="${DEPENDENCIES_READ_TIMEOUT:-20}"
BLOCKED_BY_LINE_POSIX='^[^[:alnum:]_]*blocked by[^[:alnum:]_]*:'
OTHER_REPO_REF_POSIX='([[:alnum:]_.-]+/[[:alnum:]_.-]+)?#[0-9]+'
ISSUE_URL_POSIX='https?://github\.com/([^/[:space:]]+)/([^/[:space:]#]+)/issues/([0-9]+)'
GITHUB_OWNER='^[A-Za-z0-9]([A-Za-z0-9-]{0,37}[A-Za-z0-9])?$'
GITHUB_REPO_NAME='^[A-Za-z0-9_.-]{1,100}$'

err=$(mktemp); trap 'rm -f "$err"' EXIT

cut_off_after_read_timeout_without_timeout_1() {
  local pid watcher rc=0
  "$@" & pid=$!
  ( sleep "$read_timeout_seconds"; kill -TERM "$pid" 2>/dev/null && echo "timed out after ${read_timeout_seconds}s" >&2 ) \
    >/dev/null 2>>"$err" & watcher=$!
  wait "$pid" || rc=$?
  kill "$watcher" 2>/dev/null || true
  wait "$watcher" 2>/dev/null || true
  return "$rc"
}

gh_read_3_tries() {
  local final_codes="" what out try
  [[ "$1" == --404-ok ]] && { final_codes='HTTP 404'; shift; }
  [[ "$1" == --403-404-ok ]] && { final_codes='HTTP 40[34]'; shift; }
  what="$1"; shift
  for try in 1 2 3; do
    : > "$err"
    if out=$(cut_off_after_read_timeout_without_timeout_1 gh "$@" 2>>"$err"); then printf '%s\n' "$out"; return 0; fi
    [[ -n "$final_codes" ]] && grep -qE "$final_codes" "$err" && ! grep -qi 'rate limit' "$err" && return 4
    (( try < 3 )) && sleep "$retry_wait_seconds"
  done
  echo "dependencies.sh: could not read $what: $(tr '\n' ' ' < "$err")" >&2
  return 1
}

api_dependencies_or_none_on_404() {
  local rc=0
  gh_read_3_tries --404-ok "#$issue's $1 dependencies" api "repos/$REPO/issues/$issue/dependencies/$1" --paginate \
    --jq ".[] | (.repository_url // \"\" | sub(\"^.*/repos/\"; \"\")) as \$r | if \$r == \"\" or (\$r | ascii_downcase) == (\"$REPO\" | ascii_downcase) then \"\(.number)\" else \"\(\$r)#\(.number)\" end" || rc=$?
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

lowercase() { tr '[:upper:]' '[:lower:]' <<<"$1"; }

issues_named_on_blocked_by_lines() {
  local lines refs ref
  lines=$(grep_failing_only_on_error -iE "$BLOCKED_BY_LINE_POSIX" <<<"$1") || return 1
  [[ -n "$lines" ]] || return 0
  lines=$(sed -E "s|$ISSUE_URL_POSIX|\\1/\\2#\\3|g" <<<"$lines") || return 1
  refs=$(grep_failing_only_on_error -oE "$OTHER_REPO_REF_POSIX" <<<"$lines") || return 1
  for ref in $refs; do
    if [[ "$ref" == \#* ]]; then echo "${ref#\#}"
    elif [[ "$(lowercase "${ref%#*}")" == "$(lowercase "$REPO")" ]]; then echo "${ref##*#}"
    else echo "$ref"; fi
  done
}

blockers_of_issue_without_itself() {
  local from_api body from_body
  from_api=$(api_dependencies_or_none_on_404 blocked_by) || return 1
  body=$(gh_read_3_tries "#$issue's body" api "repos/$REPO/issues/$issue" --jq '.body // ""') || return 1
  from_body=$(issues_named_on_blocked_by_lines "$body") || return 1
  printf '%s\n' $from_api $from_body | grep_failing_only_on_error -vx "$issue" | sort -u | sed '/^$/d'
}

a_name_github_accepts() {
  local owner=${1%%/*} name=${1#*/}
  [[ "$owner" =~ $GITHUB_OWNER && "$owner" != *--* && "$name" =~ $GITHUB_REPO_NAME && "$name" != . && "$name" != .. ]]
}

case "$mode" in
  read)
    shift
    gh_read_3_tries "$@"
    ;;
  blocked-by)
    blockers_of_issue_without_itself
    ;;
  open-blockers)
    blockers=$(blockers_of_issue_without_itself) || exit 1
    for b in $blockers; do
      if [[ "$b" == *#* ]]; then
        repo=${b%#*} n=${b##*#} name=$b
        if ! a_name_github_accepts "$repo"; then echo "$name(not a repository)"; continue; fi
      else
        repo=$REPO n=$b name="#$b"
      fi
      rc=0
      state=$(gh_read_3_tries --403-404-ok "$name's state" api "repos/$repo/issues/$n" --jq '"\(.state) \(.state_reason // "none")"') || rc=$?
      if (( rc == 4 )); then echo "$name(unreadable)"; continue; fi
      (( rc == 0 )) || exit 1
      read -r bs reason <<<"$state"
      [[ "$bs" == closed && "$reason" == completed ]] || echo "$name($bs, $reason)"
    done
    ;;
  blocking)
    from_api_any_repo=$(api_dependencies_or_none_on_404 blocking) || exit 1
    from_api=$(grep_failing_only_on_error -vF '#' <<<"$from_api_any_repo") || exit 1
    list=$(gh_read_3_tries "the open ready-for-agent issues" issue list --repo "$REPO" --state open --label ready-for-agent \
      --limit 200 --json number,body --jq '.[] | "\(.number) \(.body // "" | @base64)"') || exit 1
    ready_blocked="" ready_numbers=$'\n'
    while read -r n b; do
      [[ -n "$n" ]] || continue
      ready_numbers+="$n"$'\n'
      body=$(base64 -d <<<"$b") || { echo "dependencies.sh: could not decode #$n's body" >&2; exit 1; }
      refs=$(issues_named_on_blocked_by_lines "$body") || exit 1
      [[ $'\n'"$refs"$'\n' == *$'\n'"$issue"$'\n'* ]] && ready_blocked+="$n"$'\n'
    done <<<"$list"
    for n in $from_api; do [[ "$ready_numbers" == *$'\n'"$n"$'\n'* ]] && ready_blocked+="$n"$'\n'; done
    printf '%s\n' $ready_blocked | sort -un | sed '/^$/d'
    ;;
esac
