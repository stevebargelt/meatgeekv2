#!/usr/bin/env bash
#
# Tests tools/vercel/should-deploy.sh against throwaway git repositories. The
# production version.json is a local file read through a file:// URL, so no
# network is used.
#
#   bash tools/vercel/should-deploy.test.sh
set -u

SCRIPT="$(cd "$(dirname "$0")" && pwd)/should-deploy.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0

# repo NAME: a new repository with one commit touching the web and one not.
repo() {
  local dir="$WORK/$1"
  mkdir -p "$dir" && cd "$dir" || exit 1
  git init -q
  git config user.email t@example.invalid
  git config user.name test
  mkdir -p apps/web apps/api docs
  echo a > apps/web/a.ts; echo a > apps/api/a.ts; echo a > docs/a.md
  git add -A && git commit -qm base
}

# serve SHA: production's version.json reports SHA.
serve() { printf '{"sha":"%s"}\n' "$1" > "$WORK/version.json"; }

# expect WANT NAME URL [LOG]: runs the script for HEAD, checks the deploy=
# line it writes to GITHUB_OUTPUT and, when LOG is given, that its output
# contains LOG.
expect() {
  local want="$1" name="$2" url="$3" log="${4:-}" out got status
  : > "$WORK/github_output"
  out="$(GITHUB_OUTPUT="$WORK/github_output" bash "$SCRIPT" "$url" "$(git rev-parse HEAD)" 2>&1)"
  status=$?
  got="$(sed -n 's/^deploy=//p' "$WORK/github_output")"
  if [ "$status" != 0 ]; then
    echo "FAIL $name: exit $status: $out"; failures=$((failures + 1))
  elif [ "$got" != "$want" ]; then
    echo "FAIL $name: deploy=$got, want $want: $out"; failures=$((failures + 1))
  elif [ -n "$log" ] && ! printf '%s' "$out" | grep -qF -- "$log"; then
    echo "FAIL $name: output lacks \"$log\": $out"; failures=$((failures + 1))
  else
    echo "ok   $name"
  fi
}

URL="file://$WORK/version.json"

repo web
served="$(git rev-parse HEAD)"; serve "$served"
echo b > apps/web/a.ts; git commit -qam web
expect true "a web change since the served commit: deploy" "$URL" "$served"

repo spec
served="$(git rev-parse HEAD)"; serve "$served"
mkdir -p libs/api-specs; echo a > libs/api-specs/s.yaml; git add -A; git commit -qm spec
expect true "a spec change: deploy" "$URL"

repo lock
served="$(git rev-parse HEAD)"; serve "$served"
echo '{}' > package-lock.json; git add -A; git commit -qm lock
expect true "a lockfile change: deploy" "$URL"

repo workflow
served="$(git rev-parse HEAD)"; serve "$served"
mkdir -p .github/workflows; echo a > .github/workflows/web-deploy-prod.yml; git add -A; git commit -qm wf
expect true "a change to the deploy workflow: deploy" "$URL"

repo older-web
served="$(git rev-parse HEAD)"; serve "$served"
echo b > apps/web/a.ts; git commit -qam web
echo b > docs/a.md; git commit -qam docs
expect true "a web change in an earlier commit than the head (a skipped or failed deploy): deploy" "$URL"

repo none
served="$(git rev-parse HEAD)"; serve "$served"
echo b > apps/api/a.ts; git commit -qam api
echo b > docs/a.md; git commit -qam docs
expect false "no web change since the served commit: skip, naming both commits" "$URL" \
  "$served"
expect false "the skip line names the head" "$URL" "$(git rev-parse HEAD)"

repo same
serve "$(git rev-parse HEAD)"
expect false "production already serves the head: skip" "$URL"

repo unreachable
expect true "production unreachable: deploy" "file://$WORK/missing/version.json" "could not read"

repo not-json
echo 'not json' > "$WORK/version.json"
expect true "version.json without a sha: deploy" "$URL"

repo local
serve local
expect true "version.json reports a local build: deploy" "$URL"

repo unknown
serve 0123456789abcdef0123456789abcdef01234567
expect true "production serves a commit not in history: deploy" "$URL" "not in this history"

repo sibling
git checkout -qb side; echo s > docs/s.md; git add -A; git commit -qm side
serve "$(git rev-parse HEAD)"
git checkout -q -; echo b > apps/api/a.ts; git commit -qam api
expect true "production serves a commit that is not an ancestor of the head: deploy" "$URL" \
  "not in this history"

repo usage
if bash "$SCRIPT" >/dev/null 2>&1; then
  echo "FAIL no arguments: exit 0, want non-zero"; failures=$((failures + 1))
else
  echo "ok   no arguments: usage error"
fi

[ "$failures" -eq 0 ] || { echo "$failures failing case(s)"; exit 1; }
echo "all cases pass"
