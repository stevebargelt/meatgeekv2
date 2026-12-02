#!/usr/bin/env bash
# Builds the Device's collector from manifest.yaml with the OpenTelemetry Collector Builder (OCB), then compiles it
# statically (CGO off, -trimpath, no build id or VCS stamp, so the same commit gives the same bytes) for each target:
#
#   linux/arm64           build/meatgeek-otelcol_<version>_linux_arm64   (a Pi on a 64-bit OS)
#   linux/arm, GOARM=7    build/meatgeek-otelcol_<version>_linux_armv7   (a Pi on a 32-bit OS)
#   the machine running   build/meatgeek-otelcol                         (for `validate` in check.sh)
#
# and writes build/SHA256SUMS for the two release binaries. Needs any Go 1.21 or later, which fetches the pinned
# toolchain below. Pass targets to build only some of them: `bash build.sh host`.
set -euo pipefail
cd "$(dirname "$0")"

# The builder and every module in manifest.yaml move together; tests/manifest.test.mjs checks they agree.
BUILDER_VERSION=0.166.0
NAME=meatgeek-otelcol
# One Go for every build, whatever Go is installed, so a rebuild of the same commit matches SHA256SUMS. The builder
# and the collector's modules need Go 1.26 or later.
export GOTOOLCHAIN=go1.26.11

targets=("$@")
if [ "${#targets[@]}" -eq 0 ]; then
  targets=(host arm64 armv7)
fi

mkdir -p build/bin
echo "== OCB v$BUILDER_VERSION"
GOBIN="$PWD/build/bin" go install "go.opentelemetry.io/collector/cmd/builder@v$BUILDER_VERSION"

echo "== generate the collector's sources (build/src)"
rm -rf build/src
build/bin/builder --config manifest.yaml --skip-compilation

# Same flags for every target: reproducible bytes, smallest binary.
compile() {
  local out="$1"
  (cd build/src && CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags='-s -w -buildid=' -o "../$out" .)
  echo "   $out: $(wc -c <"build/$out" | tr -d ' ') bytes"
}

release=()
for target in "${targets[@]}"; do
  echo "== compile $target"
  case "$target" in
    host) compile "$NAME" ;;
    arm64)
      GOOS=linux GOARCH=arm64 compile "${NAME}_${BUILDER_VERSION}_linux_arm64"
      release+=("${NAME}_${BUILDER_VERSION}_linux_arm64") ;;
    armv7)
      GOOS=linux GOARCH=arm GOARM=7 compile "${NAME}_${BUILDER_VERSION}_linux_armv7"
      release+=("${NAME}_${BUILDER_VERSION}_linux_armv7") ;;
    *) echo "build.sh: unknown target '$target' (host, arm64, armv7)" >&2; exit 2 ;;
  esac
done

if [ "${#release[@]}" -gt 0 ]; then
  (cd build && sha256sum "${release[@]}" >SHA256SUMS)
  echo "== build/SHA256SUMS"
  cat build/SHA256SUMS
fi
