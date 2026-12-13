#!/usr/bin/env bash
# ios.yml (#916): fails unless every named test target ran at least one test in
# the result bundle, and fails if MeatGeekLiveUITests ran at all. A scheme or
# test plan edit that drops a target would otherwise still pass. Writes each
# target's count and result to the run summary and, when a UI test bundle ran,
# how many starvation retries its tests made (#927).
#
# Usage: ios-check-targets.sh <result bundle> <target>...
set -euo pipefail

bundle="${1:?usage: ios-check-targets.sh <result bundle> <target>...}"
shift
if [ "$#" -eq 0 ]; then
  echo "::error::ios-check-targets.sh: name at least one target."
  exit 2
fi
if [ ! -d "$bundle" ]; then
  echo "::error::No result bundle at $bundle: xcodebuild did not get as far as testing."
  exit 1
fi

json="$(mktemp)"
xcrun xcresulttool get test-results tests --path "$bundle" --compact > "$json"
counts="$(jq -r '
  [.testNodes[] | .. | objects
    | select(.nodeType == "Unit test bundle" or .nodeType == "UI test bundle")
    | "\(.name)\t\(.nodeType)\t\([.. | objects | select(.nodeType == "Test Case")] | length)\t\(.result)"]
  | .[]' "$json")"
{
  echo "### iOS tests ($(basename "$bundle"))"
  echo
  echo '| Target | Kind | Tests | Result |'
  echo '|---|---|---|---|'
  printf '%s\n' "$counts" | awk -F'\t' 'NF == 4 { printf "| %s | %s | %s | %s |\n", $1, $2, $3, $4 }'
} >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
printf '%s\n' "$counts"

# #927: a UI test that retried after a starved background launch records the
# activity "starved: retried once: <why>". A retry that passes is a pass, but
# the summary shows how many ran, and in which tests.
ui_tests="$(jq -r '
  [.testNodes[] | .. | objects | select(.nodeType == "UI test bundle")
    | .. | objects | select(.nodeType == "Test Case") | .nodeIdentifier // empty] | .[]' "$json")"
if [ -n "$ui_tests" ]; then
  retries=0
  retried=""
  unread=""
  while IFS= read -r test_id; do
    if ! activities="$(xcrun xcresulttool get test-results activities --test-id "$test_id" --path "$bundle" --compact)"; then
      unread="$unread $test_id"
      continue
    fi
    n="$(printf '%s\n' "$activities" | jq '[.. | objects | .title? // empty | strings | select(startswith("starved: retried once"))] | length')"
    if [ "$n" -gt 0 ]; then
      retries=$((retries + n))
      retried="$retried $test_id ($n)"
      printf '%s\n' "$activities" | jq -r '.. | objects | .title? // empty | strings | select(startswith("starved: retried once"))'
    fi
  done <<< "$ui_tests"
  # Could not look is a failure: the count would hide the retries it is for.
  if [ -n "$unread" ]; then
    line="Starvation retries (#927): unknown; could not read the activities of:$unread"
  else
    line="Starvation retries (#927): $retries${retried:+ in$retried}"
  fi
  printf '\n%s\n' "$line" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
  echo "$line"
fi

code=0
if [ -n "${unread:-}" ]; then
  echo "::error::Could not read the activities of:$unread"
  code=1
fi
for target in "$@"; do
  n="$(printf '%s\n' "$counts" | awk -F'\t' -v t="$target" '$1 == t { print $3 }')"
  if [ -z "$n" ] || [ "$n" -eq 0 ]; then
    echo "::error::$target ran no tests."
    code=1
  fi
done
# HAR-169: the live iOS proof signs in to dev; it must never run here.
if printf '%s\n' "$counts" | awk -F'\t' '$1 == "MeatGeekLiveUITests" { found = 1 } END { exit !found }'; then
  echo "::error::MeatGeekLiveUITests ran in the MeatGeek test plan; it belongs to Live.xctestplan only."
  code=1
fi
exit "$code"
