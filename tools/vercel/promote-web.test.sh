#!/usr/bin/env bash
#
# Tests tools/vercel/promote-web.sh with fake gh and vercel commands on PATH.
# Production's version.json is a local file read through a file:// URL, and the
# fake vercel "promotes" by writing the staged commit into it, so no network is
# used and nothing waits on the clock (SLEEP=true).
#
#   bash tools/vercel/promote-web.test.sh
set -u

SCRIPT="$(cd "$(dirname "$0")" && pwd)/promote-web.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0

SHA=1111111111111111111111111111111111111111
OLD=2222222222222222222222222222222222222222
STAGED_URL=https://meatgeekv2-web-abc123-team.vercel.app

mkdir -p "$WORK/bin"
# gh api repos/R/commits/SHA/statuses ... -q QUERY: prints $WORK/statuses.json
# run through the query, as gh's -q does.
cat > "$WORK/bin/gh" <<'GH'
#!/usr/bin/env bash
echo "gh $*" >> "$WORK/calls"
q=""
while [ $# -gt 0 ]; do
  case "$1" in -q|--jq) q="$2"; shift 2 ;; *) shift ;; esac
done
jq -r "$q" "$WORK/statuses.json"
GH
# vercel promote URL --yes --token=T: production now serves what $WORK/staged
# names, unless $WORK/promote-fails exists.
cat > "$WORK/bin/vercel" <<'VC'
#!/usr/bin/env bash
echo "vercel $*" >> "$WORK/calls"
[ -e "$WORK/promote-fails" ] && { echo "Error: promote refused" >&2; exit 1; }
[ -e "$WORK/promote-noop" ] && exit 0
printf '{"sha":"%s"}\n' "$(cat "$WORK/staged")" > "$WORK/version.json"
VC
chmod +x "$WORK/bin/gh" "$WORK/bin/vercel"

# reset SERVED [STATUSES_JSON]: production serves SERVED; the commit's statuses.
reset() {
  rm -f "$WORK/calls" "$WORK/promote-fails" "$WORK/promote-noop"
  printf '{"sha":"%s"}\n' "$1" > "$WORK/version.json"
  printf '%s\n' "${2:-[]}" > "$WORK/statuses.json"
  echo "$SHA" > "$WORK/staged"
}

staged() { printf '[{"context":"web-staged","state":"success","target_url":"%s"}]' "${1:-$STAGED_URL}"; }

# run [ENV...]: the script for SHA; sets out and status.
run() {
  out="$(env WORK="$WORK" PATH="$WORK/bin:$PATH" GITHUB_REPOSITORY=o/r GH_TOKEN=x \
    VERCEL_TOKEN=tok VERCEL_ORG_ID=org VERCEL_PROJECT_ID=prj VERCEL=vercel \
    VERSION_URL="file://$WORK/version.json" SLEEP=true POLLS=3 "$@" bash "$SCRIPT" "$SHA" 2>&1)"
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

promoted() { grep -q '^vercel promote' "$WORK/calls" 2>/dev/null; }

# 1. The staged build of the commit is promoted, and production then serves it.
reset "$OLD" "$(staged)"
run
check "promotes the staged deployment" 0 "production serves $SHA"
grep -qF "vercel promote $STAGED_URL --yes --token=tok" "$WORK/calls" ||
  { echo "FAIL promote call: $(cat "$WORK/calls")"; failures=$((failures + 1)); }
# It reads this commit's statuses in this repository (the fake gh ignores the path).
grep -qF "gh api repos/o/r/commits/$SHA/statuses?per_page=100" "$WORK/calls" ||
  { echo "FAIL statuses call: $(cat "$WORK/calls")"; failures=$((failures + 1)); }

# 2. A commit with no staged build is never deployed: no promote, and it fails.
reset "$OLD" '[{"context":"dev-proven","state":"success","target_url":"https://x"}]'
run
check "no staged build: refuses" 1 "no staged web build of $SHA"
if promoted; then echo "FAIL no staged build: it promoted"; failures=$((failures + 1)); fi

# 3. A failed or pending web-staged status is not a staged build.
reset "$OLD" '[{"context":"web-staged","state":"failure","target_url":"https://meatgeekv2-web-bad-team.vercel.app"}]'
run
check "failed web-staged: refuses" 1 "no staged web build of $SHA"
if promoted; then echo "FAIL failed web-staged: it promoted"; failures=$((failures + 1)); fi
# A newer pending web-staged over an older success: the newest is not staged.
reset "$OLD" "[{\"context\":\"web-staged\",\"state\":\"pending\",\"target_url\":\"$STAGED_URL\"},$(staged | jq -c '.[0]')]"
run
check "pending web-staged: refuses" 1 "no staged web build of $SHA"
if promoted; then echo "FAIL pending web-staged: it promoted"; failures=$((failures + 1)); fi

# 4. The newest web-staged status wins (the API lists newest first).
reset "$OLD" "[$(staged | jq -c '.[0]'),{\"context\":\"web-staged\",\"state\":\"success\",\"target_url\":\"https://meatgeekv2-web-older-team.vercel.app\"}]"
run
check "newest web-staged wins" 0 "promote $STAGED_URL"

# 5. A target that is not a Vercel deployment URL is refused.
reset "$OLD" "$(staged 'https://evil.example.com/x')"
run
check "non-Vercel target: refuses" 1 "is not a vercel.app deployment URL"
if promoted; then echo "FAIL non-Vercel target: it promoted"; failures=$((failures + 1)); fi

# 6. Production already serves the commit: nothing to do.
reset "$SHA" "$(staged)"
run
check "already served: no-op" 0 "production already serves $SHA"
if promoted; then echo "FAIL already served: it promoted"; failures=$((failures + 1)); fi

# 7. vercel promote fails: the script fails.
reset "$OLD" "$(staged)"
touch "$WORK/promote-fails"
run
check "promote fails: fails" 1 "vercel promote failed"

# 8. Promote returns but production never serves the commit: fails after POLLS.
reset "$OLD" "$(staged)"
touch "$WORK/promote-noop"
run
check "never served: fails" 1 "production still serves $OLD after 3 checks"

# 9. The Vercel credentials can come from PROMOTE_SECRET as dotenv lines.
reset "$OLD" "$(staged)"
run VERCEL_TOKEN= VERCEL_ORG_ID= VERCEL_PROJECT_ID= \
  PROMOTE_SECRET="$(printf 'VERCEL_TOKEN=sec\nVERCEL_ORG_ID=o2\nVERCEL_PROJECT_ID=p2\nOTHER=x\n')"
check "credentials from PROMOTE_SECRET" 0 "production serves $SHA"
grep -qF -- "--token=sec" "$WORK/calls" ||
  { echo "FAIL PROMOTE_SECRET token: $(cat "$WORK/calls")"; failures=$((failures + 1)); }

# 10. Without a token it refuses before calling Vercel.
reset "$OLD" "$(staged)"
run VERCEL_TOKEN= PROMOTE_SECRET=
check "no token: refuses" 1 "no VERCEL_TOKEN"
if promoted; then echo "FAIL no token: it promoted"; failures=$((failures + 1)); fi

# 11. The token never reaches the output.
reset "$OLD" "$(staged)"
run VERCEL_TOKEN=s3cr3t-token-value
if printf '%s' "$out" | grep -qF s3cr3t-token-value; then
  echo "FAIL token printed: $out"; failures=$((failures + 1))
else
  echo "ok   token not printed"
fi

# 12. A malformed SHA is a usage error.
out="$(bash "$SCRIPT" abc 2>&1)"; status=$?
check "bad sha: usage" 2 "usage"

if [ "$failures" -gt 0 ]; then
  echo "$failures failure(s)"
  exit 1
fi
echo "all promote-web tests passed"
