/**
 * #1036: the live iOS proof's step 5.3c failed (run 50658371711) with the
 * open cook screen's `GET /cooks/{cookId}` "sent 30.3 s ago, no answer". The
 * screen re-reads the cook one read at a time (`reReadAfterPush` in
 * MeatGeekKit's CookModels.swift): a Reading pushed just before the proof's
 * call started a read that got no answer, and the read after the call's
 * `cook_changed` push waited behind it. One read is at worst RequestPolicy's
 * time limit times its attempts (15 s × 2), so the first wait after a call
 * through the API has to cover two of them, not the 30 s of `LiveBound.app`.
 *
 * Lives here for the same reason as ios-type-text.spec.ts: api-interfaces
 * runs in CI's lint-and-test matrix, and the iOS targets run only on a Mac.
 * It reads the Swift sources.
 */
import * as fs from 'fs';
import * as path from 'path';

const IOS = path.resolve(__dirname, '../../../../apps/ios');

function source(file: string): string {
  return fs.readFileSync(path.join(IOS, file), 'utf8');
}

/** The number a `static let <name>` is set to in `text`. */
function staticNumber(text: string, name: string, pattern = String.raw`([0-9.]+)`): number {
  const match = new RegExp(String.raw`static let ${name}\b[^=]*=\s*` + pattern).exec(text);
  if (!match) throw new Error(`no static let ${name} in the source`);
  return Number(match[1]);
}

/**
 * One `try sub("<name>…") { … }` block of ElsewhereSteps: its name and its
 * text up to the next. The last one ends at `// MARK: Helpers`, so the
 * helpers' own calls and waits (`addMilestone`, `waitLabel`) never count as
 * the last sub-step's.
 */
function subSteps(text: string): { name: string; text: string }[] {
  const helpers = text.indexOf('// MARK: Helpers');
  if (helpers < 0) throw new Error('no // MARK: Helpers in ElsewhereSteps.swift');
  const steps = text.slice(0, helpers);
  const starts = [...steps.matchAll(/try sub\("([0-9.a-z]+)\./g)];
  return starts.map((start, i) => ({
    name: start[1],
    text: steps.slice(start.index, i + 1 < starts.length ? starts[i + 1].index : undefined),
  }));
}

/** The first screen wait (`waitLabel(`, `waitShown(`, `waitSmokerTarget(`) in `text`, with its arguments. */
function firstWait(text: string): string | undefined {
  const match = /\b(waitLabel|waitShown|waitSmokerTarget)\(/.exec(text);
  if (!match) return undefined;
  let depth = 0;
  for (let i = match.index + match[1].length; i < text.length; i++) {
    if (text[i] === '(') depth++;
    if (text[i] === ')' && --depth === 0) return text.slice(match.index, i + 1);
  }
  return undefined;
}

const policy = source('MeatGeekKit/Sources/MeatGeekKit/RequestPolicy.swift');
const driver = source('MeatGeekLiveUITests/LiveDriver.swift');
const elsewhere = source('MeatGeekLiveUITests/ElsewhereSteps.swift');

/** The app's longest wait for one answer: each attempt's time limit, times its attempts. */
const oneRead =
  staticNumber(policy, 'timeLimit', String.raw`\.seconds\(([0-9]+)\)`) *
  (1 + staticNumber(policy, 'retriesWhenSafe'));

describe('the live iOS proof waits out two of the screen’s reads after a call through the API (#1036)', () => {
  it('reads one read as 30 s from RequestPolicy', () => {
    expect(oneRead).toBe(30);
  });

  it('LiveBound.pushedRead covers a read in flight and the read after the push', () => {
    expect(staticNumber(driver, 'pushedRead')).toBeGreaterThanOrEqual(2 * oneRead);
  });

  it('LiveBound.reachedElsewhere covers the same two reads and the Readings that reach the Milestone', () => {
    /** The steady sender's next two Readings, 2 s apart, reach the Milestone. */
    const twoReadings = 2 * 2;
    expect(staticNumber(driver, 'reachedElsewhere')).toBeGreaterThanOrEqual(
      staticNumber(driver, 'pushedRead') + twoReadings
    );
  });

  const calls = /\bapi\.(putTargets|acknowledge)\(|\baddMilestone\(/;
  const afterCall = subSteps(elsewhere).filter(step => calls.test(step.text));

  it('finds the sub-steps that call the API', () => {
    expect(afterCall.map(step => step.name)).toEqual([
      '5.1b',
      '5.1c',
      '5.2a',
      '5.2b',
      '5.3a',
      '5.3c',
    ]);
  });

  it.each(afterCall.map(step => [step.name, step.text]))(
    '%s: its first screen wait after the call is bounded by pushedRead or reachedElsewhere',
    (_name, text) => {
      const call = calls.exec(text);
      const wait = firstWait(text.slice(call?.index ?? 0));
      expect(wait).toMatch(/bound: LiveBound\.(pushedRead|reachedElsewhere)\b/);
    }
  );
});
