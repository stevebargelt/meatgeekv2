#!/usr/bin/env bash
# Did claude-code-action run Claude? It ends its step green without running it when this run's
# copy of the workflow differs from the default branch's ("workflow validation"): a pull request
# whose branch was made before a runner update runs the older copy from its merge ref (Kit #103).
# Run by the step with id `ran` in every workflow that must not pass without Claude; the steps
# after it read what it prints, as lines for $GITHUB_OUTPUT:
#
#   cause=ran               the transcript holds a result: Claude ran
#   cause=behind            the action skipped (no transcript): this run's workflow is not the default branch's,
#                           and the pull request (when there is one) does not change it, so a run
#                           from the default branch's copy (or after merging it in) will work
#   cause=changes-workflow  the action skipped: the pull request itself changes the workflow,
#                           so merging the default branch in does not help
#   cause=no-result         no transcript, or one without a result, for any other reason
#   why=<one sentence>      what happened, for a comment and the job summary (not for ran)
#
# Reads EXECUTION_FILE (the action's execution_file output, empty when it skipped), REPO,
# DEFAULT_BRANCH, PR (empty when the run is not for a pull request), and GitHub's
# GITHUB_WORKFLOW_REF and GITHUB_WORKFLOW_SHA. It never fails: a lookup that fails reads as no-result.
set -uo pipefail

if [[ -n "${EXECUTION_FILE:-}" && -f "$EXECUTION_FILE" ]] &&
   jq -e 'any(.[]?; .type? == "result")' "$EXECUTION_FILE" >/dev/null 2>&1; then
  echo "cause=ran"
  exit 0
fi

# A transcript means the action got past workflow validation and ran Claude, which then did not
# finish: the default branch changing the workflow during a long run is not why, so nothing here
# may read as a skip (that would re-dispatch work Claude may already have pushed).
if [[ -n "${EXECUTION_FILE:-}" && -f "$EXECUTION_FILE" ]]; then
  echo "cause=no-result"
  echo "why=claude-code-action ended without a result in its transcript, so Claude did not finish."
  exit 0
fi

# GITHUB_WORKFLOW_REF is owner/repo/<path>@<ref>.
path="${GITHUB_WORKFLOW_REF:-}"; path="${path#"$REPO"/}"; path="${path%%@*}"
here=$(gh api "repos/$REPO/contents/$path?ref=${GITHUB_WORKFLOW_SHA:-}" --jq .sha 2>/dev/null) || here=""
main=$(gh api "repos/$REPO/contents/$path?ref=$DEFAULT_BRANCH" --jq .sha 2>/dev/null) || main=""

if [[ -n "$path" && -n "$here" && -n "$main" && "$here" != "$main" ]]; then
  if [[ -n "${PR:-}" ]] && gh pr view "$PR" --repo "$REPO" --json files --jq '.files[].path' 2>/dev/null | grep -qxF "$path"; then
    echo "cause=changes-workflow"
    echo "why=claude-code-action skipped without running Claude: this pull request changes $path, and the action runs only a workflow identical to $DEFAULT_BRANCH's (workflow validation)."
  else
    echo "cause=behind"
    echo "why=claude-code-action skipped without running Claude: this run's copy of $path differs from $DEFAULT_BRANCH's, which changed it after this run's commit was made (workflow validation)."
  fi
  exit 0
fi

echo "cause=no-result"
echo "why=claude-code-action ended without a transcript, so Claude did not run."
