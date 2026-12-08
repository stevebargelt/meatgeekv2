import type { LockScreenActivity } from './lock-screen/lock-screen-activity';

/**
 * #830 — a fake Lock-screen Activity port for a handler's spec: the calls the
 * test gives, and every other call rejects, naming itself, so a handler that
 * reaches a call its spec did not expect fails loudly.
 */
export function lockScreenPort(calls: Partial<LockScreenActivity>): LockScreenActivity {
  const unused = (name: keyof LockScreenActivity) => async (): Promise<never> => {
    throw new Error(`lockScreen.${name} is not used here`);
  };
  return {
    prepare: unused('prepare'),
    settleStart: unused('settleStart'),
    update: unused('update'),
    restart: unused('restart'),
    end: unused('end'),
    ...calls,
  };
}
