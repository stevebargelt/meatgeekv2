// #1079: the scripts the Kit's ios-live-proof.yml runs. live-proof-resolve.sh
// (from main, signed in to Azure) prints KEY=value lines and nothing else on
// stdout; live-proof-prove.sh (the pull request's code, no Azure) reads the
// acceptance user and the device key from $LIVE_PROOF_ACCOUNT, never from the
// environment; live-proof-verify.sh checks its inputs. Terraform, az,
// enrol-device.sh, simdevice and run-live-proof.sh are stand-ins.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..');
const RESOLVE = join(SCRIPTS, 'live-proof-resolve.sh');
const PROVE = join(SCRIPTS, 'live-proof-prove.sh');
const VERIFY = join(SCRIPTS, 'live-proof-verify.sh');
const ENV_LIB = join(SCRIPTS, 'live-proof-env.sh');

// Stand-in values: none is a real credential.
const PASSWORD = 'file-pass word=$HOME';
const TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
const KEY_PEM = '-----BEGIN PRIVATE KEY-----\nc3RhbmQtaW4=\n-----END PRIVATE KEY-----\n';
const KEY_B64 = Buffer.from(KEY_PEM).toString('base64');

const roots = [];
after(() => roots.forEach(root => rmSync(root, { recursive: true, force: true })));

function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'live-proof-scripts-'));
  roots.push(root);
  mkdirSync(join(root, 'bin'));
  return root;
}

function executable(path, body) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function run(script, root, env, args = []) {
  return spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    env: { PATH: `${join(root, 'bin')}:${process.env.PATH}`, HOME: root, ...env },
  });
}

describe('live-proof-env.sh', () => {
  const kv = (root, file, ...keys) =>
    spawnSync('bash', ['-c', `. "${ENV_LIB}"; ${keys.join('; ')}`], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, F: file },
    });

  it('reads a value as data, split at the first =, the last one winning', () => {
    const root = scratch();
    const file = join(root, 'account');
    writeFileSync(
      file,
      ['# comment', '', 'A=first', 'A=x=$(touch pwned) "q"', 'B=two words\r', 'EMPTY='].join('\n')
    );
    assert.equal(kv(root, file, 'kv_get "$F" A').stdout, 'x=$(touch pwned) "q"');
    assert.equal(kv(root, file, 'kv_get "$F" B').stdout, 'two words');
    assert.equal(existsSync(join(root, 'pwned')), false);
    assert.equal(kv(root, file, 'kv_get "$F" EMPTY').status, 1);
    assert.equal(kv(root, file, 'kv_get "$F" NONE').status, 1);
    assert.equal(kv(root, file, 'kv_missing "$F" A NONE B EMPTY').stdout, 'NONE EMPTY');
  });
});

describe('live-proof-resolve.sh', () => {
  function stubs(root, { device = 'sim-1', authType = '' } = {}) {
    const outputs = {
      iot_hub_hostname: 'hub.azure-devices.net',
      simulated_device_id: device,
      dps_name: 'meatgeek-dps',
      dps_id_scope: '0ne00ABCDEF',
      device_metrics_query_endpoint: 'https://amw.example.prometheus.monitor.azure.com',
    };
    const cases = Object.entries(outputs)
      .map(([k, v]) => `  ${k}) printf '%s' '${v}' ;;`)
      .join('\n');
    executable(
      join(root, 'bin', 'terraform'),
      [
        'echo "terraform $*" >> "$HOME/calls"',
        '[ "$2" = output ] || { echo "Terraform has been successfully initialized!"; exit 0; }',
        'case "$4" in',
        cases,
        'esac',
      ].join('\n')
    );
    executable(
      join(root, 'bin', 'az'),
      [
        'echo "az $*" >> "$HOME/calls"',
        'case "$1 $2" in',
        "  'account show') echo 00000000-0000-0000-0000-000000000000 ;;",
        authType
          ? `  'iot hub') if [ "$4" = show ]; then echo ${authType}; fi ;;`
          : `  'iot hub') echo 'DeviceNotFound' >&2; exit 3 ;;`,
        'esac',
      ].join('\n')
    );
    executable(join(root, 'enrol'), 'echo "enrol $*" >> "$HOME/calls"; echo "unchanged $2"');
    writeFileSync(join(root, 'device.crt'), 'stand-in certificate\n');
  }
  const env = root => ({
    LIVE_PROOF_DEVICE_CERT: join(root, 'device.crt'),
    LIVE_PROOF_ENROL: join(root, 'enrol'),
    LIVE_PROOF_SKIP_EXTENSION: '1',
  });

  it('prints only KEY=value lines on stdout, every log on stderr', () => {
    const root = scratch();
    stubs(root);
    const result = run(RESOLVE, root, env(root));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      [
        'IOT_HUB_HOSTNAME=hub.azure-devices.net',
        'SIMULATED_DEVICE_ID=sim-1',
        'DPS_NAME=meatgeek-dps',
        'DPS_ID_SCOPE=0ne00ABCDEF',
        'DPS_HOST=meatgeek-dps.azure-devices-provisioning.net',
        'DEVICE_METRICS_QUERY_ENDPOINT=https://amw.example.prometheus.monitor.azure.com',
        'IOS_DEVICE_ID=sim-1-ios',
        '',
      ].join('\n')
    );
    assert.match(result.stderr, /successfully initialized/);
    assert.match(result.stderr, /unchanged sim-1-ios/);
    const calls = readFileSync(join(root, 'calls'), 'utf8');
    assert.match(
      calls,
      /enrol --device-id sim-1-ios --certificate .*device\.crt --auth-type login --dps meatgeek-dps\.azure-devices-provisioning\.net --hub hub\.azure-devices\.net/
    );
    assert.doesNotMatch(calls, /device-identity delete/);
  });

  it('deletes a hub identity left from the SAS days before it enrols', () => {
    const root = scratch();
    stubs(root, { authType: 'sas' });
    const result = run(RESOLVE, root, env(root));
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      readFileSync(join(root, 'calls'), 'utf8'),
      /device-identity delete --hub-name hub\.azure-devices\.net --device-id sim-1-ios/
    );
  });

  it('fails with exit 2 and prints nothing when the device certificate is missing', () => {
    const root = scratch();
    stubs(root);
    rmSync(join(root, 'device.crt'));
    const result = run(RESOLVE, root, env(root));
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /no device certificate/);
  });

  it('fails, printing no line, when an output is empty', () => {
    const root = scratch();
    stubs(root, { device: '' });
    const result = run(RESOLVE, root, env(root));
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /simulated_device_id is empty/);
  });
});

describe('live-proof-prove.sh', () => {
  function setup(root, account) {
    writeFileSync(join(root, 'device.crt'), 'stand-in certificate\n');
    writeFileSync(join(root, 'account'), account.join('\n') + '\n');
    writeFileSync(join(root, 'resolved'), 'IOS_DEVICE_ID=sim-1-ios\nDPS_ID_SCOPE=0ne00ABCDEF\n');
    executable(
      join(root, 'simdevice'),
      'echo "simdevice $MEATGEEK_DEVICE_ID $MEATGEEK_DPS_ID_SCOPE $*" >> "$HOME/calls"; echo \'{"msg":"enrolment: sim-1-ios assigned after 4 s"}\' >&2'
    );
    // Records what the proof would get, and the key file's mode.
    executable(
      join(root, 'runner'),
      [
        'key="$ACCEPTANCE_IOS_STATE_DIR/identity/device.key"',
        '{ echo "upn=$ACCEPTANCE_USER_UPN"; echo "password=$ACCEPTANCE_USER_PASSWORD"; echo "totp=$ACCEPTANCE_USER_TOTP_SECRET";',
        '  echo "device=$ACCEPTANCE_IOS_DEVICE_ID scope=$ACCEPTANCE_DPS_ID_SCOPE";',
        // GNU stat first: on Linux `stat -f` is file-system status and succeeds.
        '  echo "mode=$(stat -c %a "$key" 2>/dev/null || stat -f %Lp "$key")"; cat "$key"; } > "$HOME/seen"',
        'echo "PASS 1. signed in"',
        'echo "METRIC ios-sign-in-retries ${RETRIES:-0}"',
        'echo "noise the log keeps to itself"',
      ].join('\n')
    );
    // Stands in for web-acceptance-leak-check.cjs (its own tests are in
    // web-acceptance-diagnostics.spec.ts), which needs otplib from npm ci:
    // as it, it reads the password from ACCEPTANCE_USER_PASSWORD and exits 1
    // on a finding. LEAK_EXIT forces its status (2: could not finish).
    executable(
      join(root, 'leak-check'),
      [
        'echo "leak-check $1" >> "$HOME/calls"',
        '[ -z "${LEAK_EXIT:-}" ] || exit "$LEAK_EXIT"',
        'if grep -qF -- "$ACCEPTANCE_USER_PASSWORD" "$1"; then exit 1; fi',
      ].join('\n')
    );
  }
  const env = (root, extra = {}) => ({
    LIVE_PROOF_ACCOUNT: join(root, 'account'),
    LIVE_PROOF_RESOLVED: join(root, 'resolved'),
    LIVE_PROOF_EVIDENCE: join(root, 'evidence'),
    LIVE_PROOF_SHA: 'abc1234',
    LIVE_PROOF_SIMDEVICE_BIN: join(root, 'simdevice'),
    LIVE_PROOF_RUNNER: join(root, 'runner'),
    LIVE_PROOF_DEVICE_CERT: join(root, 'device.crt'),
    LIVE_PROOF_LEAK_CHECK: join(root, 'leak-check'),
    ...extra,
  });
  const FULL = [
    'ACCEPTANCE_USER_UPN=acceptance@example.test',
    `ACCEPTANCE_USER_PASSWORD=${PASSWORD}`,
    `ACCEPTANCE_USER_TOTP_SECRET=${TOTP_SECRET}`,
    `IOS_DEVICE_KEY_B64=${KEY_B64}`,
  ];

  it("hands the proof the account file's values, not the environment's", () => {
    const root = scratch();
    setup(root, FULL);
    const result = run(
      PROVE,
      root,
      env(root, { ACCEPTANCE_USER_UPN: 'env@example.test', ACCEPTANCE_USER_PASSWORD: 'from-env' })
    );
    assert.equal(result.status, 0, result.stderr);
    const seen = readFileSync(join(root, 'seen'), 'utf8');
    assert.match(seen, /^upn=acceptance@example\.test$/m);
    assert.ok(seen.includes(`password=${PASSWORD}\n`));
    assert.match(seen, /^device=sim-1-ios scope=0ne00ABCDEF$/m);
    assert.match(seen, /^mode=600$/m);
    assert.ok(seen.endsWith(KEY_PEM));
    const calls = readFileSync(join(root, 'calls'), 'utf8');
    assert.match(calls, /simdevice sim-1-ios 0ne00ABCDEF --twin --count 0/);
    // The leak check is given the proof's raw output.
    assert.match(calls, /^leak-check \S+\/ios-acceptance\.log$/m);
    // The step lines reach the log at once; the rest only after the leak
    // check found nothing in it.
    assert.match(result.stdout, /^PASS 1\. signed in$/m);
    const [beforeCheck, afterCheck = ''] = result.stdout.split(
      /^::group::.*leak check found nothing.*$/m
    );
    assert.doesNotMatch(beforeCheck, /noise/);
    assert.match(afterCheck, /^noise the log keeps to itself$/m);
  });

  it('fails with exit 2, naming the key, when the account file lacks one the environment holds', () => {
    const root = scratch();
    setup(
      root,
      FULL.filter(line => !line.startsWith('ACCEPTANCE_USER_PASSWORD='))
    );
    const result = run(PROVE, root, env(root, { ACCEPTANCE_USER_PASSWORD: 'from-env' }));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /lacks: ACCEPTANCE_USER_PASSWORD/);
    assert.equal(existsSync(join(root, 'seen')), false);
  });

  it('writes summary.md into the evidence folder, with the sign-in retry (#992)', () => {
    const root = scratch();
    setup(root, FULL);
    const result = run(PROVE, root, env(root, { RETRIES: '1' }));
    assert.equal(result.status, 0, result.stderr);
    const summary = readFileSync(join(root, 'evidence', 'summary.md'), 'utf8');
    assert.match(summary, /Commit `abc1234`/);
    assert.match(summary, /\*\*Sign-in retry \(#992\):\*\* step 1 failed on Microsoft's side/);
    assert.match(summary, /^PASS 1\. signed in$/m);
    assert.doesNotMatch(summary, /noise/);
  });

  it("still writes summary.md, keeping the proof's failure, when the screenshot export fails", () => {
    const root = scratch();
    setup(root, FULL);
    // The proof fails after testing began (a result bundle exists), and
    // xcresulttool cannot export it.
    executable(
      join(root, 'runner'),
      'mkdir -p "$IOS_LIVE_RESULT_BUNDLE"; echo "FAIL 2. cook pushed reading"; exit 3'
    );
    executable(join(root, 'bin', 'xcrun'), 'echo "xcresulttool: broken bundle" >&2; exit 1');
    const result = run(PROVE, root, env(root));
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /could not export the screenshots/);
    const summary = readFileSync(join(root, 'evidence', 'summary.md'), 'utf8');
    assert.match(summary, /^FAIL 2\. cook pushed reading$/m);
  });

  it('fails a passing proof whose screenshot export fails', () => {
    const root = scratch();
    setup(root, FULL);
    executable(
      join(root, 'runner'),
      'mkdir -p "$IOS_LIVE_RESULT_BUNDLE"; echo "PASS 1. signed in"'
    );
    executable(join(root, 'bin', 'xcrun'), 'exit 1');
    const result = run(PROVE, root, env(root));
    assert.equal(result.status, 1);
    assert.equal(existsSync(join(root, 'evidence', 'summary.md')), true);
  });

  it('masks each secret value on GitHub Actions before simdevice or the proof runs', () => {
    const root = scratch();
    setup(root, FULL);
    const result = run(PROVE, root, env(root, { GITHUB_ACTIONS: 'true' }));
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.split('\n');
    const masks = lines.filter(line => line.startsWith('::add-mask::'));
    assert.deepEqual(masks, [
      `::add-mask::${PASSWORD}`,
      `::add-mask::${TOTP_SECRET}`,
      `::add-mask::${KEY_B64}`,
    ]);
    // Before any other line: the registration's note is the first.
    assert.ok(lines.indexOf(masks[2]) < lines.findIndex(line => line.includes('registered')));
    // Off GitHub Actions, nothing is masked (the other tests' runs).
    assert.doesNotMatch(run(PROVE, root, env(root)).stdout, /::add-mask::/);
  });

  it('fails with exit 2 when the device key is not a base64 PEM private key', () => {
    const root = scratch();
    setup(root, [
      ...FULL.filter(line => !line.startsWith('IOS_DEVICE_KEY_B64=')),
      `IOS_DEVICE_KEY_B64=${Buffer.from('not a key\n').toString('base64')}`,
    ]);
    const result = run(PROVE, root, env(root));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /IOS_DEVICE_KEY_B64 is not a base64 PEM private key/);
    assert.equal(existsSync(join(root, 'seen')), false);
  });

  it('writes no evidence when the leak check finds the password in the output', () => {
    const root = scratch();
    setup(root, FULL);
    executable(join(root, 'runner'), `echo 'PASS 1. signed in'; echo '${PASSWORD}'`);
    const result = run(PROVE, root, env(root));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /leak check did not pass \(exit 1\)/);
    assert.equal(existsSync(join(root, 'evidence', 'summary.md')), false);
    // Nor is the proof's full output printed.
    assert.ok(!result.stdout.includes(PASSWORD));
    assert.ok(!result.stderr.includes(PASSWORD));
  });

  it('writes no evidence when the leak check could not finish', () => {
    const root = scratch();
    setup(root, FULL);
    const result = run(PROVE, root, env(root, { LEAK_EXIT: '2' }));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /leak check did not pass \(exit 2\)/);
    assert.equal(existsSync(join(root, 'evidence', 'summary.md')), false);
    assert.doesNotMatch(result.stdout, /noise/);
  });
});

describe('live-proof-verify.sh', () => {
  it('runs the metrics check from the proof start, against the resolved endpoint, with a fresh token', () => {
    const root = scratch();
    writeFileSync(
      join(root, 'resolved'),
      'IOS_DEVICE_ID=sim-1-ios\nDEVICE_METRICS_QUERY_ENDPOINT=https://amw.example\n'
    );
    executable(join(root, 'bin', 'az'), 'echo "az $*" >> "$HOME/calls"; echo stand-in-token');
    // Stands in for `node sign-in-metrics.mjs`: records what it was given.
    executable(
      join(root, 'bin', 'node'),
      'echo "node $* endpoint=$PROMETHEUS_QUERY_ENDPOINT token=$PROMETHEUS_TOKEN" >> "$HOME/calls"; exit 4'
    );
    const result = run(VERIFY, root, {
      LIVE_PROOF_RESOLVED: join(root, 'resolved'),
      LIVE_PROOF_STARTED: '100',
      LIVE_PROOF_FINISHED: '200',
    });
    // sign-in-metrics.mjs's status is the step's.
    assert.equal(result.status, 4, result.stderr);
    const calls = readFileSync(join(root, 'calls'), 'utf8');
    assert.match(
      calls,
      /^az account get-access-token --resource https:\/\/prometheus\.monitor\.azure\.com /m
    );
    assert.match(
      calls,
      /^node \S*sign-in-metrics\.mjs --since 100 endpoint=https:\/\/amw\.example token=stand-in-token$/m
    );
    assert.doesNotMatch(result.stdout + result.stderr, /stand-in-token/);
  });

  it('fails with exit 2 when the resolved file lacks the metrics endpoint', () => {
    const root = scratch();
    writeFileSync(join(root, 'resolved'), 'IOS_DEVICE_ID=sim-1-ios\n');
    const result = run(VERIFY, root, {
      LIVE_PROOF_RESOLVED: join(root, 'resolved'),
      LIVE_PROOF_STARTED: '100',
      LIVE_PROOF_FINISHED: '200',
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /lacks: DEVICE_METRICS_QUERY_ENDPOINT/);
  });

  it("fails with exit 2 when the proof's times are not Unix seconds", () => {
    const root = scratch();
    writeFileSync(join(root, 'resolved'), 'DEVICE_METRICS_QUERY_ENDPOINT=https://amw.example\n');
    const result = run(VERIFY, root, {
      LIVE_PROOF_RESOLVED: join(root, 'resolved'),
      LIVE_PROOF_STARTED: 'yesterday',
      LIVE_PROOF_FINISHED: '200',
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /LIVE_PROOF_STARTED is not Unix seconds/);
  });
});
