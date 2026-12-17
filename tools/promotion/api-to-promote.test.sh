#!/usr/bin/env bash
#
# Tests tools/promotion/api-to-promote.sh with a fake gh on PATH. The fake gh
# answers the commits list with $WORK/commits.json and a commit's statuses with
# $WORK/statuses.<sha>.json (none: an empty list). No network.
#
#   bash tools/promotion/api-to-promote.test.sh
set -u

SCRIPT="$(cd "$(dirname "$0")" && pwd)/api-to-promote.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0

A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # newest
B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
C=cccccccccccccccccccccccccccccccccccccccc # oldest

mkdir -p "$WORK/bin"
cat > "$WORK/bin/gh" <<'GH'
#!/usr/bin/env bash
echo "gh $*" >> "$WORK/calls"
[ -e "$WORK/gh-fails" ] && { echo "HTTP 502" >&2; exit 1; }
path="$2" q=""
while [ $# -gt 0 ]; do
  case "$1" in -q|--jq) q="$2"; shift 2 ;; *) shift ;; esac
done
case "$path" in
  */statuses*) sha="${path#*/commits/}"; sha="${sha%%/*}"; f="$WORK/statuses.$sha.json"
    [ -e "$f" ] || { echo '[]' > "$f"; } ;;
  *) f="$WORK/commits.json" ;;
esac
jq -r "$q" "$f"
GH
chmod +x "$WORK/bin/gh"

# reset SHA...: main's commits, newest first; no statuses yet.
reset() {
  rm -f "$WORK"/calls "$WORK"/statuses.*.json "$WORK"/gh-fails
  local list="" s
  for s in "$@"; do list="$list${list:+,}{\"sha\":\"$s\"}"; done
  printf '[%s]\n' "$list" > "$WORK/commits.json"
}

# statuses SHA CONTEXT=STATE...: SHA's statuses, newest first.
statuses() {
  local sha="$1" list="" pair; shift
  for pair in "$@"; do list="$list${list:+,}{\"context\":\"${pair%%=*}\",\"state\":\"${pair#*=}\"}"; done
  printf '[%s]\n' "$list" > "$WORK/statuses.$sha.json"
}

run() {
  out="$(env WORK="$WORK" PATH="$WORK/bin:$PATH" GITHUB_REPOSITORY=o/r GH_TOKEN=x "$@" \
    bash "$SCRIPT" 2>"$WORK/err")"
  status=$?
  err="$(cat "$WORK/err")"
}

check() {
  local name="$1" want_status="$2" want_out="$3" want_err="$4"
  if [ "$status" != "$want_status" ]; then
    echo "FAIL $name: exit $status, want $want_status: $out / $err"; failures=$((failures + 1))
  elif [ "$out" != "$want_out" ]; then
    echo "FAIL $name: stdout \"$out\", want \"$want_out\" ($err)"; failures=$((failures + 1))
  elif ! printf '%s' "$err" | grep -qF -- "$want_err"; then
    echo "FAIL $name: stderr lacks \"$want_err\": $err"; failures=$((failures + 1))
  else
    echo "ok   $name"
  fi
}

# 1. The newest promoted, dev-proven commit is the one to deploy, not main's head.
reset "$A" "$B" "$C"
statuses "$A" dev-proven=success
statuses "$B" prod-promoted=success dev-proven=success
statuses "$C" prod-promoted=success dev-proven=success
run
check "deploys the newest promoted commit" 0 "$B" "$B is the newest promoted commit"
grep -qF "gh api repos/o/r/commits?sha=main&per_page=30" "$WORK/calls" ||
  { echo "FAIL commits path: $(cat "$WORK/calls")"; failures=$((failures + 1)); }
grep -qF "gh api repos/o/r/commits/$B/statuses?per_page=100" "$WORK/calls" ||
  { echo "FAIL statuses path: $(cat "$WORK/calls")"; failures=$((failures + 1)); }

# 2. Already deployed: nothing to do.
reset "$A" "$B"
statuses "$B" prod-api=success prod-promoted=success dev-proven=success
run
check "nothing when prod API already runs it" 0 "" "prod-api already runs $B"

# 3. An older commit deployed does not stop a newer promoted one.
reset "$A" "$B"
statuses "$A" prod-promoted=success dev-proven=success
statuses "$B" prod-api=success prod-promoted=success dev-proven=success
run
check "a newer promotion deploys" 0 "$A" "$A is the newest promoted commit"

# 4. A failed deploy is retried.
reset "$A"
statuses "$A" prod-api=failure prod-promoted=success dev-proven=success
run
check "retries a failed deploy" 0 "$A" "prod-api does not run it yet"

# 5. The newest prod-api wins: success after an older failure is deployed.
reset "$A"
statuses "$A" prod-api=success prod-api=failure prod-promoted=success dev-proven=success
run
check "newest prod-api wins" 0 "" "already runs $A"

# 6. Nothing promoted in the window.
reset "$A" "$B"
statuses "$A" dev-proven=success
run
check "nothing promoted" 0 "" "none of main's last 30 commits is prod-promoted"

# 7. A failed or pending promotion is not a promotion.
reset "$A" "$B"
statuses "$A" prod-promoted=failure dev-proven=success
statuses "$B" prod-promoted=pending dev-proven=success
run
check "only a successful prod-promoted counts" 0 "" "none of main's last 30 commits"

# 8. The newest prod-promoted wins: a failure after an older success is not one.
reset "$A"
statuses "$A" prod-promoted=failure prod-promoted=success dev-proven=success
run
check "newest prod-promoted wins" 0 "" "none of main's last 30 commits"

# 9. Promoted but not dev-proven: refuse.
reset "$A"
statuses "$A" prod-promoted=success dev-proven=failure
run
check "refuses a commit dev did not prove" 1 "" "its dev-proven is failure: deploying nothing"
reset "$A"
statuses "$A" prod-promoted=success
run
check "refuses a commit with no dev-proven" 1 "" "its dev-proven is missing"

# 10. GitHub unreadable: refuse.
reset "$A"
touch "$WORK/gh-fails"
run
check "refuses when GitHub cannot be read" 1 "" "could not read the commits of main"

# 11. BRANCH and COMMITS.
reset "$A"
statuses "$A" prod-promoted=success dev-proven=success
run BRANCH=trunk COMMITS=5
check "BRANCH and COMMITS" 0 "$A" "newest promoted commit"
grep -qF "gh api repos/o/r/commits?sha=trunk&per_page=5" "$WORK/calls" ||
  { echo "FAIL BRANCH/COMMITS path: $(cat "$WORK/calls")"; failures=$((failures + 1)); }

# 12. A sha that is not 40 hex characters is refused.
reset "notasha"
run
check "refuses a malformed sha" 1 "" "unexpected commit sha: notasha"

# 13. DEPLOYED_CONTEXT: prod infrastructure records prod-infra, not prod-api.
reset "$A"
statuses "$A" prod-api=success prod-promoted=success dev-proven=success
run DEPLOYED_CONTEXT=prod-infra
check "DEPLOYED_CONTEXT=prod-infra ignores prod-api" 0 "$A" "prod-infra does not run it yet"
reset "$A"
statuses "$A" prod-infra=success prod-promoted=success dev-proven=success
run DEPLOYED_CONTEXT=prod-infra
check "DEPLOYED_CONTEXT=prod-infra already done" 0 "" "prod-infra already runs $A"

# 14. A deploy held for the owner (newest status error) is not retried.
reset "$A"
statuses "$A" prod-infra=error prod-promoted=success dev-proven=success
run DEPLOYED_CONTEXT=prod-infra
check "a held deploy waits for the owner" 0 "" "prod-infra is held for the owner on $A"

# 15. REQUIRE_CONTEXT: the API waits until prod infrastructure runs the commit.
reset "$A"
statuses "$A" prod-promoted=success dev-proven=success
run REQUIRE_CONTEXT=prod-infra
check "waits for the required context" 0 "" "waits for prod-infra on $A (missing)"
reset "$A"
statuses "$A" prod-infra=error prod-promoted=success dev-proven=success
run REQUIRE_CONTEXT=prod-infra
check "waits while the required context is held" 0 "" "waits for prod-infra on $A (error)"
reset "$A"
statuses "$A" prod-infra=success prod-promoted=success dev-proven=success
run REQUIRE_CONTEXT=prod-infra
check "deploys once the required context succeeded" 0 "$A" "prod-api does not run it yet"

# 16. Contexts are names, not jq: anything else is refused.
reset "$A"
run DEPLOYED_CONTEXT='x"'
check "refuses a malformed DEPLOYED_CONTEXT" 1 "" "DEPLOYED_CONTEXT must be"
run REQUIRE_CONTEXT='a b'
check "refuses a malformed REQUIRE_CONTEXT" 1 "" "REQUIRE_CONTEXT must be"

if [ "$failures" -gt 0 ]; then
  echo "$failures api-to-promote test(s) failed"
  exit 1
fi
echo "all api-to-promote tests passed"
