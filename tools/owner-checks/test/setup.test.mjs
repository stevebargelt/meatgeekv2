import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SetupError, setUp, stopCooks } from '../lib/setup.mjs';
import { fakeApi, fakeCtx, fakeShell } from './fakes.mjs';

const SIM = '/repo/apps/data-pusher/dist/simdevice';
const PEM = '/home/o/.meatgeek/owner-sim-1.pem';

test('a fresh checkout: builds simdevice, creates and enrols the identity, claims through the API', async () => {
  const f = fakeApi();
  const shell = fakeShell({ apiState: f.state });
  const { ctx } = fakeCtx({ shell });
  await setUp(ctx, f.api);
  assert.ok(shell.calls.includes('go build -o dist/simdevice ./cmd/simdevice'));
  assert.ok(
    shell.calls.includes(
      'simdevice identity init --device-id owner-sim-1 --state-dir /home/o/.meatgeek/owner-sim-1'
    )
  );
  assert.equal(shell.files[PEM], '-----BEGIN CERTIFICATE-----\n');
  assert.ok(
    shell.calls.some(c =>
      c.startsWith(
        `bash /repo/apps/data-pusher/deploy/enrol-device.sh --device-id owner-sim-1 --certificate ${PEM}`
      )
    )
  );
  assert.ok(shell.calls.includes('simdevice --twin --count 0'));
  assert.deepEqual(f.state.claims, [
    { deviceId: 'owner-sim-1', claimCode: '7K3M-9QXR-2HTV', name: 'Sim smoker' },
  ]);
  assert.equal(ctx.simEnv.MEATGEEK_DPS_ID_SCOPE, '0ne00TEST');
});

test('run again: nothing is built or claimed; the identity and the enrolment are re-checked', async () => {
  const f = fakeApi({ owned: true });
  const shell = fakeShell({ apiState: f.state, files: { [SIM]: 60, [PEM]: 'pem' } });
  const { ctx, out } = fakeCtx({ shell });
  await setUp(ctx, f.api);
  assert.ok(!shell.calls.some(c => c.startsWith('go build')));
  assert.deepEqual(
    shell.calls.filter(c => c.startsWith('simdevice')),
    ['simdevice identity init --device-id owner-sim-1 --state-dir /home/o/.meatgeek/owner-sim-1'],
    'only identity init, which keeps an existing key'
  );
  assert.ok(!out.some(l => l.startsWith('Creating the identity')));
  assert.equal(f.state.claims, undefined);
  assert.equal(shell.calls.filter(c => c.includes('enrol-device.sh')).length, 1);
});

test('a .pem left from an older key: the certificate of the key in the state directory replaces it', async () => {
  const f = fakeApi({ owned: true });
  const shell = fakeShell({ apiState: f.state, files: { [SIM]: 60, [PEM]: 'stale certificate' } });
  const { ctx } = fakeCtx({ shell });
  await setUp(ctx, f.api);
  assert.equal(shell.files[PEM], '-----BEGIN CERTIFICATE-----\n');
  const init = shell.calls.findIndex(c => c.startsWith('simdevice identity init'));
  const enrol = shell.calls.findIndex(c => c.includes('enrol-device.sh'));
  assert.ok(init >= 0 && init < enrol, 'the .pem is rewritten before it is enrolled');
});

test('claimed by another account (no claim code): stops with the fix, claims nothing', async () => {
  const f = fakeApi();
  const claimed = { code: 0, stdout: '{"deviceId":"owner-sim-1","state":"claimed"}\n', stderr: '' };
  const shell = fakeShell({
    apiState: f.state,
    files: { [SIM]: 60, [PEM]: 'pem' },
    fail: { 'simdevice claim-code': claimed },
  });
  const { ctx, asked } = fakeCtx({ shell });
  await assert.rejects(
    setUp(ctx, f.api),
    e =>
      e instanceof SetupError && /its state is "claimed"/.test(e.message) && /az login/.test(e.fix)
  );
  assert.equal(f.state.claims, undefined);
  assert.deepEqual(asked, []);
});

test('a source newer than simdevice rebuilds it', async () => {
  const f = fakeApi({ owned: true });
  const shell = fakeShell({ apiState: f.state, files: { [SIM]: 40, [PEM]: 'pem' } });
  const { ctx } = fakeCtx({ shell });
  await setUp(ctx, f.api);
  assert.ok(shell.calls.includes('go build -o dist/simdevice ./cmd/simdevice'));
});

test('a running Cook on the Device is stopped', async () => {
  const f = fakeApi({ owned: true });
  f.state.cooks.set('old', { id: 'old', deviceId: 'owner-sim-1', status: 'active' });
  f.state.cooks.set('pi', { id: 'pi', deviceId: 'real-pi', status: 'active' });
  const shell = fakeShell({ apiState: f.state, files: { [SIM]: 60, [PEM]: 'pem' } });
  const { ctx } = fakeCtx({ shell });
  await setUp(ctx, f.api);
  assert.deepEqual(
    f.active().map(c => c.id),
    ['pi'],
    "only the simulated Device's Cook is stopped"
  );
});

test('the running Cooks are read from every page', async () => {
  const f = fakeApi({ owned: true });
  f.state.pageSize = 1;
  for (const id of ['a', 'b', 'c'])
    f.state.cooks.set(id, { id, deviceId: 'owner-sim-1', status: 'active' });
  const shell = fakeShell({ apiState: f.state, files: { [SIM]: 60, [PEM]: 'pem' } });
  const { ctx } = fakeCtx({ shell });
  const stopped = await stopCooks(ctx, f.api);
  assert.deepEqual(stopped, ['a', 'b', 'c']);
  assert.deepEqual(f.active(), []);
});

test('a name the owner already uses: claims under the second name', async () => {
  const f = fakeApi();
  const shell = fakeShell({ apiState: f.state, files: { [SIM]: 60, [PEM]: 'pem' } });
  const { ctx } = fakeCtx({ shell });
  let first = true;
  const claim = f.api.claimDevice;
  f.api.claimDevice = async req => {
    if (first) {
      first = false;
      return { status: 409, body: { error: 'DEVICE_CONFLICT' } };
    }
    return claim(req);
  };
  await setUp(ctx, f.api);
  assert.deepEqual(
    f.state.claims.map(c => c.name),
    ['Sim smoker (owner-sim-1)']
  );
});

test('the API refuses the claim: prints the one link and waits for the owner', async () => {
  const f = fakeApi({ claimStatus: 403 });
  const shell = fakeShell({ apiState: f.state, files: { [SIM]: 60, [PEM]: 'pem' } });
  const { ctx, out, asked } = fakeCtx({ shell });
  const ask = ctx.ask;
  ctx.ask = async (prompt, o) => {
    f.state.owned = true; // the owner claimed it on the web
    return ask(prompt, o);
  };
  await setUp(ctx, f.api);
  assert.ok(out.includes('  https://web.example/devices/claim?deviceId=owner-sim-1'));
  assert.equal(asked.length, 1);
});

for (const [tool, fix] of [
  ['az', 'brew install azure-cli'],
  ['gh', 'brew install gh'],
  ['go', 'brew install go'],
]) {
  test(`${tool} missing: stops with the exact fix, before touching anything`, async () => {
    const f = fakeApi();
    const shell = fakeShell({ apiState: f.state, missing: [tool] });
    const { ctx } = fakeCtx({ shell });
    await assert.rejects(setUp(ctx, f.api), e => e instanceof SetupError && e.fix === fix);
    assert.deepEqual(f.state.calls, []);
  });
}

test('not signed in to az or gh: the fix is the sign-in', async () => {
  for (const [key, fix] of [
    ['az account', 'az login'],
    ['gh auth', 'gh auth login'],
  ]) {
    const shell = fakeShell({ fail: { [key]: { code: 1, stdout: '', stderr: 'no' } } });
    const { ctx } = fakeCtx({ shell });
    await assert.rejects(setUp(ctx, fakeApi().api), e => e instanceof SetupError && e.fix === fix);
  }
});

test('the wrong subscription (no DPS found): the fix sets the dev subscription', async () => {
  const shell = fakeShell({ fail: { 'az iot': { code: 0, stdout: '\n', stderr: '' } } });
  const { ctx } = fakeCtx({ shell });
  await assert.rejects(
    setUp(ctx, fakeApi().api),
    e => e instanceof SetupError && e.fix.startsWith('az account set')
  );
});

test('no azure-iot extension: installs it', async () => {
  const f = fakeApi({ owned: true });
  const shell = fakeShell({
    apiState: f.state,
    files: { [SIM]: 60, [PEM]: 'pem' },
    fail: { 'az extension': { code: 1, stdout: '', stderr: 'not installed' } },
  });
  const { ctx } = fakeCtx({ shell });
  const exec = ctx.exec;
  const added = [];
  ctx.exec = (cmd, args, o) => {
    if (args[1] !== 'add') return exec(cmd, args, o);
    added.push(args.join(' '));
    return Promise.resolve({ code: 0, stdout: '', stderr: '' });
  };
  await setUp(ctx, f.api);
  assert.deepEqual(added, ['extension add --name azure-iot -y']);
});
