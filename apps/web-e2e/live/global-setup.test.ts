// #932: the live browser proof warms the API before a browser starts, with the
// iOS proof's script (api-warm.mjs, whose waits and give-up message its own
// test covers). No live API and no script run: `run` stands for the script.
import { existsSync } from 'node:fs';
import { API_WARM_SCRIPT, ApiColdError, warmApi } from './global-setup';

const BASE = 'https://api.example.test/api';

function setup(status: number | null) {
  const calls: (readonly string[])[] = [];
  const lines: string[] = [];
  const run = (args: readonly string[]) => {
    calls.push(args);
    return status;
  };
  return { calls, lines, run, log: (line: string) => lines.push(line) };
}

describe('warmApi (#932)', () => {
  it('runs the shared api-warm.mjs, which exists', () => {
    expect(API_WARM_SCRIPT).toMatch(/apps\/ios\/scripts\/api-warm\.mjs$/);
    expect(existsSync(API_WARM_SCRIPT)).toBe(true);
  });

  it('waits for ACCEPTANCE_API_BASE_URL and goes on when it answered', () => {
    const s = setup(0);
    warmApi({ ACCEPTANCE_API_BASE_URL: ` ${BASE} ` }, s.run, s.log);
    expect(s.calls).toEqual([[API_WARM_SCRIPT, BASE]]);
    expect(s.lines).toEqual([]);
  });

  it('the API never answered: throws, so no browser starts', () => {
    const s = setup(1);
    expect(() => warmApi({ ACCEPTANCE_API_BASE_URL: BASE }, s.run, s.log)).toThrow(
      new ApiColdError(
        `The API at ${BASE} did not answer within 3 min (api-warm exited 1); its FAIL 0 line is above. No browser was started.`
      )
    );
  });

  it.each([
    [2, 'exited 2'],
    [null, 'exited by a signal'],
  ])('api-warm exited %p without a FAIL 0 line: throws, not as "did not answer"', (status, why) => {
    const s = setup(status);
    expect(() => warmApi({ ACCEPTANCE_API_BASE_URL: BASE }, s.run, s.log)).toThrow(
      new Error(`api-warm could not check the API at ${BASE} (${why}). No browser was started.`)
    );
  });

  it('no ACCEPTANCE_API_BASE_URL (a local run): says it skipped, runs nothing', () => {
    const s = setup(0);
    warmApi({}, s.run, s.log);
    expect(s.calls).toEqual([]);
    expect(s.lines).toEqual(['api warm-up: skipped (ACCEPTANCE_API_BASE_URL is not set)']);
  });
});
