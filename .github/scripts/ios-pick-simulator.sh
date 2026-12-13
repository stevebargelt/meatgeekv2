#!/usr/bin/env bash
# ios.yml (#916): the simulator every macOS job of the iOS workflow uses. The
# iPhone named $IOS_SIMULATOR on the iOS runtime that matches the selected
# Xcode's simulator SDK (what `OS=latest` means locally). Fails, listing what
# the image has, rather than falling back to another device or runtime.
# Writes udid=<id> to $GITHUB_OUTPUT.
set -euo pipefail

: "${IOS_SIMULATOR:?IOS_SIMULATOR names the simulator, e.g. iPhone 17}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is the step output file}"

sdk="$(xcrun --sdk iphonesimulator --show-sdk-version)"
runtime="$(xcrun simctl list runtimes -j | jq -r --arg sdk "$sdk" '
  [.runtimes[] | select(.platform == "iOS" and .isAvailable
     and (.version == $sdk or (.version | startswith($sdk + "."))))]
  | first | .identifier // empty')"
if [ -z "$runtime" ]; then
  echo "::error::No available iOS $sdk simulator runtime for $(xcodebuild -version | head -1). Installed runtimes:"
  xcrun simctl list runtimes
  exit 1
fi
udid="$(xcrun simctl list devices available -j | jq -r --arg rt "$runtime" --arg name "$IOS_SIMULATOR" '
  [.devices[$rt][]? | select(.name == $name)] | first | .udid // empty')"
if [ -z "$udid" ]; then
  echo "::error::No available '$IOS_SIMULATOR' simulator on $runtime. Available devices:"
  xcrun simctl list devices available
  exit 1
fi
echo "Simulator: $IOS_SIMULATOR, iOS $sdk ($runtime), id $udid"
echo "udid=$udid" >> "$GITHUB_OUTPUT"
