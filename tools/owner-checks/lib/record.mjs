// Reports a check's result, and files a bug for a failure. Owner checks are no
// longer items on an issue (the Kit made them the owner-check label on a pull
// request), so a pass is only printed.

function answersNote(result, ctx) {
  const at = ctx.now().toISOString().slice(0, 16).replace('T', ' ');
  return `owner-checks runner: ${result.answers.map(a => a.answer).join(',')} at ${at} UTC`;
}

export function bugBody(scenario, result) {
  const f = result.failed;
  return [
    `Owner check **${scenario.id}** (${scenario.title}) failed when run with \`tools/owner-checks/run ${scenario.id}\`.`,
    '',
    `**Step:** ${f.ask}`,
    '',
    `**Expected:** ${f.look}`,
    '',
    `**Owner's answer:** no (at ${f.at})`,
    '',
    `${result.cookId ? `Cook: \`${result.cookId}\` on the Device` : 'On the Device'} \`${result.deviceId ?? scenario.deviceId ?? 'owner-sim-1'}\` in dev. Its scenario: \`tools/owner-checks/scenarios/${scenario.id}.mjs\`.`,
  ].join('\n');
}

async function run(ctx, cmd, args) {
  const r = await ctx.exec(cmd, args, { cwd: ctx.root });
  if (r.code !== 0)
    throw new Error(`${cmd} ${args.slice(0, 3).join(' ')}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

/** Returns the result, for the summary. */
export async function record(ctx, scenario, result) {
  const id = scenario.id;
  let bug;
  if (!result.passed) {
    const url = (
      await run(ctx, 'gh', [
        'issue',
        'create',
        '--title',
        `Owner check ${id} failed: ${result.failed.ask.slice(0, 80)}`,
        '--label',
        'ready-for-agent',
        '--body',
        bugBody({ ...scenario, deviceId: ctx.deviceId }, result),
      ])
    ).trim();
    bug = `#${url.split('/').pop()}`;
    ctx.out(`Filed ${url}`);
  }
  const state = result.passed ? 'done' : 'failed';
  ctx.out(`${id} is ${state}: ${result.passed ? answersNote(result, ctx) : `bug ${bug}`}`);
  return { state, bug };
}
