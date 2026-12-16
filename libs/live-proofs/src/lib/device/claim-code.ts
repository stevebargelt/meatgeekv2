import { type DriverClock, realDriverClock } from './clock';
import { errnoCode } from './run';
import { claimCodeEnv } from './env';
import { maskClaimCodes } from './redact';
import { spawnProcess } from './spawn';

/**
 * HAR-138, moved here by #952: reading a DPS-mode Device's Claim Code with
 * `simdevice claim-code --state-dir <dir>`. The answer is a Claim Code line,
 * "not yet" ({@link NoClaimYet}), or a failure ({@link ClaimCodeError})
 * carrying simdevice's message.
 *
 * The Claim Code is a secret until it is used: whoever holds it can claim the
 * Device. Nothing here puts it, or anything simdevice printed on stdout, in an
 * error message; stderr is redacted ({@link maskClaimCodes}).
 */

/** simdevice's exit code when the Device has not minted a Claim Code yet
 *  (dpsmode.ExitNoClaim). */
const EXIT_NO_CLAIM = 3;

/** A `claim-code` run longer than this is killed. It only reads a file. */
const CLAIM_CODE_TIMEOUT_MS = 30_000;

/** How much of stderr an error carries. */
const STDERR_LIMIT = 500;

type ClaimState = 'unclaimed' | 'claimed' | 'expired';

/** The line `simdevice claim-code` prints. `claimCode` and `expiresAt` only
 *  while the code is `unclaimed`. */
export interface ClaimCodeLine {
  readonly deviceId: string;
  readonly state: ClaimState;
  readonly claimCode?: string;
  readonly expiresAt?: string;
}

/** Exit {@link EXIT_NO_CLAIM}: no claim file in the state dir yet. */
export interface NoClaimYet {
  readonly state: 'no-claim-yet';
}

/** A claim-code run that failed. Carries the exit code and stderr (with any
 *  Claim Code masked); never stdout. */
export class ClaimCodeError extends Error {
  override name = 'ClaimCodeError';
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly stderr: string
  ) {
    super(message);
  }
}

const STATES: readonly ClaimState[] = ['unclaimed', 'claimed', 'expired'];

function isClaimState(value: unknown): value is ClaimState {
  return STATES.some(state => state === value);
}

/** The claim-code line in `stdout`, or undefined when it is not one. */
function parseLine(stdout: string): ClaimCodeLine | undefined {
  const lines = stdout.split('\n').filter(line => line.trim() !== '');
  if (lines.length !== 1) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(lines[0]);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const line: Record<string, unknown> = Object.fromEntries(Object.entries(parsed));
  const { deviceId, state, claimCode, expiresAt } = line;
  if (
    typeof deviceId !== 'string' ||
    !isClaimState(state) ||
    (claimCode !== undefined && typeof claimCode !== 'string') ||
    (expiresAt !== undefined && typeof expiresAt !== 'string')
  ) {
    return undefined;
  }
  return {
    deviceId,
    state,
    ...(claimCode !== undefined ? { claimCode } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

/**
 * Run `<bin> claim-code --state-dir <stateDir>` and return what it printed.
 * Exit 3 is {@link NoClaimYet}. Any other failure (another exit code, a line
 * that is not a claim-code line, the binary not starting, a run killed after
 * 30 s on the clock) throws a {@link ClaimCodeError}.
 *
 * The child gets only PATH and HOME ({@link claimCodeEnv}).
 */
export function readClaimCode(
  bin: string,
  stateDir: string,
  clock: DriverClock = realDriverClock
): Promise<ClaimCodeLine | NoClaimYet> {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(
      bin,
      ['claim-code', '--state-dir', stateDir],
      claimCodeEnv(process.env)
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    let killed = false;
    const cancelKill = clock.after(CLAIM_CODE_TIMEOUT_MS, () => {
      killed = true;
      child.kill('SIGKILL');
    });
    const errorText = () =>
      maskClaimCodes(Buffer.concat(stderr).toString('utf8').trim()).slice(0, STDERR_LIMIT);
    child.on('error', error => {
      cancelKill();
      const code = errnoCode(error);
      reject(
        new ClaimCodeError(
          `simdevice claim-code could not be started${code ? ` (${code})` : ''}`,
          null,
          ''
        )
      );
    });
    child.on('close', exitCode => {
      cancelKill();
      const err = errorText();
      const said = err === '' ? '' : `: ${err}`;
      if (killed && exitCode === null) {
        reject(
          new ClaimCodeError(
            `simdevice claim-code did not finish in ${CLAIM_CODE_TIMEOUT_MS} ms${said}`,
            null,
            err
          )
        );
        return;
      }
      if (exitCode === EXIT_NO_CLAIM) {
        resolve({ state: 'no-claim-yet' });
        return;
      }
      if (exitCode !== 0) {
        reject(
          new ClaimCodeError(
            `simdevice claim-code exited ${exitCode ?? '(killed)'}${said}`,
            exitCode,
            err
          )
        );
        return;
      }
      const line = parseLine(Buffer.concat(stdout).toString('utf8'));
      if (line === undefined) {
        reject(
          new ClaimCodeError(
            'simdevice claim-code exited 0 but did not print one claim-code JSON line ' +
              '(stdout not shown: it can hold the claim code)',
            exitCode,
            err
          )
        );
        return;
      }
      resolve(line);
    });
  });
}
