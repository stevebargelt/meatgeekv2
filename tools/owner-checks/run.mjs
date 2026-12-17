#!/usr/bin/env node
// The owner-check runner's real wiring: processes, the terminal, the dev API,
// the file system and Ctrl-C. The logic is in lib/; docs/development/owner-checks.md.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createApi } from './lib/api.mjs';
import { main } from './lib/main.mjs';
import { NoAnswer } from './lib/runner.mjs';
import { SetupError } from './lib/setup.mjs';
import { SCENARIOS } from './scenarios/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEVICE_ID = 'owner-sim-1';
const webConfig = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'apps/web/public/config.json'), 'utf8')
);

/** Runs a command; with `tee`, its output also goes to the terminal as it comes. */
function exec(cmd, args, { cwd, env, signal, tee = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      signal,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => {
      stdout += d;
      if (tee) process.stdout.write(d);
    });
    child.stderr.on('data', d => {
      stderr += d;
      if (tee) process.stderr.write(d);
    });
    child.on('error', e => {
      // Ctrl-C killed it through `signal`: the step was aborted, it did not fail.
      if (e.name === 'AbortError') reject(e);
      else resolve({ code: e.code === 'ENOENT' ? 127 : 1, stdout, stderr: stderr || e.message });
    });
    child.on('close', code => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function newestSourceMtimeMs(dir) {
  let newest = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile() || !/(\.go|go\.mod|go\.sum)$/.test(e.name)) continue;
    const full = path.join(e.parentPath, e.name);
    if (full.includes(`${path.sep}dist${path.sep}`)) continue;
    newest = Math.max(newest, fs.statSync(full).mtimeMs);
  }
  return newest;
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const aborter = new AbortController();
let interrupted = false;
// On a terminal, readline puts stdin in raw mode, so Ctrl-C reaches only this
// process, as rl's 'SIGINT' (process 'SIGINT' covers a stdin that is not a
// terminal). It aborts the step: the abort signal kills a running simdevice,
// and runScenario's finally stops the Cook before the process exits.
const onInterrupt = () => {
  if (interrupted)
    return console.log(
      "\nStill cleaning up: the Cook is being stopped, or the Device's unit put back…"
    );
  interrupted = true;
  console.log('\nInterrupted: cleaning up…');
  aborter.abort();
};
process.on('SIGINT', onInterrupt);
rl.on('SIGINT', onInterrupt);

const ctx = {
  root: ROOT,
  deviceId: DEVICE_ID,
  stateDir: path.join(os.homedir(), '.meatgeek', DEVICE_ID),
  resourceGroup: 'meatgeek-v2-dev-rg',
  webUrl: 'https://meatgeekv2-web.vercel.app',
  signal: aborter.signal,
  out: line => console.log(line),
  exec: (cmd, args, opts) => exec(cmd, args, opts),
  runSim: (cmd, args, opts) => exec(cmd, args, { ...opts, tee: true }),
  sleep: (ms, { signal } = {}) => sleep(ms, undefined, { signal }),
  async ask(prompt, { signal, timeoutMs } = {}) {
    const signals = [signal, timeoutMs && AbortSignal.timeout(timeoutMs)].filter(Boolean);
    try {
      return await rl.question(prompt, { signal: AbortSignal.any(signals) });
    } catch (e) {
      if (signal?.aborted) throw e;
      if (e.name === 'AbortError') return null;
      throw e;
    }
  },
  now: () => new Date(),
  uuid: randomUUID,
  fs: {
    exists: p => fs.existsSync(p),
    mtimeMs: p => fs.statSync(p).mtimeMs,
    newestSourceMtimeMs,
    mkdir: p => fs.mkdirSync(p, { recursive: true }),
    writeFile: (p, s) => fs.writeFileSync(p, s),
  },
};

async function getToken() {
  const r = await exec('az', [
    'account',
    'get-access-token',
    '--scope',
    webConfig.apiScope,
    '--query',
    'accessToken',
    '-o',
    'tsv',
  ]);
  if (r.code !== 0 || !r.stdout.trim()) {
    throw new SetupError(
      `az could not get a token for the dev API:\n${r.stderr.trim()}`,
      `az login --scope ${webConfig.apiScope}`
    );
  }
  return r.stdout.trim();
}

const api = createApi({
  baseUrl: process.env.MEATGEEK_API_BASE_URL || webConfig.apiBaseUrl,
  getToken,
  fetch,
});

let code;
try {
  code = await main(process.argv.slice(2), ctx, api, SCENARIOS);
} catch (e) {
  if (interrupted) console.log('Stopped. Nothing was recorded.');
  else if (e instanceof SetupError) console.error(`\nSetup stopped: ${e.message}`);
  else if (e instanceof NoAnswer)
    console.error(
      `\n${e.message}\nNothing was recorded; run it again when you can watch the phone.`
    );
  else console.error(`\nThe check stopped: ${e.message}`);
  code = interrupted ? 130 : 1;
} finally {
  rl.close();
}
process.exit(code);
