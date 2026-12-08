// Drives one scenario: starts its Cook through the API, runs its steps
// (simdevice runs, waits, pauses, a stop, questions), and always stops every Cook on
// the Device at the end, also when a step fails or the owner presses Ctrl-C.
import { devicePaths, stopCooks } from './setup.mjs';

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
 * not be stopped. Throws on anything else that stops it (a failed command,
 * Ctrl-C, no answer): nothing is then recorded. Cooks are stopped in every case.
 */
export async function runScenario(ctx, api, scenario) {
  ctx.out(`\n== ${scenario.id}: ${scenario.title}`);
  // Ctrl-C during setup: stop here, before a Cook exists.
  ctx.signal?.throwIfAborted();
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

async function runSteps(ctx, api, scenario, cookId, answers) {
  for (const step of scenario.steps) {
    ctx.signal?.throwIfAborted();
    if (step.sim) await runSim(ctx, step, cookId);
    else if (step.say) {
      ctx.out(step.say);
      await ctx.ask('Press Enter when done. ', { signal: ctx.signal });
    } else if (step.waitSeconds) {
      ctx.out(`Waiting ${step.waitSeconds} s${step.why ? ` (${step.why})` : ''}…`);
      await ctx.sleep(step.waitSeconds * 1000, { signal: ctx.signal });
    } else if (step.stop) {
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
