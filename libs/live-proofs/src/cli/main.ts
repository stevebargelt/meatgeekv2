import { realDriverClock } from '../lib/device/clock';
import { runCli } from './commands';

/**
 * #966: the Device driver's command-line entry point
 * (`libs/live-proofs/bin/device-driver.cjs`). The one module of the adapter
 * that touches process globals: argv, the environment, stdio, signals and
 * the real clock.
 */
void runCli(process.argv.slice(2), {
  env: process.env,
  clock: realDriverClock,
  out: line => process.stdout.write(`${line}\n`),
  err: line => process.stderr.write(`${line}\n`),
  readStdin: async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString('utf8');
  },
  // `on`, not `once`: a second SIGTERM (a trap and a cancel both signalling)
  // must not get Node's default handling and kill the adapter while it waits
  // for simdevice to exit. `stop` is idempotent.
  onStopSignal: stop => {
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    // A reader that closed its end of stdout (EPIPE) would otherwise crash
    // the adapter with simdevice still sending (#935): stop it instead.
    process.stdout.on('error', stop);
  },
}).then(code => {
  process.exitCode = code;
});
