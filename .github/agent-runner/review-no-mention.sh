#!/usr/bin/env bash
set -euo pipefail
since=${REVIEW_SINCE:?}
bodies=$(
  {
    gh api --paginate "repos/$REPO/pulls/$PR/reviews" --jq ".[] | select(.user.login == \"claude[bot]\" and .submitted_at >= \"$since\") | .body"
    gh api --paginate "repos/$REPO/pulls/$PR/comments" --jq ".[] | select(.user.login == \"claude[bot]\" and .created_at >= \"$since\") | .body"
    gh api --paginate "repos/$REPO/issues/$PR/comments" --jq ".[] | select(.user.login == \"claude[bot]\" and .created_at >= \"$since\") | .body"
  }
)
if grep -qi '@claude' <<<"$bodies"; then
  echo "::error title=Review wrote @claude::the reviewer wrote @claude on #$PR, which starts another agent run"
  exit 1
fi
