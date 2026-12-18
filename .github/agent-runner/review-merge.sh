#!/usr/bin/env bash
set -euo pipefail

if [[ "${FIRST_CLEAN:-}" != clean ]]; then
  echo "::error title=Not merged::#$PR has no clean file from the first review"; exit 1
fi
if [[ "$HEAD_SHA" != "${REVIEWED_HEAD:-}" ]]; then
  why="its head moved to $HEAD_SHA after the review ended on ${REVIEWED_HEAD:-an unknown commit}, and nothing reviewed the change"
  echo "::error title=Not merged::#$PR: $why"
  echo "Merge: #$PR held, $why" >> "$GITHUB_STEP_SUMMARY"
  gh pr edit "$PR" --repo "$REPO" --add-label needs-owner >/dev/null || true
  gh pr comment "$PR" --repo "$REPO" --body "## 🙋 Needs a person, or a session agent with the owner's say-so, before merging"$'\n\n'"Why: $why ($RUN_URL). Remove \`needs-owner\` and add \`agent-review\` to review it again, or merge it." >/dev/null || true
  exit 1
fi
app=""
revoke() { [[ -z "$app" ]] || curl -q -sS -X DELETE -H "Authorization: Bearer $app" -H "Accept: application/vnd.github+json" "${GITHUB_API_URL:-https://api.github.com}/installation/token" >/dev/null || true; }
trap revoke EXIT
oidc=$(curl -q -sSf -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=claude-code-github-action" | jq -r '.value // empty') || oidc=""
[[ -z "$oidc" ]] || echo "::add-mask::$oidc"
[[ -z "$oidc" ]] || app=$(curl -q -sSf -X POST -H "Authorization: Bearer $oidc" https://api.anthropic.com/api/github/github-app-token-exchange | jq -r '.token // .app_token // empty') || app=""
[[ -z "$app" ]] || echo "::add-mask::$app"
if [[ -n "$app" ]] && GH_TOKEN=$app gh pr merge "$PR" --repo "$REPO" --auto --squash --match-head-commit "$HEAD_SHA"; then
  echo "Merge: auto-merge on for #$PR at $HEAD_SHA, by the workflow" | tee -a "$GITHUB_STEP_SUMMARY"
  exit 0
fi
why="turning on auto-merge failed"; [[ -n "$app" ]] || why="the Claude App's token could not be had"
echo "::error title=Not merged::Nothing holds #$PR, but $why"
echo "Merge: nothing holds #$PR, but $why" >> "$GITHUB_STEP_SUMMARY"
gh pr edit "$PR" --repo "$REPO" --add-label needs-owner >/dev/null || true
gh pr comment "$PR" --repo "$REPO" --body "Nothing holds this pull request, but $why ($RUN_URL). Merge it yourself once the checks pass, or remove \`needs-owner\` and add \`agent-review\` to run the review again." >/dev/null || true
exit 1
