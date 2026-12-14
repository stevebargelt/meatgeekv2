#!/usr/bin/env bash
# review-no-merge.sh — merging is the workflow's, never the agent's (meatgeekv2 #961: the
# reviewer merged a held pull request before "Enforce the holds" ran, and that step then did
# nothing). A PreToolUse hook on Bash: it refuses a command whose text names a merge or
# auto-merge (gh pr merge, with flags before merge or quotes inside it too, a gh alias for it, the
# REST merge endpoints, the GraphQL mutations), a git push to the base branch (or main or master),
# and anything it cannot read. It reads the command's text, so it is a guard against a slip, not
# a sandbox: a merge inside a script file the agent writes and then runs gets past it, and
# review-enforce.sh fails the run on a merge that got past it. The workflow's own step merges,
# after the holds (Merge when nothing holds).
#
#   bash "$RUNNER_TEMP/review-no-merge.sh"     each reviewer's PreToolUse hook on Bash, reading
#                                              the hook's JSON on stdin; exit 2 refuses
#
# agent-review.yml runs the base branch's copy, which review-rules.sh puts in RUNNER_TEMP, so a
# pull request cannot change the script that guards its review. The second reviewer's hook runs
# the copy read again after the first reviewer stopped (the first could write to RUNNER_TEMP).
# (The read uses the checkout's git, which a reviewer could also change: issue #203.)
# Installed beside the other
# runner scripts by the Kit's runners/github-actions/bin/install-agent-action; change the
# template there. Tested by the Kit's runners/github-actions/bin/test-install-workflows.

cmd=$(jq -r '.tool_input.command // ""' 2>/dev/null) \
  || { echo "Refused: the merge guard could not read this command." >&2; exit 2; }
# Quotes and backslashes out first, so gh pr "merge" reads as gh pr merge.
flat=$(tr -d "\"'\\\\" <<<"$cmd")
# A word, then its flags (each with an optional value), then the subcommand: gh pr --repo o/r merge.
flags='([[:space:]]+-[^[:space:]]+([[:space:]]+[^-[:space:]][^[:space:]]*)?)*[[:space:]]+'
end='([[:space:];&|)]|$)'
if grep -qiE "(^|[^[:alnum:]_-])pr${flags}merge${end}|pulls/[^[:space:]]*/merge|/merges([^[:alnum:]_]|$)|enablePullRequestAutoMerge|mergePullRequest|enqueuePullRequest|mergeBranch" <<<"$flat"; then
  echo "Refused: merging a pull request or turning on auto-merge is the workflow's, never the agent's. Mark it ready with gh pr ready when the review is clean; the workflow merges it after enforcing the holds." >&2
  exit 2
fi
for b in main master ${BASE:-}; do
  b=$(sed 's/[][\.*^$+?(){}|/]/\\&/g' <<<"$b")
  if grep -qE "(^|[^[:alnum:]_-])git${flags}push[[:space:]]([^;&|]*[[:space:]])?(\+?[^[:space:];&|:]*:)?\+?(refs/heads/)?${b}${end}" <<<"$flat"; then
    echo "Refused: pushing to the base branch is a merge, and merging is the workflow's, never the agent's. Push to the pull request's own branch." >&2
    exit 2
  fi
done
exit 0
