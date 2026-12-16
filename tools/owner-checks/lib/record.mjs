// Records a check's result on the Owner checks issue through
// .github/agent-runner/owner-checks.py, and files a bug for a failure.
import path from 'node:path';

export const SCRIPT = '.github/agent-runner/owner-checks.py';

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

/** Returns what it recorded, for the summary. */
export async function record(ctx, scenario, result) {
  const script = path.join(ctx.root, SCRIPT);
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
  await run(ctx, 'python3', [
    script,
    'set',
    id,
    state,
    '--note',
    result.passed ? answersNote(result, ctx) : bug,
  ]);
  ctx.out(`${id} is ${state} on the Owner checks issue.`);
  return { state, bug };
}

/** The open checks of a sitting, from the Owner checks issue: [{ id, text }]. */
export async function openChecks(ctx, kind) {
  const script = path.join(ctx.root, SCRIPT);
  const out = await run(ctx, 'python3', [script, 'list', '--kind', kind, '--state', 'open']);
  return out
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l));
}
