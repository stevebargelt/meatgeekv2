#!/usr/bin/env bash
# mention-not-run.sh — agent-mention.yml's failure when Claude did not answer an @claude (CAUSE from
# agent-ran.sh is not `ran`): it comments where it was asked, saying why and the way on, and fails.
# A review on a pull request whose branch predates a change to the workflow on the default branch
# runs the older copy, which the action refuses (Kit #103): it starts agent-update-branch for PR,
# and asking again once that merge is pushed works. A comment in a pull request's conversation is
# an issue_comment, which runs the default branch's copy, so no PR is named for it: merging its
# branch would not help, and asking again does.
#
#   bash "$RUNNER_TEMP/agent-runner/mention-not-run.sh"
#
# Environment: REPO, NUMBER (the issue or pull request asked on), PR (empty for an issue_comment),
# CAUSE, WHY, DEFAULT_BRANCH, RUN_URL, UPDATE_URL, RUNNER_TEMP. Always exits 1.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change it there.

set -euo pipefail

why=${WHY:-The check that Claude ran did not finish, so Claude may not have run.}
{
  echo "Claude did not answer this: $why ($RUN_URL)"; echo
  case "${CAUSE:-}" in
    behind)
      if [[ -z "${PR:-}" ]]; then
        echo "Ask again: the next run uses \`$DEFAULT_BRANCH\`'s copy."
      elif gh workflow run agent-update-branch.yml --repo "$REPO" --ref "$DEFAULT_BRANCH" -f pr="$PR"; then
        echo "An agent is merging \`$DEFAULT_BRANCH\` into this branch ($UPDATE_URL). Ask again once that merge is pushed. If the branch conflicts and the agent cannot resolve it, it says so here."
      else
        echo "Merge \`$DEFAULT_BRANCH\` into this branch (\`gh pr update-branch $PR\`, or resolve its conflicts), then ask again."
      fi ;;
    changes-workflow)
      echo "This pull request changes the workflow itself. Stage the change as the whole file under \`.github/staged-workflows/\` instead (the merge installs it), then ask again." ;;
    *)
      echo "Ask again. If it ends the same way, read the run's log." ;;
  esac
} > "$RUNNER_TEMP/not-run.md"
gh issue comment "$NUMBER" --repo "$REPO" --body-file "$RUNNER_TEMP/not-run.md"
echo "::error title=Claude did not run::$why"
exit 1
