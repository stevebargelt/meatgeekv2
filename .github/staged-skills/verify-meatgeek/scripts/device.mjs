// The Verification Device for a journey, from scripts/device.sh (the one place that decides
// it: the agent run's kit, or meatgeek-dev-verify on the owner's machine). Sets the MEATGEEK_*
// env simdevice reads on process.env and returns { id, stateDir }. Throws "precondition unmet"
// when there is none, and never names any other Device.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

export function verificationDevice() {
  let out;
  try {
    out = execFileSync(resolve(here, 'device.sh'), {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw new Error(
      String(error.stderr || error.message)
        .trim()
        .split('\n')[0]
    );
  }
  // One line: export MEATGEEK_DEVICE_ID=... MEATGEEK_STATE_DIR=... MEATGEEK_DPS_ID_SCOPE=...
  // (printf %q; none of the values hold spaces or quotes).
  for (const [, key, value] of out.matchAll(/(MEATGEEK_[A-Z_]+)=(\S+)/g)) {
    process.env[key] = value.replace(/\\(.)/g, '$1');
  }
  // Every journey with a Verification Device runs simdevice. Check before it changes anything:
  // rename-release once released the Device and then could not claim it back.
  const simdevice = resolve(here, '../../../../apps/data-pusher/dist/simdevice');
  if (!existsSync(simdevice))
    throw new Error(
      `precondition unmet: ${simdevice} is not built (make -C apps/data-pusher build)`
    );
  return { id: process.env.MEATGEEK_DEVICE_ID, stateDir: process.env.MEATGEEK_STATE_DIR };
}
