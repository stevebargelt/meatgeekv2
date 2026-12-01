#!/usr/bin/env bash
#
# Vercel's Ignored Build Step (vercel.json `ignoreCommand`): exit 0 skips the
# build, exit 1 builds.
#
# Production (main) always builds: app-deploy-dev.yml's live browser proof waits
# for production to serve the pushed commit or a later one, so a skipped main
# push would fail it. A preview builds only when its newest commit changes
# something the web build reads. When git cannot answer, it builds.
#
#   VERCEL_ENV=preview bash tools/vercel/ignore-build.sh
set -u

if [ "${VERCEL_ENV:-}" = "production" ]; then
  echo "ignore-build: production: build"
  exit 1
fi

WEB_INPUTS=(
  apps/web
  libs/api-specs
  tools/vercel
  vercel.json
  package.json
  package-lock.json
  nx.json
  tsconfig.base.json
)

git diff --quiet HEAD^ HEAD -- "${WEB_INPUTS[@]}"
status=$?
case "$status" in
  0) echo "ignore-build: preview: the newest commit changes nothing the web build reads: skip"; exit 0 ;;
  1) echo "ignore-build: preview: the newest commit changes the web build: build"; exit 1 ;;
  *) echo "ignore-build: preview: git could not compare (exit $status): build"; exit 1 ;;
esac
