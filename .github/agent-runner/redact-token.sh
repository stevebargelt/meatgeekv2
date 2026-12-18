#!/usr/bin/env bash
set -euo pipefail

f="$RUNNER_TEMP/claude-login/token"
[[ -s "$f" && -f "${EXECUTION_FILE:-}" ]] || exit 0
t="$(cat "$f")"; t="${t%$'\r'}"
[[ -n "$t" ]] || exit 0
if grep -qF -- "$t" "$EXECUTION_FILE"; then
  T="$t" python3 -c 'import os, sys; t = os.environ["T"]; p = sys.argv[1]; s = open(p, newline="").read(); open(p, "w", newline="").write(s.replace(t, "***"))' "$EXECUTION_FILE"
  if grep -qF -- "$t" "$EXECUTION_FILE"; then
    echo "::error::The transcript still holds the Claude token after the replace, so it must not be saved."
    exit 1
  fi
  echo "::error::The transcript held the Claude token; it is replaced with *** before it is read or saved. Find what printed it."
else
  echo "Claude token: not in the transcript"
fi
