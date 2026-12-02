#!/usr/bin/env node
// #405 — runs a CI step's command with a time limit; see README.md.
//
//   node tools/bounded-run/bounded-run.mjs --limit-seconds 180 --attempts 2 -- npx nx lint api-specs
import { boundedRun, parseArgs } from './lib.mjs';

let opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (e) {
  console.error(e.message);
  process.exit(2);
}
process.exitCode = await boundedRun(opts);
