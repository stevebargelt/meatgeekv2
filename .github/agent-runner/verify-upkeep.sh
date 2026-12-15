#!/usr/bin/env bash
# verify-upkeep.sh — the plan of agent-verify-upkeep.yml: whether this week's upkeep runs, and on
# which runner.
#
#   verify-upkeep.sh plan    run from a checkout of the default branch with its whole history.
#                            Reads GH_TOKEN, REPO, BRANCH and MACOS_RUNNER (empty: always Linux);
#                            writes run=true|false and runner= to GITHUB_OUTPUT
#
# Skips (run=false) without a verify skill, while the last upkeep's pull request is open, and when
# nothing a user touches changed and no merged pull request found map drift since the last upkeep.
# Exits 1 when the pull requests cannot be listed: skipping on a guess would leave drift unfixed.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change the template there.
set -euo pipefail

plan() {
  shopt -s nullglob
  say() { echo "$1" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"; }
  skip() { say "Upkeep skipped: $1"; echo "run=false" >> "$GITHUB_OUTPUT"; exit 0; }

  skills=(.claude/skills/verify-*/SKILL.md)
  (( ${#skills[@]} )) || skip "this repository has no verify skill (.claude/skills/verify-*/SKILL.md)."

  # One upkeep pull request at a time: a second would stage the same skill, and whichever
  # merged first would leave the other stale.
  if ! open=$(gh pr list --repo "$REPO" --state open --limit 200 --json number,headRefName \
      --jq '.[] | select(.headRefName | startswith("verify/upkeep-")) | "#\(.number)"'); then
    echo "::error::could not list the open pull requests"; exit 1
  fi
  open=$(paste -sd' ' - <<<"$open" | sed 's/^ *//')
  [[ -z "$open" ]] || skip "the last upkeep's pull request is still open ($open)."

  # The last upkeep: the newest commit touching a verify skill (its install, or the
  # commit that wrote it).
  last=$(git log -1 --format=%H -- ':(glob).claude/skills/verify-*/**')
  since=$(git log -1 --format=%cI "$last")
  # What a user touches: every path but the agent's and the docs', and tests.
  changed=$(git log --format='%h %s' "$last..HEAD" -- . \
    ':(exclude).claude' ':(exclude).github' ':(exclude)docs' \
    ':(exclude,glob)**/test/**' ':(exclude,glob)**/tests/**' ':(exclude,glob)**/__tests__/**' \
    ':(exclude,glob)**/e2e/**' ':(exclude,glob)**/*Tests/**' ':(exclude,glob)**/*UITests/**' \
    ':(exclude,glob)**/*.test.*' ':(exclude,glob)**/*.spec.*' ':(exclude,glob)**/*_test.*')
  # A failed lookup fails the plan: skipping on a guess would leave known drift unfixed.
  if ! drift=$(gh pr list --repo "$REPO" --state merged --base "$BRANCH" --limit 200 \
      --search "merged:>=$since" --json number,body \
      --jq '.[] | select((.body // "") | test("verify: map drift, ")) | "#\(.number)"'); then
    echo "::error::could not list the pull requests merged since the last upkeep ($since)"; exit 1
  fi
  drift=$(paste -sd' ' - <<<"$drift" | sed 's/^ *//')
  if [[ -z "$changed" && -z "$drift" ]]; then
    skip "nothing a user touches changed since the last upkeep (${last:0:7}, $since), and no pull request merged since then found map drift."
  fi
  [[ -z "$changed" ]] || say "Changed since the last upkeep (${last:0:7}): $(wc -l <<<"$changed" | tr -d ' ') commits outside .claude/, .github/, docs/ and tests."
  [[ -z "$drift" ]] || say "Map drift found by: $drift"

  # iOS features: the skill names the iOS app or its tools.
  runner=ubuntu-latest
  if grep -rqiE '\biOS\b|\bsimctl\b|\bxcodebuild\b|\bXCUITest\b' .claude/skills/verify-*/ && [[ -n "$MACOS_RUNNER" ]]; then
    runner=$MACOS_RUNNER
  fi
  say "Runner: $runner"
  { echo "run=true"; echo "runner=$runner"; } >> "$GITHUB_OUTPUT"
}

case "${1:-}" in
  plan) plan ;;
  *) echo "usage: verify-upkeep.sh plan" >&2; exit 2 ;;
esac
