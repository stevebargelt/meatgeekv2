#!/usr/bin/env bash
# Checks the Device's collector: lints and runs the manifest and sample-config tests (eslint, node --test and js-yaml
# from the root node_modules, so run `corepack npm ci` first), then builds it for this machine (build.sh host) and checks the
# binary: its component list is exactly the manifest's, and `validate` accepts config.sample.yaml.
# Needs Node and Go. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")"

echo "== lint the tests (eslint from the root node_modules; settings in .eslintrc.json)"
(cd ../.. && npx --no-install eslint --max-warnings 0 --ext .mjs apps/collector)

echo "== manifest and config tests"
node --test tests/*.test.mjs

echo "== build for this machine"
bash build.sh host

echo "== the binary has exactly the seven components"
actual="$(build/meatgeek-otelcol components | sed -n 's/^    - name: //p' | sort | tr '\n' ' ')"
expected="azure_auth batch file_storage journald memory_limiter otlp otlp_http "
if [ "$actual" != "$expected" ]; then
  echo "components: got '$actual', want '$expected'" >&2
  exit 1
fi
echo "   $actual"

echo "== validate config.sample.yaml"
# Stand-ins for what onboarding fills in; validate reads no file and calls nothing.
AZURE_TENANT_ID=00000000-0000-0000-0000-000000000000 \
AZURE_CLIENT_ID=00000000-0000-0000-0000-000000000000 \
AZURE_CLIENT_CERTIFICATE_PATH=/etc/meatgeek/telemetry.pem \
AZURE_MONITOR_TRACES_ENDPOINT=https://example.invalid/traces \
AZURE_MONITOR_LOGS_ENDPOINT=https://example.invalid/logs \
AZURE_MONITOR_METRICS_ENDPOINT=https://example.invalid/metrics \
MEATGEEK_COLLECTOR_STORAGE=/var/lib/meatgeek-otelcol \
  build/meatgeek-otelcol validate --config config.sample.yaml
echo "== all checks passed"
