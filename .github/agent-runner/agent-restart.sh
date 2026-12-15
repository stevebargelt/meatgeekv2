#!/usr/bin/env bash
# agent-restart.sh — agent.yml's restart: pull request PR merged saying "Part of #n", so start the
# agent on the rest of #n, when #n is open, ready-for-agent, not ready-for-human and not already being
# worked, and at most 3 partial pull requests have merged for it. Past 3 it leaves #n for the owner:
# a comment listing the merged partial pull requests and BODY's "Left for the next run", needs-owner
# on, ready-for-agent off.
#
#   .github/agent-runner/agent-restart.sh
#
# Environment: REPO, PR, BODY (the merged pull request's body), DEFAULT_BRANCH, GITHUB_STEP_SUMMARY.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change it there.

set -euo pipefail

for n in $(grep -oiE '(^|[^[:alnum:]_])part of #[0-9]+' <<<"$BODY" | grep -oE '[0-9]+' | sort -un); do
  labels=$(gh api "repos/$REPO/issues/$n" --jq 'select(.state=="open") | ",\([.labels[].name]|join(",")),"')
  [[ "$labels" == *",ready-for-agent,"* && "$labels" != *",agent-working,"* && "$labels" != *",ready-for-human,"* ]] \
    || { echo "#$PR merged; #$n is closed, not ready-for-agent, or already being worked"; continue; }
  merged=$(gh pr list --repo "$REPO" --state merged --limit 200 --json number,body \
    --jq ".[] | select(.body // \"\" | test(\"(?i)\\\\bpart of #$n\\\\b\")) | .number")
  # shellcheck disable=SC2086 # word splitting is the point: one number per word
  merged=$(printf '%s\n' $merged "$PR" | sort -un)
  parts=$(wc -l <<<"$merged" | tr -d ' ')
  if (( parts > 3 )); then
    # At the cap the issue goes to the owner where they look: a comment and needs-owner,
    # and off ready-for-agent, so re-adding that label runs the agent once more.
    echo "#$n has $parts partial pull requests merged: leaving it for the owner" | tee -a "$GITHUB_STEP_SUMMARY"
    # The list ends at the next heading or at the body's closing "🤖 Generated with" line.
    left=$(tr -d '\r' <<<"$BODY" | awk '/^##[[:space:]]+Left for the next run/ {on = 1; next} on && (/^##?[[:space:]]/ || index($0, "🤖") == 1) {exit} on')
    [[ -n "${left//[[:space:]]/}" ]] || left="#$PR has no Left for the next run list."
    {
      printf 'The agent stopped restarting on this issue: %s partial pull requests have merged for it (%s), more than the 3 it restarts on by itself.\n\n' \
        "$parts" "$(sed 's/^/#/' <<<"$merged" | paste -sd ' ' - | sed 's/ /, /g')"
      printf 'Left for the next run, from #%s:\n\n%s\n\n' "$PR" "$left"
      printf 'Two ways on:\n\n'
      printf -- '- Add `ready-for-agent` again to run the agent once more on what is left.\n'
      printf -- '- Split what is left into new issues, then close this one as completed, which releases the issues it blocks.\n'
    } | gh issue comment "$n" --repo "$REPO" --body-file -
    gh issue edit "$n" --repo "$REPO" --remove-label ready-for-agent --add-label needs-owner >/dev/null
    continue
  fi
  echo "#$PR merged as part of #$n: starting the agent on the rest" | tee -a "$GITHUB_STEP_SUMMARY"
  gh workflow run agent.yml --repo "$REPO" --ref "$DEFAULT_BRANCH" -f issue="$n"
done
