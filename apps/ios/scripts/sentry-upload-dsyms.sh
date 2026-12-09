#!/bin/sh
# Uploads the MeatGeek app's dSYMs to Sentry (#223), so a crash report's
# frames show a function, file and line. The app target's "Upload dSYMs to
# Sentry" Run Script phase runs it after the build.
#
# - The widget extension's dSYM is in the same folder (#845): MeatGeekWidgets
#   builds dSYMs in Debug and Release into the build directory the app shares,
#   and the app target depends on it, so MeatGeekWidgets.appex.dSYM is there
#   before this runs and the one upload of the folder covers both.
# - It does nothing when SENTRY_ORG or SENTRY_PROJECT is empty: they come from
#   the gitignored Config/Sentry.local.xcconfig, so CI and any Mac without
#   that file skip the upload.
# - The `sentry` CLI reads SENTRY_ORG and SENTRY_PROJECT from the environment
#   (Xcode exports every build setting to a Run Script phase) and its token
#   from ~/.sentryclirc. No token is ever a build setting, exported or echoed
#   here: Xcode's build log records every setting it exports.
# - A missing CLI or a failed upload is a build warning, never an error.
#
# Usage (from the Run Script phase): "$SRCROOT/scripts/sentry-upload-dsyms.sh"
# Reads DWARF_DSYM_FOLDER_PATH, SENTRY_ORG and SENTRY_PROJECT.

if [ -z "${SENTRY_ORG:-}" ] || [ -z "${SENTRY_PROJECT:-}" ]; then
  echo "Sentry dSYM upload skipped: SENTRY_ORG or SENTRY_PROJECT is empty (no Config/Sentry.local.xcconfig)."
  exit 0
fi

# Homebrew's sentry CLI; Xcode's script PATH leaves /opt/homebrew/bin out.
PATH="/opt/homebrew/bin:$PATH"
export PATH

if ! command -v sentry >/dev/null 2>&1; then
  echo "warning: Sentry dSYM upload skipped: no sentry CLI on PATH or in /opt/homebrew/bin."
  exit 0
fi

# `${VAR:?}` would exit the shell non-zero and fail the build; a warning instead.
if [ -z "${DWARF_DSYM_FOLDER_PATH:-}" ]; then
  echo "warning: Sentry dSYM upload skipped: DWARF_DSYM_FOLDER_PATH is empty."
  exit 0
fi

if ! sentry debug-files upload --include-sources "$DWARF_DSYM_FOLDER_PATH"; then
  echo "warning: Sentry dSYM upload failed; crash reports from this build will not be symbolicated."
fi
exit 0
