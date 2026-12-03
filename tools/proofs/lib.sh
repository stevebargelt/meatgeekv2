# shellcheck shell=bash
# The shared library of the proof scripts in tools/proofs/ (#660). A proof breaks
# something on dev on purpose, watches what should happen, and puts it back. See
# docs/development/proofs.md.
#
# Source it from a proof that runs under `set -euo pipefail`:
#
#   . "$(dirname "$0")/lib.sh"
#   proof_begin 433.11 "api-success alert"
#   proof_on_restore my_restore      # before the first change, never after
#   proof_call 60 az ...             # every external call has a time limit
#   proof_pass "fired at ..."        # or proof_fail "why"
#
# What it guarantees:
# - Every external command goes through proof_call, which kills it after its
#   time limit, so a hung az or curl shows as a "timed out" line, not silence.
# - The restore function registered with proof_on_restore runs exactly once: when
#   the proof calls proof_restore_now, or on any exit before that (a failed
#   command under `set -e`, proof_fail, Ctrl-C, SIGTERM from a cancelled run).
# - Exactly one result line goes to stdout: "PASS <id> ..." or "FAIL <id> ...".
#   A failed restore turns any result into FAIL. Logs go to stderr.
# - A signal that arrives while the restore runs does not stop it.
# - PROOF_PENDING_FILE, when set, exists while a change is not yet put back.

PROOF_ID="${PROOF_ID:-}"
PROOF_TITLE="${PROOF_TITLE:-}"
PROOF_STEP="start"
PROOF_RESTORE_FN=""
PROOF_RESTORE_DONE=0
PROOF_RESTORING=0
PROOF_RESTORE_RC=0
PROOF_RESULT_PRINTED=0
PROOF_CLEANUP_FN=""

# The clock. Tests set PROOF_FAKE_CLOCK to a file holding epoch seconds;
# proof_sleep then advances that file instead of waiting.
proof_now() {
  if [ -n "${PROOF_FAKE_CLOCK:-}" ]; then
    cat "$PROOF_FAKE_CLOCK"
  else
    date -u +%s
  fi
}

proof_sleep() {
  if [ -n "${PROOF_FAKE_CLOCK:-}" ]; then
    printf '%s\n' "$(( $(cat "$PROOF_FAKE_CLOCK") + $1 ))" > "$PROOF_FAKE_CLOCK"
  else
    sleep "$1"
  fi
}

# Epoch seconds -> 2026-12-02T18:20:00Z (GNU date, then BSD date).
proof_iso() {
  date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ
}

proof_log() {
  printf '%s [%s] %s\n' "$(proof_iso "$(proof_now)")" "$PROOF_STEP" "$*" >&2
}

proof_begin() {
  PROOF_ID="$1"
  PROOF_TITLE="$2"
  trap 'proof__on_exit' EXIT
  trap 'proof__on_signal INT 130' INT
  trap 'proof__on_signal TERM 143' TERM
}

proof_step() {
  PROOF_STEP="$1"
  proof_log "begin"
}

# usage: proof_call <seconds> <command> [args...]
# Runs an external command (not a shell function) with a time limit. Returns its
# status; a command killed at the limit logs "timed out" and returns 124.
proof_call() {
  local secs="$1"
  shift
  proof_call_as "$secs" "$*" "$@"
}

# usage: proof_call_as <seconds> <shown> <command> [args...]
# proof_call that logs <shown> instead of the command line when it times out:
# for a command whose arguments carry a value the log must not (a key id).
proof_call_as() {
  local secs="$1" shown="$2" rc=0
  shift 2
  if command -v timeout >/dev/null 2>&1; then
    timeout -k 10 "$secs" "$@" || rc=$?
  elif command -v gtimeout >/dev/null 2>&1; then
    gtimeout -k 10 "$secs" "$@" || rc=$?
  else
    # macOS without coreutils: perl's alarm kills the exec'd command with SIGALRM.
    perl -e 'alarm shift @ARGV; exec @ARGV or die "exec: $!\n"' "$secs" "$@" || rc=$?
    [ "$rc" -eq 142 ] && rc=124
  fi
  case "$rc" in
    124|137) proof_log "timed out after ${secs}s: ${shown}"; return 124 ;;
  esac
  return "$rc"
}

# usage: proof_require <label> <value> <extended regex>
# A value the proof derived (a host, an id, a token) must be non-empty and have
# the expected shape before anything uses it.
proof_require() {
  local label="$1" value="$2" shape="$3"
  if [ -z "$value" ]; then
    proof_fail "${label} is empty"
  fi
  case "$value" in
    *$'\n'*) proof_fail "${label} is more than one value: $(printf '%s' "$value" | tr '\n' ' ')" ;;
  esac
  if ! printf '%s\n' "$value" | grep -Eq -- "$shape"; then
    proof_fail "${label} does not look right (expected ${shape})"
  fi
}

# usage: proof_wait_until <seconds> <interval> <what> <function> [args...]
# Calls the function until it returns 0 (then returns 0) or the time is up
# (returns 1). The function must time-limit its own calls with proof_call.
proof_wait_until() {
  local secs="$1" every="$2" what="$3" deadline
  shift 3
  deadline=$(( $(proof_now) + secs ))
  while :; do
    if "$@"; then
      return 0
    fi
    if [ "$(proof_now)" -ge "$deadline" ]; then
      proof_log "gave up after ${secs}s waiting for: ${what}"
      return 1
    fi
    proof_sleep "$every"
  done
}

# usage: proof_alerts_since <subscription id> <alert rule id> <ISO time>
# The rule's alerts that started at or after the time, one per line:
# <monitorCondition> <startDateTime> <resolvedDateTime or None>, read from the
# Alerts Management API (the alert state Azure emails about). One page is
# enough: the list is filtered to one stateful rule over one day, and a stateful
# rule opens one alert per fire, so a day holds a handful, far under a page.
proof_alerts_since() {
  local sub="$1" rule_id="$2" since="$3" rows cond started resolved
  rows="$(proof_call 120 az rest --method get \
    --url "https://management.azure.com/subscriptions/${sub}/providers/Microsoft.AlertsManagement/alerts" \
    --url-parameters api-version=2019-05-05-preview "alertRule=${rule_id}" timeRange=1d \
    --query "value[].[properties.essentials.monitorCondition, properties.essentials.startDateTime, properties.essentials.monitorConditionResolvedDateTime]" \
    -o tsv)" || return 1
  while IFS=$'\t' read -r cond started resolved; do
    [ -n "$cond" ] || continue
    # ISO-8601 in UTC compares as text, to the second.
    if [[ ! "${started:0:19}" < "${since:0:19}" ]]; then
      printf '%s %s %s\n' "$cond" "$started" "${resolved:-None}"
    fi
  done <<< "$rows"
}

# Register the restore. Call it before the first change: the trap can only put
# back what it knows about. When PROOF_PENDING_FILE is set, that file exists from
# here until the restore succeeds, so a later step can tell that a proof killed
# mid-way (a cancelled or timed-out run) left dev to be put back.
proof_on_restore() {
  PROOF_RESTORE_FN="$1"
  [ -z "${PROOF_PENDING_FILE:-}" ] || : > "$PROOF_PENDING_FILE"
}

# A function that runs last on every exit, after the restore: removes local
# files such as a token. It must not fail.
proof_on_cleanup() {
  PROOF_CLEANUP_FN="$1"
}

# Runs the restore now if it has not run. The restore function runs with errexit
# off (it is called in a condition), so it must check each of its own steps, try
# every one, and return non-zero if any failed.
proof_restore_now() {
  [ -n "$PROOF_RESTORE_FN" ] || return 0
  if [ "$PROOF_RESTORE_DONE" -eq 1 ]; then
    return "$PROOF_RESTORE_RC"
  fi
  PROOF_RESTORE_DONE=1
  PROOF_RESTORING=1
  local saved_step="$PROOF_STEP"
  PROOF_STEP="restore"
  proof_log "putting dev back (${PROOF_RESTORE_FN})"
  if "$PROOF_RESTORE_FN"; then
    PROOF_RESTORE_RC=0
    proof_log "restored"
    [ -z "${PROOF_PENDING_FILE:-}" ] || rm -f "$PROOF_PENDING_FILE"
  else
    PROOF_RESTORE_RC=$?
    proof_log "RESTORE FAILED (status ${PROOF_RESTORE_RC}): dev may still be broken. Read the lines above, and put it back by hand."
  fi
  PROOF_RESTORING=0
  PROOF_STEP="$saved_step"
  return "$PROOF_RESTORE_RC"
}

proof__result() {
  [ "$PROOF_RESULT_PRINTED" -eq 0 ] || return 0
  PROOF_RESULT_PRINTED=1
  printf '%s %s %s: %s\n' "$1" "$PROOF_ID" "$PROOF_TITLE" "$2"
}

PROOF_RESTORE_FAILED_NOTE="the restore FAILED, so dev may still be broken"

proof_pass() {
  if ! proof_restore_now; then
    proof__result FAIL "$1; but ${PROOF_RESTORE_FAILED_NOTE}"
    exit 1
  fi
  proof__result PASS "$1"
  exit 0
}

proof_fail() {
  local why="$1"
  if ! proof_restore_now; then
    why="${why}; and ${PROOF_RESTORE_FAILED_NOTE}"
  fi
  proof__result FAIL "$why"
  exit 1
}

proof__on_signal() {
  # A second signal while the restore runs (a cancelled GitHub run sends SIGINT,
  # then SIGTERM) must not cut it short: carry on restoring.
  if [ "$PROOF_RESTORING" -eq 1 ]; then
    proof_log "caught SIG$1 while restoring; finishing the restore first"
    return 0
  fi
  proof_log "caught SIG$1"
  proof__result_on_exit "stopped by SIG$1 during step '${PROOF_STEP}'"
  exit "$2"
}

proof__result_on_exit() {
  if [ "$PROOF_RESULT_PRINTED" -eq 0 ]; then
    if ! proof_restore_now; then
      proof__result FAIL "$1; and ${PROOF_RESTORE_FAILED_NOTE}"
    else
      proof__result FAIL "$1"
    fi
  fi
}

proof__on_exit() {
  local rc=$?
  trap - EXIT INT TERM
  if [ "$PROOF_RESULT_PRINTED" -eq 0 ]; then
    proof__result_on_exit "stopped (status ${rc}) during step '${PROOF_STEP}'"
    [ "$rc" -ne 0 ] || rc=1
  elif ! proof_restore_now; then
    [ "$rc" -ne 0 ] || rc=1
  fi
  [ -z "$PROOF_CLEANUP_FN" ] || "$PROOF_CLEANUP_FN" || true
  exit "$rc"
}
