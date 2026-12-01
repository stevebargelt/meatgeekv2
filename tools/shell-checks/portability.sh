#!/usr/bin/env bash
#
# portability.sh: run the shell script suites under a given bash (macOS's
# /bin/bash 3.2 in CI), with dash as their `sh`.
#
#   bash tools/shell-checks/portability.sh run [BASH]      # default BASH: /bin/bash
#   bash tools/shell-checks/portability.sh parse BASH FILE...
#
# run:
#   1. Puts a directory first on PATH whose `bash` is BASH and whose `sh` is
#      dash. A harness that starts `bash <script>` (or resolves `command -v
#      bash`) gets the bash under test, not Homebrew's bash 5; one that runs a
#      gate under both `bash` and `sh` gets dash for `sh`, where macOS's /bin/sh
#      would be bash 3.2 in POSIX mode.
#   2. Parses every tracked bash script with BASH (`bash -n`). bash 3.2 rejects
#      some code bash 5 accepts, such as a `case` pattern's `)` inside `$( )`,
#      in scripts the suites never execute.
#   3. Parses every tracked `#!/bin/sh` script with dash (`dash -n`).
#   4. Runs each suite `test-repeat.mjs list` names whose command is
#      `bash apps/infrastructure/...` (the bootstrap tests and the fixture
#      runners), with BASH.
# Exit 0 only when every step passes.
#
# parse: step 2 alone, on the files given. CI uses it to prove the check fails on
# tools/shell-checks/fixtures/case-in-command-substitution.bash.txt.
#
# Needs git, jq, node, dash, and terraform (for the bootstrap suites).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

die() { echo "portability: $*" >&2; exit 2; }

parse_with() {
  # parse_with SHELL FILE... : prints each file that does not parse; 1 if any.
  local sh="$1" failed=0 f
  shift
  for f in "$@"; do
    if ! "$sh" -n "$f"; then
      echo "portability: FAIL: $f does not parse under $sh" >&2
      failed=1
    fi
  done
  return "$failed"
}

# Tracked *.sh, minus the no-real-time rule fixtures (fragments, never run).
tracked_scripts() {
  git -C "$ROOT" ls-files '*.sh' ':!tools/no-real-time/test/fixtures/'
}

first_line() { head -n 1 "$ROOT/$1"; }

cmd_parse() {
  [ "$#" -ge 2 ] || die "usage: portability.sh parse BASH FILE..."
  local sh="$1"
  shift
  parse_with "$sh" "$@"
}

cmd_run() {
  local bash_bin="${1:-/bin/bash}" f failed=0 n=0
  [ -x "$bash_bin" ] || die "$bash_bin is not an executable bash"
  command -v dash >/dev/null 2>&1 || die "dash is not on PATH (apt-get install dash; brew install dash)"
  command -v jq >/dev/null 2>&1 || die "jq is not on PATH"
  command -v node >/dev/null 2>&1 || die "node is not on PATH"

  SHIM="$(mktemp -d)"
  trap 'rm -rf "$SHIM"' EXIT
  ln -s "$bash_bin" "$SHIM/bash"
  ln -s "$(command -v dash)" "$SHIM/sh"
  PATH="$SHIM:$PATH"
  export PATH
  [ "$(command -v bash)" = "$SHIM/bash" ] && [ "$(command -v sh)" = "$SHIM/sh" ] \
    || die "the bash and sh shims are not first on PATH"
  echo "portability: bash under test: $(bash -c 'echo "$BASH_VERSION"') ($bash_bin)"
  echo "portability: sh is dash: $(command -v dash)"

  local bash_files=() sh_files=()
  while IFS= read -r f; do
    case "$(first_line "$f")" in
      '#!/bin/sh'*|'#!/usr/bin/env sh'*) sh_files+=("$ROOT/$f") ;;
      *) bash_files+=("$ROOT/$f") ;;
    esac
  done < <(tracked_scripts)

  echo "portability: parsing ${#bash_files[@]} bash scripts with $bash_bin"
  parse_with "$bash_bin" "${bash_files[@]}" || failed=1
  echo "portability: parsing ${#sh_files[@]} sh scripts with dash"
  if [ "${#sh_files[@]}" -gt 0 ]; then
    parse_with dash "${sh_files[@]}" || failed=1
  fi

  local suites
  suites="$(cd "$ROOT" && node tools/test-repeat/test-repeat.mjs list --json \
    | jq -r '.[] | select(.command[0] == "bash" and (.command[1] | startswith("apps/infrastructure/")))
             | "\(.id)\t\(.command[1:] | join(" "))"')"
  [ -n "$suites" ] || die "test-repeat lists no bash suites under apps/infrastructure/"

  local id args
  while IFS="$(printf '\t')" read -r id args; do
    n=$((n + 1))
    echo "::group::portability: $id (bash $args)"
    # shellcheck disable=SC2086  # args is the suite's argv; no element holds a space
    if (cd "$ROOT" && bash $args); then
      echo "::endgroup::"
      echo "portability: PASS $id"
    else
      echo "::endgroup::"
      echo "portability: FAIL $id" >&2
      failed=1
    fi
  done <<EOF
$suites
EOF
  echo "portability: ran $n suites under $bash_bin"
  return "$failed"
}

case "${1:-}" in
  run) shift; cmd_run "$@" ;;
  parse) shift; cmd_parse "$@" ;;
  *) die "usage: portability.sh run [BASH] | parse BASH FILE..." ;;
esac
