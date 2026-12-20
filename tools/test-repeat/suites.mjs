// HAR-107 — the suite registry for tools/test-repeat.
//
// One entry per NON-LIVE test suite in the repository. Each entry says:
//
//   id        the name used on the command line, in the CI matrix and in the
//             job summary.
//   cwd       directory the command runs in, relative to the repository root.
//   command   argv for ONE run. Every command calls the test runner directly
//             (jest, go test, playwright, node, bash), never through Nx, so no
//             run can be an Nx cache hit. Go gets -count=1 so no run can be a
//             go test cache hit either.
//   prepare   argv lists run ONCE before the repeat loop (generated types, a
//             web build, terraform init). Preparation is not what is repeated.
//   paths     globs (repo-relative) whose change makes the suite "affected".
//             `**` crosses directories, `*` does not. Err on the side of
//             selecting: a missed dependency means a flaky suite escapes its
//             50 runs.
//   needs     what the CI job has to provide: npm (node_modules), go,
//             terraform, chromium, cosmos-emulator.
//   shards    split N runs across this many CI jobs (default 1).
//   maxParallel  cap for --parallel, with maxParallelReason saying why.
//   loadArgs  argv appended to `command` in each copy when the suite runs as
//             more than one copy (--parallel K > 1), with loadArgsReason
//             saying why. Never used by the serial 50-run pass.
//   env       extra environment for every run (and prepare step).
//   copyEnv   copy => extra environment for every run of that copy (never a
//             prepare step). Every run also gets TEST_REPEAT_COPY, its copy
//             number: 1 to K under --parallel K, 1 in the serial pass
//             (HAR-121). For a resource each concurrent copy needs its own.
//   passEnv   variables passed through from the caller's environment on top of
//             lib.mjs's ENV_ALLOWLIST. A run sees ONLY the allowlist, passEnv,
//             env and its own TMPDIR/TMP/TEMP; everything else the caller has
//             set is dropped (HAR-119). A trailing `*` is a prefix.
//   selfTest  the harness's own tests: a change to the harness runs this suite
//             the full N times instead of once.
//   timeoutSec   hard limit for ONE run; a run that exceeds it is killed and
//             counted as failed. It is a hang guard for the harness, not a
//             test timeout: it is set far above a normal run.
//
// Deliberately absent: `api:acceptance` (apps/api/acceptance/jest.config.ts)
// and `web-e2e:e2e-live` (playwright.live.config.ts). Both hit the live cloud,
// which goal HAR-106 puts out of scope. registry.test.mjs pins that every other
// jest config and every apps/infrastructure/scripts/fixtures/run-*.sh is here.

// Root files every Jest/ts-jest suite depends on.
const JS_ROOT = [
  'package.json',
  'package-lock.json',
  'jest.preset.js',
  'tsconfig.base.json',
  'nx.json',
];

// A prepare step that needs an Nx target (generated types, a build) runs Nx's
// own entry point with node, never `npx nx`: the harness spawns with no shell,
// and on Windows `npx` is a .cmd shim such a spawn cannot find (#1064).
const nx = (...args) => ['node', 'node_modules/nx/bin/nx.js', ...args];
const GENERATE_TYPES = nx('run', 'api-specs:generate-types');

const jest = (config, ...extra) => [
  'node',
  'node_modules/jest/bin/jest.js',
  '-c',
  config,
  '--ci',
  ...extra,
];

// HAR-113: under load every copy is its own Jest, and each Jest starts
// (cores - 1) workers: 3 on a 4-vCPU ubuntu-latest runner, so 8 copies are 32
// node processes. One `api` run peaks at 2.5 GB with 3 workers (1019 tests,
// measured), so 8 copies want ~20 GB of the runner's 16 GB, and the runner was
// killed ("The runner has received a shutdown signal", exit 143). With one
// worker a run peaks at 742 MB: ~6 GB for 8 copies. The copies still contend
// for the CPU (8 on 4 vCPUs), which is what the load pass is for.
const JEST_LOAD = {
  loadArgs: ['--maxWorkers=1'],
  loadArgsReason:
    "one Jest worker per copy: 8 copies x 3 default workers exhaust the runner's 16 GB",
};

// The fixture harnesses under apps/infrastructure/scripts/fixtures. Each is a
// self-contained bash script; ci.yml runs all but run-flex-secret-gate in
// validate-infrastructure; run-flex-secret-gate runs inside the api-interfaces
// Jest suite, which shells out to it.
const FIXTURE_RUNNERS = [
  'run-assert-live-shared-throughput-fixtures.sh',
  'run-collect-live-shared-throughput-fixtures.sh',
  'run-cross-module-propagation-fixtures.sh',
  'run-destroy-guard-fixtures.sh',
  'run-dev-apply-lag-fixtures.sh',
  'run-flex-secret-gate-fixtures.sh',
  'run-iothub-cosmos-partition-key-fixtures.sh',
  'run-live-host-storage-fixtures.sh',
  'run-subscription-spend-alert-fixtures.sh',
];

// HAR-119: Terraform's checkpoint call asks HashiCorp for the latest version
// on every command (terraform fmt included). A run reaches no network for that.
// terraform-tests.sh sets the same itself, for a direct run.
const TERRAFORM_OFFLINE = { CHECKPOINT_DISABLE: '1' };

const fixtureId = file => 'fixtures-' + file.replace(/^run-/, '').replace(/-fixtures\.sh$/, '');

/** @type {import('./lib.mjs').Suite[]} */
export const suites = [
  // --- Go -----------------------------------------------------------------
  {
    id: 'go-data-pusher',
    cwd: 'apps/data-pusher',
    command: ['go', 'test', '-race', '-count=1', './...'],
    paths: ['apps/data-pusher/**'],
    needs: ['go'],
    goModFile: 'apps/data-pusher/go.mod',
    timeoutSec: 600,
  },
  {
    id: 'go-device-controller',
    cwd: 'apps/device-controller',
    command: ['go', 'test', '-race', '-count=1', '-tags', 'testserver', './...'],
    paths: ['apps/device-controller/**'],
    needs: ['go'],
    goModFile: 'apps/device-controller/go.mod',
    timeoutSec: 600,
  },

  // --- Jest ---------------------------------------------------------------
  {
    id: 'api',
    ...JEST_LOAD,
    command: jest('apps/api/jest.config.ts'),
    // #955: imports LIVE_WINDOW_INTERVALS, typed by the generated OpenAPI types.
    prepare: [GENERATE_TYPES],
    // api imports api-interfaces and the api-specs spec, and one test reads
    // the cosmos-db Terraform module.
    paths: ['apps/api/**', 'libs/**', 'apps/infrastructure/modules/cosmos-db/**', ...JS_ROOT],
    needs: ['npm'],
    // 68.4 s a run on the first CI run (1019 tests; about 80 s locally), so
    // 50 serial runs would take about an hour. 3 shards: 17 runs, about 19
    // minutes a job.
    shards: 3,
    timeoutSec: 1200,
  },
  {
    id: 'api-emulator',
    command: jest('apps/api/jest.emulator.config.ts', '--runInBand'),
    // #955: imports LIVE_WINDOW_INTERVALS, typed by the generated OpenAPI types.
    prepare: [GENERATE_TYPES],
    paths: ['apps/api/**', 'libs/**', ...JS_ROOT],
    needs: ['npm', 'cosmos-emulator'],
    env: { COSMOS_EMULATOR_ENDPOINT: 'https://localhost:8081' },
    // The emulator's self-signed certificate, which test-repeat.yml's
    // repeat-emulator job writes to GITHUB_ENV after starting the emulator.
    // Without it no TLS connection to the emulator verifies. (The emulator's
    // key is the published well-known one, which the specs carry themselves.)
    passEnv: ['NODE_EXTRA_CA_CERTS'],
    timeoutSec: 1200,
  },
  {
    id: 'web',
    ...JEST_LOAD,
    command: jest('apps/web/jest.config.ts'),
    // apps/web/project.json test.dependsOn: the generated OpenAPI types.
    prepare: [GENERATE_TYPES],
    paths: ['apps/web/**', 'libs/api-specs/**', 'libs/api-interfaces/**', ...JS_ROOT],
    needs: ['npm'],
    timeoutSec: 1200,
  },
  {
    id: 'web-e2e',
    ...JEST_LOAD,
    command: jest('apps/web-e2e/jest.config.ts'),
    // #1021: live/helpers.test.ts imports LIVE_WINDOW_INTERVALS, typed by the
    // generated OpenAPI types. registry.test.mjs fails a Jest suite whose
    // project reaches @meatgeekv2/api-specs without this.
    prepare: [GENERATE_TYPES],
    paths: ['apps/web-e2e/**', 'libs/api-specs/**', 'libs/live-proofs/**', ...JS_ROOT],
    needs: ['npm'],
    timeoutSec: 600,
  },
  {
    id: 'api-interfaces',
    ...JEST_LOAD,
    command: jest('libs/api-interfaces/jest.config.ts'),
    // Besides its own source, this suite reads the workflows, the Terraform
    // tree, the bootstrap script and package.json files, and runs the
    // web-acceptance leak check (HAR-126). #908: it reads a staged workflow in
    // place of the installed one.
    paths: [
      'libs/api-interfaces/**',
      '.github/workflows/**',
      '.github/staged-workflows/**',
      '.github/scripts/web-acceptance-leak-check.cjs',
      'apps/infrastructure/**',
      'apps/api/package.json',
      ...JS_ROOT,
    ],
    needs: ['npm'],
    // 44.4 s a run on the first CI run (about 56 s locally). 2 shards: 25
    // runs, about 19 minutes a job.
    shards: 2,
    timeoutSec: 1200,
  },
  {
    id: 'live-proofs',
    ...JEST_LOAD,
    command: jest('libs/live-proofs/jest.config.ts'),
    // #949: the bounded poll every TypeScript live proof waits through.
    paths: ['libs/live-proofs/**', ...JS_ROOT],
    needs: ['npm'],
    timeoutSec: 600,
  },
  {
    id: 'api-specs',
    ...JEST_LOAD,
    command: jest('libs/api-specs/jest.config.ts'),
    // #955: imports LIVE_WINDOW_INTERVALS, typed by the generated OpenAPI types.
    prepare: [GENERATE_TYPES],
    paths: ['libs/api-specs/**', ...JS_ROOT],
    needs: ['npm'],
    timeoutSec: 600,
  },

  // --- Shell --------------------------------------------------------------
  // Exactly as ci.yml's validate-infrastructure runs them: through
  // assert-suite-completion.sh, with stdin closed (the harness always closes
  // stdin). bootstrap.test.sh pipes emitted HCL through `terraform fmt -`.
  {
    id: 'bootstrap',
    command: [
      'bash',
      'apps/infrastructure/bootstrap/assert-suite-completion.sh',
      'bootstrap.test.sh',
    ],
    // #908: it reads a staged workflow in place of the installed one.
    paths: ['apps/infrastructure/**', '.github/workflows/**', '.github/staged-workflows/**'],
    needs: ['terraform'],
    env: TERRAFORM_OFFLINE,
    timeoutSec: 600,
  },
  {
    id: 'bootstrap-oidc-subject',
    command: [
      'bash',
      'apps/infrastructure/bootstrap/assert-suite-completion.sh',
      'bootstrap.oidc-subject.integration.test.sh',
    ],
    paths: ['apps/infrastructure/**', '.github/workflows/**'],
    needs: ['terraform'],
    env: TERRAFORM_OFFLINE,
    timeoutSec: 600,
  },
  ...FIXTURE_RUNNERS.map(file => ({
    id: fixtureId(file),
    command: ['bash', `apps/infrastructure/scripts/fixtures/${file}`],
    // The cross-module and partition-key harnesses copy and mutate the whole
    // Terraform tree, so any infrastructure change can move them.
    paths: ['apps/infrastructure/**'],
    needs: [],
    timeoutSec: 600,
  })),

  // --- Terraform ----------------------------------------------------------
  {
    id: 'terraform-tests',
    command: ['bash', 'tools/test-repeat/terraform-tests.sh', 'test'],
    prepare: [['bash', 'tools/test-repeat/terraform-tests.sh', 'init']],
    paths: ['apps/infrastructure/**'],
    needs: ['terraform'],
    // 106-186 s a run on CI by 2026-12 (23 test files, 146 run blocks; it was
    // 70.7 s at 3 shards). 8 shards: at most 7 runs, about 22 minutes a job at
    // 186 s, under the README's 25-minute line (#759).
    shards: 8,
    // Same disarming of ambient Azure auth as validate-infrastructure.
    env: {
      ...TERRAFORM_OFFLINE,
      ARM_USE_OIDC: 'false',
      ARM_USE_CLI: 'false',
      ARM_USE_MSI: 'false',
      ARM_USE_AKS_WORKLOAD_IDENTITY: 'false',
    },
    timeoutSec: 900,
  },

  // --- Browser ------------------------------------------------------------
  {
    id: 'playwright-web-e2e',
    command: [
      'node',
      'node_modules/@playwright/test/cli.js',
      'test',
      '-c',
      'apps/web-e2e/playwright.config.ts',
    ],
    // `nx e2e web-e2e` dependsOn web:build; the build is preparation, the
    // browser test is what repeats.
    prepare: [nx('build', 'web')],
    paths: [
      'apps/web/**',
      'apps/web-e2e/**',
      'libs/api-specs/**',
      'libs/api-interfaces/**',
      ...JS_ROOT,
    ],
    needs: ['npm', 'chromium'],
    // HAR-121: playwright.config.ts serves the build on WEB_E2E_PORT, with
    // --strictPort. Each copy gets its own, 4300 + its copy number, so 8
    // copies serve on 4301-4308 at once; `nx e2e web-e2e` keeps 4300.
    copyEnv: copy => ({ WEB_E2E_PORT: String(4300 + copy) }),
    timeoutSec: 900,
  },

  // --- The no-real-time guard (HAR-127) ----------------------------------------
  {
    id: 'no-real-time-guard',
    command: ['node', 'tools/no-real-time/run-tests.mjs'],
    // One of its tests runs the guard over the whole tracked tree, but the
    // suite only proves the guard itself; CI runs the guard on every change.
    paths: ['tools/no-real-time/**'],
    needs: [],
    timeoutSec: 600,
  },

  // --- The mutation diff planner and findings reporter (#411) -----------------
  {
    id: 'mutation-tool',
    command: ['node', 'tools/mutation/run-tests.mjs'],
    paths: ['tools/mutation/**'],
    needs: [],
    timeoutSec: 300,
  },

  // --- The lint baseline (#674) -----------------------------------------------
  {
    id: 'lint-baseline',
    command: ['node', 'tools/lint-baseline/run-tests.mjs'],
    paths: ['tools/lint-baseline/**'],
    needs: [],
    timeoutSec: 300,
  },

  // --- The CI step time limit (#405) ------------------------------------------
  {
    id: 'bounded-run',
    command: ['node', 'tools/bounded-run/run-tests.mjs'],
    paths: ['tools/bounded-run/**'],
    needs: [],
    timeoutSec: 300,
  },

  // --- The owner-check runner (#661) ------------------------------------------
  {
    id: 'owner-checks',
    command: ['node', 'tools/owner-checks/run-tests.mjs'],
    paths: ['tools/owner-checks/**'],
    needs: [],
    timeoutSec: 300,
  },

  // --- The iOS hand-push sender (#248) ----------------------------------------
  {
    id: 'ios-live-activity-push',
    command: ['node', '--test', 'apps/ios/scripts/test/live-activity-push.test.mjs'],
    // Its own files only: run-live-proof.sh and its test are the
    // ios-live-proof-runner suite below.
    paths: [
      'apps/ios/scripts/live-activity-push.mjs',
      'apps/ios/scripts/test/live-activity-push.test.mjs',
    ],
    needs: [],
    timeoutSec: 300,
  },

  // --- The live iOS proof's simdevice failure messages (#804) -----------------
  {
    id: 'ios-live-proof-runner',
    command: ['node', '--test', 'apps/ios/scripts/test/run-live-proof.test.mjs'],
    // Stand-ins for simdevice, plutil, xcrun and xcodebuild: nothing live.
    paths: ['apps/ios/scripts/run-live-proof.sh', 'apps/ios/scripts/test/run-live-proof.test.mjs'],
    needs: [],
    timeoutSec: 300,
  },

  // --- The live iOS proof's scripts for the Kit's called workflow (#1079) ----
  {
    id: 'ios-live-proof-kit-scripts',
    command: ['node', '--test', 'apps/ios/scripts/test/live-proof-scripts.test.mjs'],
    // Stand-ins for terraform, az, enrol-device.sh, simdevice, xcrun, node
    // (sign-in-metrics.mjs) and run-live-proof.sh: nothing live.
    paths: [
      'apps/ios/scripts/live-proof-env.sh',
      'apps/ios/scripts/live-proof-prove.sh',
      'apps/ios/scripts/live-proof-resolve.sh',
      'apps/ios/scripts/live-proof-verify.sh',
      'apps/ios/scripts/test/live-proof-scripts.test.mjs',
      '.github/scripts/web-acceptance-leak-check.cjs',
    ],
    // The leak check loads otplib.
    needs: ['npm'],
    timeoutSec: 300,
  },

  // --- The live iOS proof's API warm-up (#932) --------------------------------
  {
    id: 'ios-api-warm',
    command: ['node', '--test', 'apps/ios/scripts/test/api-warm.test.mjs'],
    // A fake fetch and clock: no live API.
    paths: ['apps/ios/scripts/api-warm.mjs', 'apps/ios/scripts/test/api-warm.test.mjs'],
    needs: [],
    timeoutSec: 300,
  },

  // --- The live iOS proof's metrics check (#881) ------------------------------
  {
    id: 'ios-sign-in-metrics',
    command: ['node', '--test', 'apps/ios/scripts/test/sign-in-metrics.test.mjs'],
    // A fake workspace and clock; main.tf is read for the rules' PromQL.
    paths: [
      'apps/ios/scripts/sign-in-metrics.mjs',
      'apps/ios/scripts/test/sign-in-metrics.test.mjs',
      'apps/infrastructure/modules/monitoring/main.tf',
    ],
    needs: [],
    timeoutSec: 300,
  },

  // --- The harness itself -----------------------------------------------------
  {
    id: 'test-repeat-harness',
    command: ['node', 'tools/test-repeat/run-tests.mjs'],
    paths: ['tools/test-repeat/**', '.github/workflows/test-repeat.yml'],
    needs: [],
    // Its paths ARE the harness paths, so every change that selects it is a
    // harness change; without this it would only ever run once.
    selfTest: true,
    timeoutSec: 600,
  },
];

/**
 * HAR-119: variables some suite's code reads by name, with no fallback, that
 * the harness deliberately does NOT pass through (they are neither in
 * ENV_ALLOWLIST nor in any passEnv). registry.test.mjs scans each suite's
 * source for such reads and fails on one that is in none of the three; add it
 * to a suite's passEnv if a run needs it, or here, with the reason, if not.
 */
/** #966: what the Device driver hands the fake simdevice; no run reads it from the runner. */
const FAKE_SIMDEVICE_ENV =
  "read only by libs/live-proofs/src/cli/fake-simdevice.cjs, from the environment the Device driver builds for it from commands.spec.ts's flags (#966); never the runner's";

export const droppedEnv = {
  // An entry looks like
  //   NAME: 'why no run needs it, e.g. "a deployed app setting; the specs set their own"',
  STRYKER_MUTATOR_WORKER:
    "set only by Stryker's own workers under `nx run api:mutate` and `nx run web:mutate`; a repeat run is plain Jest, where it is unset and the source-text specs (contract.spec.ts, preview-config.spec.ts and the others whose tests are `itOnSourceText`) run their scans",
  STATE_DIRECTORY:
    "set only by systemd (StateDirectory= in meatgeek-controller.service) for the Device controller's main.go; no test reads it, internal/unitstore's tests pass their own path (#1009)",
  MEATGEEK_STATE_DIR: FAKE_SIMDEVICE_ENV,
  MEATGEEK_DEVICE_ID: FAKE_SIMDEVICE_ENV,
  MEATGEEK_DPS_ID_SCOPE: FAKE_SIMDEVICE_ENV,
};
