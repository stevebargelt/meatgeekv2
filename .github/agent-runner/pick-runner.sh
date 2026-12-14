#!/usr/bin/env bash
# pick-runner.sh — prints the runner an agent run on an issue or a pull request goes on: MACOS_RUNNER
# for work that touches the iOS app, else ubuntu-latest (the Kit's docs/adr/0002).
#
#   .github/agent-runner/pick-runner.sh issue <n>
#   .github/agent-runner/pick-runner.sh pr <n>
#
# Environment: REPO; MACOS_RUNNER (empty: always Linux); MACOS_PATHS (an extended regex of the iOS
# app's paths); MACOS_ALWAYS (true: all of the app's agent work runs on MACOS_RUNNER,
# AGENT_RUNNER=macos). For an issue, macOS only when the issue (title, body, labels, comments)
# names a path inside the iOS app or Swift work (MACOS_WORDS); for a pull request, only when it changes
# source under the iOS app's paths, or its diff is too large to list. A miss is caught by the app's
# iOS CI.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change it there.

set -euo pipefail

kind="${1:-}" n="${2:-}"
[[ "$kind" =~ ^(issue|pr)$ && "$n" =~ ^[0-9]+$ ]] || { echo "usage: pick-runner.sh issue|pr <number>" >&2; exit 2; }
# Swift work by name. Not a bare "ios": infra and CI issues name ios.yml or iOS alerts
# (meatgeekv2 #740, #718 got macOS for that).
MACOS_WORDS='\.swift\b|\b(swiftui|xcodebuild|xcodeproj|xctest|testflight)\b'

runner=ubuntu-latest
if [[ -n "${MACOS_RUNNER:-}" && "$kind" == pr ]]; then
  if files=$(gh pr diff "$n" --repo "$REPO" --name-only 2>/dev/null); then
    # Only source changes there: a generated spec or config file (yaml, json, md) under
    # the iOS paths needs no Xcode (meatgeekv2 #739, #722: an hour of macOS, no xcodebuild).
    grep -E "$MACOS_PATHS" <<<"$files" | grep -vE '\.(ya?ml|json|md)$' | grep -q . && runner=$MACOS_RUNNER || true
  else
    runner=$MACOS_RUNNER   # the diff is too large to list: assume iOS
  fi
elif [[ -n "${MACOS_RUNNER:-}" ]]; then
  text=$(gh api "repos/$REPO/issues/$n" --jq '[.title, (.body // ""), (.labels[].name)] | join("\n")')
  text+=$'\n'$(gh api "repos/$REPO/issues/$n/comments" --paginate --jq '.[].body')
  paths="${MACOS_PATHS:-}"
  grep -qiE "${paths:+${paths//^/}|}$MACOS_WORDS" <<<"$text" && runner=$MACOS_RUNNER || true
fi
[[ -z "${MACOS_RUNNER:-}" || "${MACOS_ALWAYS:-}" != true ]] || runner=$MACOS_RUNNER
echo "$runner"
