#!/usr/bin/env bash
set -euo pipefail

[[ "${SCRUB:-}" != failure ]] || { echo "::error::The Claude token could not be taken out of the transcript, so the transcript is not saved"; exit 1; }
[[ -f "${EXECUTION_FILE:-}" ]] || { echo "no transcript"; exit 0; }
[[ -n "${KEY:-}" ]] || { echo "::warning::AGENT_LOG_KEY is not set, so the transcript is not saved"; exit 0; }
case "$RUNNER_OS-$RUNNER_ARCH" in
  Linux-X64) p=linux-amd64 ;; Linux-ARM64) p=linux-arm64 ;; macOS-ARM64) p=darwin-arm64 ;; *) p=darwin-amd64 ;;
esac
curl -fsSL "https://github.com/FiloSottile/age/releases/download/v1.2.1/age-v1.2.1-$p.tar.gz" | tar -xz -C "$RUNNER_TEMP"
"$RUNNER_TEMP/age/age" -r "$KEY" -o "$RUNNER_TEMP/transcript.json.age" "$EXECUTION_FILE"
