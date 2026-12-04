# The Device's collector

A slim OpenTelemetry Collector for the Pi, built with the OpenTelemetry Collector Builder (OCB). It receives OTLP
from the Device's services on localhost, reads their journald logs, queues on disk, and exports traces, metrics and
logs to Azure Monitor's OTLP ingestion, signed in as the `meatgeek-v2-<env>-device-telemetry` Entra app with the
Device's own RSA certificate. Why: [#433](https://github.com/stevebargelt/meatgeekv2/issues/433), decision 4.
Onboarding installs it (#433 ticket 6b). Not an Nx project.

| File                 | What it is                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest.yaml`      | The OCB manifest: exactly the seven components below, all at one collector version (its confmap providers are on the matching v1.x release)       |
| `build.sh`           | Builds `build/meatgeek-otelcol_<version>_linux_arm64`, `..._linux_armv7`, a binary for this machine, and `build/SHA256SUMS`                       |
| `config.sample.yaml` | The configuration onboarding installs, with the per-Device values as environment variables                                                        |
| `check.sh`           | Lints (`.eslintrc.json`) and runs the tests in `tests/`, a build for this machine, its component list, and `validate` on the sample configuration |

Components: the `otlp` and `journald` receivers, the `memory_limiter` and `batch` processors, the `otlp_http`
exporter, and the `file_storage` and `azure_auth` extensions.

`azure_auth` signs the exporter in and nothing else. Never name it under a receiver's `auth:` and never give it a
`server` block: GHSA-pjv4-3c63-699f is an authentication bypass on that path, and `tests/config.test.mjs` fails on
either.

## Commands

Need Node (with `corepack npm ci` run at the root, for `js-yaml` and `eslint`) and any Go 1.21 or later; `build.sh` pins the Go
toolchain it builds with, so the same commit gives the same bytes.

```sh
bash apps/collector/check.sh                   # lint, tests, host build, components, validate
bash apps/collector/build.sh                   # host, arm64 and armv7, plus SHA256SUMS
bash apps/collector/build.sh arm64             # one target
node --test apps/collector/tests/*.test.mjs    # the tests alone
```

## CI and releases

`.github/workflows/collector.yml` runs `check.sh`, builds arm64 and armv7, and on an arm64 runner writes the arm64
binary's size and idle RSS to the job summary. On a push to `main` it publishes the binaries and `SHA256SUMS` as the
release `collector-v<version>`. A published release is never replaced: if a rebuild does not match its
`SHA256SUMS`, the job fails. To publish a change to the manifest, move `BUILDER_VERSION` in `build.sh` and every
version in `manifest.yaml` to a newer collector release (`tests/manifest.test.mjs` checks they agree and are at
least 0.148).

## Size and memory

Measured on 2026-12-02 for collector 0.166.0, with `config.sample.yaml`, after 60 s idle with no data flowing
(`VmRSS` from `/proc/<pid>/status`):

| Build               | Binary size                 | Idle RSS                                                                                                                       |
| ------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| linux arm64         | 41.3 MiB (43,319,422 bytes) | 85.5 MiB under qemu-user emulation on x86-64, the emulator's own memory included; the CI `measure` job gives the native figure |
| linux armv7         | 41.5 MiB (43,516,030 bytes) | 75.6 MiB under qemu-user emulation                                                                                             |
| linux amd64, native | 45.8 MiB (47,992,958 bytes) | 40.1 MiB                                                                                                                       |

In `config.sample.yaml`, `memory_limiter` refuses new data while the collector's memory is above 64 MiB
(`limit_mib`).
