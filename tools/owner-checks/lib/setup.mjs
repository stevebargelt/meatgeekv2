// The setup every owner check shares, idempotent: run it again and it does only
// what is missing. Anything the runner cannot do itself (install a tool, sign
// in) stops it with a SetupError that carries the exact fix.
import path from 'node:path';

export class SetupError extends Error {
  constructor(problem, fix) {
    super(`${problem}\n  Fix: ${fix}\n  Then run this command again.`);
    this.problem = problem;
    this.fix = fix;
  }
}

const TOOLS = [
  ['az', ['version', '-o', 'none'], 'brew install azure-cli'],
  ['gh', ['--version'], 'brew install gh'],
  ['go', ['version'], 'brew install go'],
  ['python3', ['--version'], 'xcode-select --install'],
];

export const CLAIM_NAME = 'Sim smoker';

/** Paths of the simulated Device's files. */
export function devicePaths(ctx) {
  const pusher = path.join(ctx.root, 'apps/data-pusher');
  return {
    pusher,
    simdevice: path.join(pusher, 'dist/simdevice'),
    enrol: path.join(pusher, 'deploy/enrol-device.sh'),
    pem: `${ctx.stateDir}.pem`,
  };
}

async function must(ctx, cmd, args, what, fix, opts = {}) {
  const r = await ctx.exec(cmd, args, opts);
  if (r.code !== 0) throw new SetupError(`${what} failed:\n${(r.stderr || r.stdout).trim()}`, fix);
  return r.stdout;
}

/** The tools (all but those in `skip`) and the az and gh sign-ins. */
async function checkSignIns(ctx, skip = []) {
  for (const [tool, args, fix] of TOOLS.filter(([t]) => !skip.includes(t))) {
    const r = await ctx.exec(tool, args);
    if (r.code !== 0) throw new SetupError(`\`${tool}\` is not installed (or does not run).`, fix);
  }
  if ((await ctx.exec('az', ['account', 'show', '-o', 'none'])).code !== 0) {
    throw new SetupError('The Azure CLI is not signed in.', 'az login');
  }
  if ((await ctx.exec('gh', ['auth', 'status'])).code !== 0) {
    throw new SetupError('The GitHub CLI is not signed in.', 'gh auth login');
  }
}

/** The tools and sign-ins. Returns the DPS ID scope simdevice connects with. */
export async function checkTools(ctx) {
  await checkSignIns(ctx);
  if (
    (await ctx.exec('az', ['extension', 'show', '--name', 'azure-iot', '-o', 'none'])).code !== 0
  ) {
    ctx.out('Installing the azure-iot extension for az…');
    await must(
      ctx,
      'az',
      ['extension', 'add', '--name', 'azure-iot', '-y'],
      'az extension add',
      'az extension add --name azure-iot'
    );
  }
  const scope = (
    await must(
      ctx,
      'az',
      [
        'iot',
        'dps',
        'list',
        '-g',
        ctx.resourceGroup,
        '--query',
        '[0].properties.idScope',
        '-o',
        'tsv',
      ],
      'Reading the DPS ID scope',
      'az login'
    )
  ).trim();
  if (!scope) {
    throw new SetupError(
      `az found no Device Provisioning Service in ${ctx.resourceGroup}: it is on the wrong subscription.`,
      'az account set --subscription "$(gh variable get AZURE_SUBSCRIPTION_ID --env development -R stevebargelt/meatgeekv2)"'
    );
  }
  return scope;
}

/** Builds simdevice when any Go source of data-pusher is newer than the binary. */
export async function buildSimdevice(ctx) {
  const p = devicePaths(ctx);
  const built = ctx.fs.exists(p.simdevice) ? ctx.fs.mtimeMs(p.simdevice) : -1;
  if (built >= ctx.fs.newestSourceMtimeMs(p.pusher)) return false;
  ctx.out('Building simdevice…');
  await must(
    ctx,
    'go',
    ['build', '-o', 'dist/simdevice', './cmd/simdevice'],
    'go build',
    'cd apps/data-pusher && make build',
    {
      cwd: p.pusher,
    }
  );
  return true;
}

/**
 * Creates the Device's identity when it has none, and enrols it. Both steps run
 * every time: `identity init` creates the key only when the state directory has
 * none and always prints its certificate, so the `.pem` enrolled is always the
 * key simdevice connects with; enrol-device.sh is idempotent.
 */
export async function ensureIdentity(ctx) {
  const p = devicePaths(ctx);
  const created = !ctx.fs.exists(p.pem);
  if (created) ctx.out(`Creating the identity of ${ctx.deviceId}…`);
  ctx.fs.mkdir(path.dirname(p.pem));
  const pem = await must(
    ctx,
    p.simdevice,
    ['identity', 'init', '--device-id', ctx.deviceId, '--state-dir', ctx.stateDir],
    'simdevice identity init',
    `rm -rf ${ctx.stateDir} ${p.pem}`
  );
  ctx.fs.writeFile(p.pem, pem);
  await must(
    ctx,
    'bash',
    [p.enrol, '--device-id', ctx.deviceId, '--certificate', p.pem],
    `Enrolling ${ctx.deviceId}`,
    'az login, and check you can read meatgeek-v2-dev-rg'
  );
  return created;
}

/** Claims the Device for the signed-in owner when it is not theirs yet. */
export async function ensureClaimed(ctx, api) {
  const got = await api.getDevice(ctx.deviceId);
  if (got.status === 200) return false;
  if (got.status !== 404)
    throw new SetupError(`GET /devices/${ctx.deviceId}: HTTP ${got.status}`, 'az login');
  const p = devicePaths(ctx);
  ctx.out(`Claiming ${ctx.deviceId}…`);
  await must(
    ctx,
    p.simdevice,
    ['--twin', '--count', '0'],
    'simdevice --twin --count 0',
    'see the output above',
    {
      env: ctx.simEnv,
    }
  );
  const out = await must(
    ctx,
    p.simdevice,
    ['claim-code'],
    'simdevice claim-code',
    'see the output above',
    {
      env: ctx.simEnv,
    }
  );
  const { state, claimCode: code } = JSON.parse(out.trim().split('\n').pop());
  if (!code) {
    // `claimed` while GET /devices is 404: another account holds this Device.
    throw new SetupError(
      `${ctx.deviceId} has no claim code to offer (its state is "${state}"): another account has claimed it.`,
      `sign in with the account that claimed it (az login), or, signed in as that account at ${ctx.webUrl}, release it (its Devices list → Release)`
    );
  }
  for (const name of [CLAIM_NAME, `${CLAIM_NAME} (${ctx.deviceId})`]) {
    const r = await api.claimDevice({ deviceId: ctx.deviceId, claimCode: code, name });
    if (r.status === 200 || r.status === 201) return true;
    if (r.status !== 409) break;
  }
  // The API refused (the code expired, or the device is someone else's): the web page is the way left.
  ctx.out(
    `The API would not claim ${ctx.deviceId}. Open this link, enter the claim code ${code} and the name ${CLAIM_NAME}, and click Claim device:`
  );
  ctx.out(`  ${ctx.webUrl}/devices/claim?deviceId=${encodeURIComponent(ctx.deviceId)}`);
  await ctx.ask('Press Enter once Devices lists it. ', { signal: ctx.signal });
  if ((await api.getDevice(ctx.deviceId)).status !== 200) {
    throw new SetupError(
      `${ctx.deviceId} is still not yours.`,
      `claim it at ${ctx.webUrl}/devices/claim?deviceId=${ctx.deviceId}`
    );
  }
  return true;
}

/** Stops every Cook running on the Device. */
export async function stopCooks(ctx, api, also = []) {
  const ids = new Set([...also, ...(await api.activeCookIds(ctx.deviceId))]);
  for (const id of ids) {
    await api.stopCook(id);
    ctx.out(`Stopped cook ${id}.`);
  }
  return [...ids];
}

/**
 * The setup of a check on the owner's real Device (`device: 'pi'`): only the
 * API token (az), recording (gh, python3). It needs no simdevice and no Go.
 */
export async function setUpForPi(ctx) {
  ctx.out('Setting up…');
  await checkSignIns(ctx, ['go']);
  ctx.out('Set up.');
}

/**
 * The owner's real Device: every Device of theirs but the simulated one. With
 * one, it is that one; with several, the owner picks it by number.
 */
export async function pickDevice(ctx, api) {
  const devices = (await api.listDevices()).filter(d => d.id !== ctx.deviceId);
  if (!devices.length) {
    throw new SetupError(
      `GET /devices lists no Device of yours besides the simulated ${ctx.deviceId}.`,
      'onboard the Pi (apps/data-pusher/deploy/onboard-pi.sh pi@<its LAN IP>) and claim it with the code it prints'
    );
  }
  if (devices.length === 1) return devices[0].id;
  ctx.out('Your Devices:');
  devices.forEach((d, i) => ctx.out(`  ${i + 1}) ${d.name} (${d.id})`));
  for (;;) {
    const a = await ctx.ask('Which one is the Pi in front of you? ', { signal: ctx.signal });
    const n = Number(a?.trim());
    if (Number.isInteger(n) && n >= 1 && n <= devices.length) return devices[n - 1].id;
  }
}

/** All of the setup, in order. */
export async function setUp(ctx, api) {
  ctx.out('Setting up…');
  const scope = await checkTools(ctx);
  ctx.simEnv = {
    MEATGEEK_DEVICE_ID: ctx.deviceId,
    MEATGEEK_STATE_DIR: ctx.stateDir,
    MEATGEEK_DPS_ID_SCOPE: scope,
  };
  await buildSimdevice(ctx);
  await ensureIdentity(ctx);
  await ensureClaimed(ctx, api);
  await stopCooks(ctx, api);
  ctx.out('Set up.');
}
