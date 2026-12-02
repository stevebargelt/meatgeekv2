// `run <id>` and `run --sitting <kind>`: one setup, then each scenario and its record.
import { openChecks, record } from './record.mjs';
import { runScenario } from './runner.mjs';
import { setUp } from './setup.mjs';

export const USAGE = `usage: tools/owner-checks/run <check id>          e.g. tools/owner-checks/run 293.7
       tools/owner-checks/run --sitting phone     every open phone check with a scenario, in a row`;

/** Returns the exit code. */
export async function main(argv, ctx, api, scenarios) {
  let ids;
  if (argv[0] === '--sitting' && argv[1]) {
    const open = await openChecks(ctx, argv[1]);
    ids = open.map(c => c.id).filter(id => scenarios[id]);
    for (const c of open.filter(c => !scenarios[c.id])) ctx.out(`No scenario yet for ${c.id}; do it by hand from the Owner checks issue.`);
    if (!ids.length) {
      ctx.out(`No open ${argv[1]} check has a scenario.`);
      return 0;
    }
  } else if (argv.length === 1 && scenarios[argv[0]]) {
    ids = [argv[0]];
  } else {
    ctx.out(argv.length === 1 && !argv[0].startsWith('-') ? `No scenario for ${argv[0]}. Scenarios: ${Object.keys(scenarios).join(', ')}` : USAGE);
    return 2;
  }
  await setUp(ctx, api);
  const summary = [];
  for (const id of ids) {
    const result = await runScenario(ctx, api, scenarios[id]);
    const rec = await record(ctx, scenarios[id], result);
    summary.push(`${id}: ${rec.state}${rec.bug ? ` (bug ${rec.bug})` : ''}`);
  }
  ctx.out(`\nDone. ${summary.join('; ')}`);
  return 0;
}
