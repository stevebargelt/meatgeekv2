import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { resolve } from 'node:path';
import { LiveEnvError, readLiveEnv } from './helpers';

/**
 * #932: the live iOS proof's warm-up, shared: waits up to 3 min for the API
 * to answer and prints `PASS 0. api warm after <s> s` or `FAIL 0. the API did
 * not answer within 3 min`. One script for both proofs.
 */
export const API_WARM_SCRIPT = resolve(__dirname, '../../ios/scripts/api-warm.mjs');

/** Runs the warm-up script with these arguments; its exit status (null if it did not exit). */
export type RunWarm = (args: readonly string[]) => number | null;

const runNode: RunWarm = args =>
  spawnSync(process.execPath, [...args], { stdio: 'inherit' }).status;

/** The API never answered: the proof never opens a browser. */
export class ApiColdError extends Error {
  override name = 'ApiColdError';
}

/**
 * #932: before a browser starts, the dev API answers, so a cold start after a
 * dev redeploy (Deploy Dev App publishes, then starts this proof) is spent
 * here and not inside the web app's first request. Waits for the API at
 * ACCEPTANCE_API_BASE_URL (Deploy Dev App sets it); unset, it says so and
 * goes on, as a local run does.
 */
export function warmApi(
  env: Readonly<Record<string, string | undefined>>,
  run: RunWarm = runNode,
  log: (line: string) => void = line => console.log(line)
): void {
  const base = env['ACCEPTANCE_API_BASE_URL']?.trim() ?? '';
  if (base === '') {
    log('api warm-up: skipped (ACCEPTANCE_API_BASE_URL is not set)');
    return;
  }
  const status = run([API_WARM_SCRIPT, base]);
  if (status === 1) {
    throw new ApiColdError(
      `The API at ${base} did not answer within 3 min (api-warm exited 1); ` +
        'its FAIL 0 line is above. No browser was started.'
    );
  }
  if (status !== 0) {
    // 2: api-warm refused the URL; 3: it failed itself; null: it was killed.
    // None of them printed FAIL 0.
    throw new Error(
      `api-warm could not check the API at ${base} (exited ${status ?? 'by a signal'}). No browser was started.`
    );
  }
}

/**
 * Runs before any browser starts: a missing or bad input fails the run at
 * once, naming the variable (never its value); then the API is warmed.
 */
export default function globalSetup(): void {
  const env = readLiveEnv(process.env);
  try {
    accessSync(env.simdeviceBin, constants.X_OK);
  } catch {
    throw new LiveEnvError(
      `ACCEPTANCE_SIMDEVICE_BIN (${env.simdeviceBin}) is not an executable file; ` +
        'build it with: make -C apps/data-pusher build'
    );
  }
  warmApi(process.env);
}
