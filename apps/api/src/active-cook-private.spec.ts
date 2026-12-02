/**
 * #669 — the Active Cook module's internals are private: apps/api/.eslintrc.json's
 * `no-restricted-imports` rule fails an import of any file in
 * functions/cooks/active-cook/ other than its public entry, active-cook.ts,
 * from outside the folder. Inside the folder the module imports its own files.
 */
import * as path from 'path';

/** The part of ESLint 8's Node API this spec uses (the package ships no types). */
interface LintMessage {
  readonly ruleId: string | null;
  readonly message: string;
  readonly fatal?: boolean;
}
interface ESLintApi {
  lintText(
    code: string,
    options: { filePath: string }
  ): Promise<Array<{ messages: LintMessage[] }>>;
}
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ESLint } = require('eslint') as { ESLint: new (options: { cwd: string }) => ESLintApi };

const API_ROOT = path.resolve(__dirname, '..');

const eslint = new ESLint({ cwd: API_ROOT });

// The api's lint is type-aware (#674): its parser only accepts a file its tsconfig
// holds, so each lint stands in the text for a real file at the place the case needs.
const OUTSIDE = 'src/functions/cooks/stop-cook.ts';
const ELSEWHERE = 'src/shared/cosmos/cooks-repository.ts';
const INSIDE = 'src/functions/cooks/active-cook/alerts-due.ts';

async function restrictedImports(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: path.join(API_ROOT, filePath) });
  // A parse error reports no rule at all, so it would pass the "allows" case.
  expect(result.messages.filter(m => m.fatal)).toEqual([]);
  return result.messages.filter(m => m.ruleId === 'no-restricted-imports').map(m => m.message);
}

describe('the Active Cook module is private (#669)', () => {
  // The first lint loads the parser and plugins, so it runs once here.
  beforeAll(() => restrictedImports(OUTSIDE, '\n'));

  it.each([
    ['a pure rule', "import { editCuts } from './active-cook/milestone-rule';"],
    ['a stored adapter', "import { smokerStateOf } from './active-cook/cook-smoker';"],
    ['the stored-only types', "import type { AlarmRuleStored } from './active-cook/stored-types';"],
  ])('fails an import of %s from outside the folder', async (_what, code) => {
    const messages = await restrictedImports(OUTSIDE, `${code}\n`);
    expect(messages).toEqual([expect.stringContaining('private (#669)')]);
  });

  it('fails one from elsewhere in the api too', async () => {
    const messages = await restrictedImports(
      ELSEWHERE,
      "import { alarmStateOf } from '../../functions/cooks/active-cook/cook-alarms';\n"
    );
    expect(messages).toHaveLength(1);
  });

  it('allows the public entry from outside, and its own files inside', async () => {
    expect(
      await restrictedImports(OUTSIDE, "import { changeOn } from './active-cook/active-cook';\n")
    ).toEqual([]);
    expect(await restrictedImports(INSIDE, "import { editCuts } from './milestone-rule';\n")).toEqual(
      []
    );
  });
});
