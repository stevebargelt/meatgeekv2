// Drives one scenario: starts its Cook through the API, runs its steps
// (simdevice runs, waits, pauses, a stop, questions), and always stops every Cook on
// the Device at the end, also when a step fails or the owner presses Ctrl-C.
// A scenario on the owner's real Device (`device: 'pi'`) starts no Cook and runs
// no simdevice: its `unit` step sets that Device's temperature unit, and the end
// always puts the unit it had back.
import { devicePaths, pickDevice, stopCooks } from './setup.mjs';

export class NoAnswer extends Error {}

/** simdevice's arguments for a `sim` step. */
export function simArgs(sim) {
  const args = ['--twin', '--count', String(sim.count), '--interval', sim.interval ?? '10s'];
  if (sim.smoker !== undefined) args.push('--smoker', String(sim.smoker));
  return args;
}

/** The question line, as the owner sees it. */
export function questionLine(step) {
  return `${step.ask} [y/n/?] `;
}

async function startCook(ctx, api, scenario) {
  const body = { id: ctx.uuid(), deviceId: ctx.deviceId, ...scenario.cook };
  let r = await api.startCook(body);
  if (r.status === 409 && r.body?.activeCookId) {
    await stopCooks(ctx, api, [r.body.activeCookId]);
    r = await api.startCook(body);
  }
  if (r.status !== 200 && r.status !== 201) {
    throw new Error(`POST /cooks: HTTP ${r.status} ${JSON.stringify(r.body ?? '')}`);
  }
  ctx.out(`Started cook "${scenario.cook.name}" (${r.body.id}) through the dev API.`);
  return r.body.id;
}

async function runSim(ctx, step, cookId) {
  const args = simArgs(step.sim);
  ctx.out(`simdevice ${args.join(' ')}${step.why ? `  (${step.why})` : ''}`);
  const r = await ctx.runSim(devicePaths(ctx).simdevice, args, {
    env: ctx.simEnv,
    signal: ctx.signal,
  });
  if (r.code !== 0) throw new Error(`simdevice exited with ${r.code}`);
  if (!r.stdout.includes(`"activeCookId":"${cookId}"`)) {
    throw new Error(
      `simdevice's twin does not carry the cook ${cookId}: the device does not know the Cook, so the check cannot run.`
    );
  }
}

async function askStep(ctx, step) {
  for (;;) {
    const a = await ctx.ask(questionLine(step), {
      signal: ctx.signal,
      timeoutMs: (step.timeoutMinutes ?? 10) * 60_000,
    });
    if (a === null)
      throw new NoAnswer(`No answer within ${step.timeoutMinutes ?? 10} minutes to: ${step.ask}`);
    const v = a.trim().toLowerCase();
    if (v === 'y' || v === 'yes' || v === 'n' || v === 'no') return v[0];
    ctx.out(step.look);
  }
}

/**
 * Runs one scenario. Returns { passed, answers, failed?, cleanedUp } where
 * failed is the question answered `n`, and cleanedUp is false when a Cook could
 * not be stopped (on the Pi: when the Device's unit could not be put back).
 * Throws on anything else that stops it (a failed command, Ctrl-C, no answer):
 * nothing is then recorded. Cooks are stopped, and a Pi's unit put back, in
 * every case.
 */
export async function runScenario(ctx, api, scenario) {
  ctx.out(`\n== ${scenario.id}: ${scenario.title}`);
  // Ctrl-C during setup: stop here, before a Cook exists.
  ctx.signal?.throwIfAborted();
  if (scenario.device === 'pi') return runOnPi(ctx, api, scenario);
  let cookId;
  let result;
  let cleanedUp;
  const answers = [];
  try {
    cookId = await startCook(ctx, api, scenario);
    result = await runSteps(ctx, api, scenario, cookId, answers);
  } finally {
    cleanedUp = await cleanUp(ctx, api, cookId);
  }
  return { ...result, cookId, cleanedUp };
}

/** A Device scenario: { passed, answers, failed?, deviceId, cleanedUp }. */
async function runOnPi(ctx, api, scenario) {
  const pi = { deviceId: await pickDevice(ctx, api) };
  let result;
  let cleanedUp;
  const answers = [];
  try {
    result = await runSteps(ctx, api, scenario, undefined, answers, pi);
  } finally {
    cleanedUp = await restoreUnit(ctx, api, pi);
  }
  return { ...result, deviceId: pi.deviceId, cleanedUp };
}

// A Device with no unit stored shows °F (the API's DEFAULT_DEVICE_CONFIGURATION).
// The API cannot unset a unit, so the restore stores this default explicitly.
const UNIT_DEFAULT = 'fahrenheit';

function patchUnit(api, deviceId, unit) {
  return api.updateDevice(deviceId, { configuration: { temperatureUnit: unit } });
}

/** PATCHes the Device's unit, first noting the unit it had, for the restore. */
async function setUnit(ctx, api, pi, step) {
  if (pi.original === undefined) {
    const got = await api.getDevice(pi.deviceId);
    if (got.status !== 200)
      throw new Error(
        `GET /devices/${pi.deviceId}: HTTP ${got.status} ${JSON.stringify(got.body ?? '')}`
      );
    pi.original = got.body.configuration?.temperatureUnit ?? UNIT_DEFAULT;
  }
  ctx.out(
    `Setting ${pi.deviceId}'s unit (now ${pi.original}) to ${step.unit} through the dev API${step.why ? ` (${step.why})` : ''}…`
  );
  pi.touched = true;
  pi.set = step.unit;
  const r = await patchUnit(api, pi.deviceId, step.unit);
  if (r.status !== 200)
    throw new Error(
      `PATCH /devices/${pi.deviceId}: HTTP ${r.status} ${JSON.stringify(r.body ?? '')}`
    );
  ctx.out(`Set ${pi.deviceId} to ${step.unit}.`);
}

/** Puts the unit back. Returns false when, after 3 tries, it is still not back. */
async function restoreUnit(ctx, api, pi) {
  if (!pi.touched) return true;
  ctx.out(`Cleaning up: setting ${pi.deviceId} back to ${pi.original}…`);
  for (let attempt = 1; ; attempt++) {
    const r = await patchUnit(api, pi.deviceId, pi.original).catch(e => ({ status: e.message }));
    if (r.status === 200) {
      ctx.out(`Set ${pi.deviceId} back to ${pi.original}.`);
      return true;
    }
    if (attempt === 3) {
      ctx.out(
        `Could not set the unit back (HTTP ${r.status}). Set it by hand, from the repository's root, before running this check again (a rerun would note ${pi.set} as the unit to put back):\n` +
          `  .claude/skills/verify-meatgeek/scripts/verify.sh api PATCH /devices/${pi.deviceId} '${JSON.stringify({ configuration: { temperatureUnit: pi.original } })}'`
      );
      return false;
    }
  }
}

async function runSteps(ctx, api, scenario, cookId, answers, pi) {
  for (const step of scenario.steps) {
    ctx.signal?.throwIfAborted();
    if (step.unit && pi) await setUnit(ctx, api, pi, step);
    else if (step.sim && !pi) await runSim(ctx, step, cookId);
    else if (step.say) {
      ctx.out(step.say);
      await ctx.ask('Press Enter when done. ', { signal: ctx.signal });
    } else if (step.waitSeconds) {
      ctx.out(`Waiting ${step.waitSeconds} s${step.why ? ` (${step.why})` : ''}…`);
      await ctx.sleep(step.waitSeconds * 1000, { signal: ctx.signal });
    } else if (step.stop && !pi) {
      // Stops the scenario's Cook where the check needs it, so a question can
      // follow (what the phone shows once it stopped). Cleanup stops it again,
      // which a stopped Cook answers 200.
      ctx.out(`Stopping cook ${cookId} through the dev API${step.why ? ` (${step.why})` : ''}…`);
      await api.stopCook(cookId);
      ctx.out(`Stopped cook ${cookId}.`);
    } else if (step.ask) {
      const answer = await askStep(ctx, step);
      answers.push({ ask: step.ask, look: step.look, answer, at: ctx.now().toISOString() });
      if (answer === 'n') return { passed: false, answers, failed: answers.at(-1) };
    } else throw new Error(`unknown step in ${scenario.id}: ${JSON.stringify(step)}`);
  }
  return { passed: true, answers };
}

/** Returns false when, after 3 tries, a Cook is still not stopped. */
async function cleanUp(ctx, api, cookId) {
  ctx.out('Cleaning up: stopping every Cook on the Device…');
  for (let attempt = 1; ; attempt++) {
    try {
      await stopCooks(ctx, api, cookId ? [cookId] : []);
      return true;
    } catch (e) {
      if (attempt === 3) {
        ctx.out(
          `Could not stop the Cook: ${e.message}\nStop it by hand: ${ctx.webUrl}/cooks → the cook → Stop cook.`
        );
        return false;
      }
    }
  }
}
