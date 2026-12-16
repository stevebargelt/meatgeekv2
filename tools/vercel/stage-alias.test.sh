#!/usr/bin/env bash
#
# Tests tools/vercel/stage-alias.sh with fake gh and vercel commands on PATH.
# The fake gh answers the Nth statuses read with $WORK/statuses.N.json (the
# last one again once they run out), so a staging still running can be
# replayed; nothing waits on the clock (SLEEP=true) and nothing uses the network.
#
#   bash tools/vercel/stage-alias.test.sh
set -u

SCRIPT="$(cd "$(dirname "$0")" && pwd)/stage-alias.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0

SHA=1111111111111111111111111111111111111111
STAGED_URL=https://meatgeekv2-web-abc123-team.vercel.app

mkdir -p "$WORK/bin"
cat > "$WORK/bin/gh" <<'GH'
#!/usr/bin/env bash
echo "gh $*" >> "$WORK/calls"
n=$(( $(cat "$WORK/reads" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$WORK/reads"
f="$WORK/statuses.$n.json"
[ -e "$f" ] || f="$(ls "$WORK"/statuses.*.json | sort -t. -k2 -n | tail -1)"
[ -e "$WORK/gh-fails" ] && { echo "HTTP 502" >&2; exit 1; }
q=""
while [ $# -gt 0 ]; do
  case "$1" in -q|--jq) q="$2"; shift 2 ;; *) shift ;; esac
done
jq -r "$q" "$f"
GH
cat > "$WORK/bin/vercel" <<'VC'
#!/usr/bin/env bash
echo "vercel $*" >> "$WORK/calls"
[ -e "$WORK/alias-fails" ] && { echo "Error: alias refused" >&2; exit 1; }
exit 0
VC
chmod +x "$WORK/bin/gh" "$WORK/bin/vercel"

# reset STATUSES_JSON...: the commit's statuses on the 1st, 2nd, ... read.
reset() {
  rm -f "$WORK"/calls "$WORK"/reads "$WORK"/statuses.*.json "$WORK"/alias-fails "$WORK"/gh-fails
  local n=0
  for s in "$@"; do n=$((n + 1)); printf '%s\n' "$s" > "$WORK/statuses.$n.json"; done
}

status_of() { printf '[{"context":"web-staged","state":"%s","target_url":"%s"}]' "$1" "${2:-$STAGED_URL}"; }

run() {
  out="$(env WORK="$WORK" PATH="$WORK/bin:$PATH" GITHUB_REPOSITORY=o/r GH_TOKEN=x \
    VERCEL_TOKEN=tok VERCEL_ORG_ID=org VERCEL_PROJECT_ID=prj VERCEL=vercel \
    SLEEP=true POLLS=3 "$@" bash "$SCRIPT" "$SHA" 2>&1)"
  status=$?
}

check() {
  local name="$1" want_status="$2" want_log="$3"
  if [ "$status" != "$want_status" ]; then
    echo "FAIL $name: exit $status, want $want_status: $out"; failures=$((failures + 1))
  elif ! printf '%s' "$out" | grep -qF -- "$want_log"; then
    echo "FAIL $name: output lacks \"$want_log\": $out"; failures=$((failures + 1))
  else
    echo "ok   $name"
  fi
}

aliased() { grep -q '^vercel alias set' "$WORK/calls" 2>/dev/null; }
not_aliased() { if aliased; then echo "FAIL $1: aliased anyway"; failures=$((failures + 1)); fi; }

# 1. The commit's staged deployment gets the staging host.
reset "$(status_of success)"
run
check "aliases the staged deployment" 0 "meatgeekv2-web-staging.vercel.app serves the staged build of $SHA"
grep -qF "vercel alias set $STAGED_URL meatgeekv2-web-staging.vercel.app --token=tok" "$WORK/calls" ||
  { echo "FAIL alias call: $(cat "$WORK/calls")"; failures=$((failures + 1)); }
grep -qF "gh api repos/o/r/commits/$SHA/statuses?per_page=100" "$WORK/calls" ||
  { echo "FAIL statuses path: $(cat "$WORK/calls")"; failures=$((failures + 1)); }

# 2. Staging still running (none, then pending): read again until it succeeds.
reset '[]' "$(status_of pending)" "$(status_of success)"
run
check "waits for a staging still running" 0 "serves the staged build of $SHA"
[ "$(cat "$WORK/reads")" = 3 ] || { echo "FAIL waits: $(cat "$WORK/reads") reads, want 3"; failures=$((failures + 1)); }

# 3. Never staged within POLLS reads: nothing aliased.
reset "$(status_of pending)"
run
check "gives up after POLLS reads" 1 "no successful web-staged of $SHA after 3 checks (last: pending)"
not_aliased "gives up"
reset '[]'
run
check "gives up when there is no web-staged" 1 "(last: none)"
not_aliased "no web-staged"

# 4. A failed staging stops at once.
reset "$(status_of failure)" "$(status_of success)"
run
check "refuses a failed staging" 1 "web-staged of $SHA is failure"
not_aliased "failed staging"

# 5. The newest web-staged wins over an older success.
reset '[{"context":"web-staged","state":"error","target_url":""},{"context":"web-staged","state":"success","target_url":"'"$STAGED_URL"'"}]'
run
check "the newest web-staged wins" 1 "web-staged of $SHA is error"
not_aliased "newest wins"

# 6. Other contexts are ignored.
reset '[{"context":"ci","state":"failure","target_url":"https://x.vercel.app"},{"context":"web-staged","state":"success","target_url":"'"$STAGED_URL"'"}]'
run
check "ignores other contexts" 0 "point meatgeekv2-web-staging.vercel.app at $STAGED_URL"

# 7. Not a vercel.app deployment URL: refused.
reset "$(status_of success https://evil.example.com)"
run
check "refuses a URL that is not a vercel.app deployment" 1 "not a vercel.app deployment URL"
not_aliased "bad URL"

# 8. The alias fails: exit 1.
reset "$(status_of success)"
touch "$WORK/alias-fails"
run
check "fails when the alias fails" 1 "vercel alias set failed for $STAGED_URL"

# 9. The statuses cannot be read: exit 1.
reset "$(status_of success)"
touch "$WORK/gh-fails"
run
check "fails when the statuses cannot be read" 1 "could not read the statuses of $SHA"
not_aliased "gh fails"

# 10. Credentials missing, a bad sha, and STAGING_HOST.
reset "$(status_of success)"
run VERCEL_TOKEN=
check "needs VERCEL_TOKEN" 1 "no VERCEL_TOKEN"
run VERCEL_PROJECT_ID=
check "needs VERCEL_PROJECT_ID" 1 "no VERCEL_ORG_ID or VERCEL_PROJECT_ID"
reset "$(status_of success)"
run STAGING_HOST=other-staging.vercel.app
check "takes STAGING_HOST" 0 "point other-staging.vercel.app at"
out="$(bash "$SCRIPT" abc 2>&1)"; status=$?
check "refuses a short sha" 2 "usage: stage-alias.sh SHA"

# 11. Never prints the token.
reset "$(status_of success)"
run VERCEL_TOKEN=s3cr3t-token-value
if printf '%s' "$out" | grep -qF s3cr3t-token-value; then
  echo "FAIL prints the token: $out"; failures=$((failures + 1))
else
  echo "ok   never prints the token"
fi

if [ "$failures" -gt 0 ]; then
  echo "$failures stage-alias test(s) failed"
  exit 1
fi
echo "all stage-alias tests passed"
