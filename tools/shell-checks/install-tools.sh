#!/usr/bin/env bash
#
# install-tools.sh: install the pinned shellcheck, actionlint and zizmor (Linux
# x86_64 release binaries, each checked against its sha256) into DIR.
#
#   bash tools/shell-checks/install-tools.sh DIR
#   export PATH="DIR:$PATH"
#
# ci.yml's shellcheck and workflow-lint jobs run this, so a version bump is an
# edit here, not to the workflow. Change a version and its sha256 together.
set -euo pipefail

SHELLCHECK_VERSION=0.11.0
SHELLCHECK_SHA256=8c3be12b05d5c177a04c29e3c78ce89ac86f1595681cab149b65b97c4e227198
ACTIONLINT_VERSION=1.7.12
ACTIONLINT_SHA256=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
ZIZMOR_VERSION=1.33.1
ZIZMOR_SHA256=3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43

[ "$#" -eq 1 ] || { echo "usage: install-tools.sh DIR" >&2; exit 2; }
[ "$(uname -s)-$(uname -m)" = "Linux-x86_64" ] || {
  echo "install-tools.sh: only Linux x86_64 is pinned here; install the versions above another way" >&2
  exit 2
}
DEST="$1"
mkdir -p "$DEST"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fetch() {
  # fetch URL SHA256 FILE: download and fail unless the checksum matches.
  curl -fsSL --retry 3 -o "$WORK/$3" "$1"
  echo "$2  $WORK/$3" | sha256sum -c --quiet -
}

fetch "https://github.com/koalaman/shellcheck/releases/download/v${SHELLCHECK_VERSION}/shellcheck-v${SHELLCHECK_VERSION}.linux.x86_64.tar.xz" \
  "$SHELLCHECK_SHA256" shellcheck.tar.xz
tar -xJf "$WORK/shellcheck.tar.xz" -C "$WORK"
install -m 0755 "$WORK/shellcheck-v${SHELLCHECK_VERSION}/shellcheck" "$DEST/shellcheck"

fetch "https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}/actionlint_${ACTIONLINT_VERSION}_linux_amd64.tar.gz" \
  "$ACTIONLINT_SHA256" actionlint.tar.gz
tar -xzf "$WORK/actionlint.tar.gz" -C "$WORK" actionlint
install -m 0755 "$WORK/actionlint" "$DEST/actionlint"

fetch "https://github.com/zizmorcore/zizmor/releases/download/v${ZIZMOR_VERSION}/zizmor-x86_64-unknown-linux-gnu.tar.gz" \
  "$ZIZMOR_SHA256" zizmor.tar.gz
tar -xzf "$WORK/zizmor.tar.gz" -C "$WORK" zizmor
install -m 0755 "$WORK/zizmor" "$DEST/zizmor"

"$DEST/shellcheck" --version | sed -n 2p
echo "actionlint $("$DEST/actionlint" -version | head -n 1)"
"$DEST/zizmor" --version
