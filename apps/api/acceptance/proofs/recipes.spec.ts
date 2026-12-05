/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import recipesGroup from './recipes.proof';

import {
  RU,
  currentStub,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  runAgainstStub,
  stub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('live acceptance runner (against an in-process stub)', () => {
  it('(a) runs the recipes proof in order and deletes the recipe it created', async () => {
    const result = await runAgainstStub({}, 'ok', [recipesGroup]);

    expect(result.exitCode).toBe(0);
    const recipeCalls = currentStub()
      .requests.filter(r => r.path.startsWith('/api/recipes'))
      .map(r => `${r.method} ${r.path.replace(/\/api\/recipes\/[^/?]+/, '/api/recipes/{id}')}`);
    expect(recipeCalls).toEqual([
      'POST /api/recipes',
      'GET /api/recipes/{id}',
      'GET /api/recipes',
      'PATCH /api/recipes/{id}',
      'GET /api/recipes/{id}',
      'DELETE /api/recipes/{id}',
      'GET /api/recipes/{id}',
    ]);
    // The 204 and the 404 after it both carried their RU.
    expect(
      result.lines.some(line => /^\s+DELETE\s+\/recipes\/\{id\}\s+204\s.*RU 10\.29$/.test(line))
    ).toBe(true);
    expect(
      result.lines.some(line => /^\s+GET\s+\/recipes\/\{id\}\s+404\s.*RU 1\.02$/.test(line))
    ).toBe(true);
  });

  it('(b) exits non-zero when DELETE /recipes/{id} reports no RU', async () => {
    const result = await runAgainstStub({ omitChargeOn: 'DELETE /recipes/{id}' });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain('recipes ›');
    expect(result.failures[0]).toContain('missing x-meatgeek-request-charge header');
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('recipes: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(recipesGroup, 'recipes', [
    ['POST /recipes', 1, 1],
    ['GET /recipes/{id}', 1, 1],
    ['GET /recipes', 1, 1],
    ['PATCH /recipes/{id}', 1, 1],
    ['DELETE /recipes/{id}', 1, 1],
  ]);
});
