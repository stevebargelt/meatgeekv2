#!/usr/bin/env bash

set -euo pipefail

api=${GITHUB_API_URL:-https://api.github.com}/repos/$REPO/
[[ "${NUMBER:-}" =~ ^[0-9]+$ ]] || { echo "::error::no pull request number: '${NUMBER:-}'" >&2; exit 1; }
path=${REQUEST#"$api"}
if [[ "$path" == "$REQUEST" ]] || ! [[ "$path" =~ ^(issues/comments/[0-9]+|pulls/comments/[0-9]+|pulls/$NUMBER/reviews/[0-9]+)$ ]]; then
  echo "::error::not a request on this repository's pull request $NUMBER: $REQUEST" >&2; exit 1
fi
req=$(gh api "repos/$REPO/$path")
body=$(jq -r '.body // ""' <<< "$req")
login=$(jq -r '.user.login // ""' <<< "$req")
url=$(jq -r '.html_url // ""' <<< "$req")
case "$path" in
  issues/*) on=$(jq -r '.issue_url // "" | sub(".*/"; "")' <<< "$req") ;;
  pulls/comments/*) on=$(jq -r '.pull_request_url // "" | sub(".*/"; "")' <<< "$req") ;;
  *) on=$NUMBER ;;
esac
[[ "$on" == "$NUMBER" ]] || { echo "::error::$url is not on pull request $NUMBER" >&2; exit 1; }
[[ "$body" == *@claude* ]] || { echo "::error::$url no longer asks @claude" >&2; exit 1; }
perm=$(gh api "repos/$REPO/collaborators/$login/permission" --jq .permission 2>/dev/null) || perm=""
case "$perm" in
  admin|maintain|write) ;;
  *) echo "::error::$login may not ask Claude here (permission: ${perm:-none})" >&2; exit 1 ;;
esac

delim="EOF_$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
echo "url=$url"
echo "prompt<<$delim"
cat <<EOF
This request on pull request #$NUMBER was not run when it was made: its branch was pushed to
after the request, and claude-code-action runs only on the version a request saw. This is
attempt $ATTEMPT of 3, on the branch's new head.

1. Check the branch out: \`gh pr checkout $NUMBER\`. Read what was pushed since the request
   before you start, so nothing is done twice.
2. Do what the request asks, as you would have when it was made, pushing to that branch.
3. Answer it on the pull request (\`gh pr comment $NUMBER\`), starting with a link to the request
   ($url).

The request, from $login:

$body
EOF
echo "$delim"
