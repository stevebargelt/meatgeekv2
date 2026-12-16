import { ChildProcessByStdio, spawn as nodeSpawn } from 'child_process';
import type { Readable } from 'stream';

/**
 * HAR-140, moved here by #952: the one way a live proof's Device driver starts
 * a child process: simdevice, its `claim-code` read, and the device scripts.
 *
 * Live, it is `child_process.spawn`. A test installs its own with
 * {@link setSpawn}: starting simdevice is the only place a test substitutes
 * behaviour (#948). The API acceptance suite's self-test answers in-process
 * (it checks the same arguments and environment); the driver's own tests use a
 * fake simdevice the same way.
 */
export type ChildProcess = ChildProcessByStdio<null, Readable, Readable>;

export type Spawn = (bin: string, args: readonly string[], env: NodeJS.ProcessEnv) => ChildProcess;

/** stdio is piped, never inherited: nothing the child prints reaches the log raw. */
export const realSpawn: Spawn = (bin, args, env) =>
  nodeSpawn(bin, [...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });

let current: Spawn = realSpawn;

/** Start `bin` with `args` and exactly `env`, stdout and stderr piped. */
export function spawnProcess(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv
): ChildProcess {
  return current(bin, args, env);
}

/** Install `next`; returns a function restoring the previous one. */
export function setSpawn(next: Spawn): () => void {
  const previous = current;
  current = next;
  return () => {
    current = previous;
  };
}
