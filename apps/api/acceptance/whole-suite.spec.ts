/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { once } from 'events';
import { REQUEST_CHARGE_HEADER } from '../src/shared/cosmos/request-charge';
import {
  COOK_CHART_ROUTE,
  COOK_ITEM_ROUTE,
  CookRoute,
  DEVICE_ROUTES,
  DeviceRoute,
  PEER_TOKEN,
  RECIPE_ROUTES,
  ROUTES,
  RU,
  TEMPERATURE_ROUTES,
  TOKEN,
  USER_ROUTES,
  escape,
  currentStub,
  installStubHarness,
  run,
  runAgainstStub,
  stub,
  summaryRow,
} from './lib/stub-harness.testing';

installStubHarness();

describe('live acceptance runner (against an in-process stub)', () => {
  it('(a) exits 0 against a passing stub and reports RU for every cooks, devices, recipes, temperatures and users route', async () => {
    const result = await runAgainstStub();

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/\d+ passed, 0 failed, 0 skipped/);

    // Every authenticated request line carries the RU the stub reported.
    const requestLines = result.lines.filter(line =>
      /^\s+(GET|POST|PATCH|PUT|DELETE)\s+\//.test(line)
    );
    expect(requestLines.length).toBeGreaterThanOrEqual(5);
    for (const route of [
      ...ROUTES,
      COOK_ITEM_ROUTE,
      COOK_CHART_ROUTE,
      ...DEVICE_ROUTES,
      ...TEMPERATURE_ROUTES,
      ...USER_ROUTES,
      ...RECIPE_ROUTES,
    ]) {
      const [method, path] = route.split(' ');
      const lines = requestLines.filter(line =>
        new RegExp(`^\\s+${method}\\s+${escape(path)}\\s`).test(line)
      );
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.some(line => line.endsWith(`RU ${RU[route]}`))).toBe(true);
      // ...and the summary has an RU line for it.
      expect(summaryRow(result.output, route)).toMatch(new RegExp(`${escape(RU[route])}\\s*$`));
    }
    // The unauthenticated call is its own row, with no RU.
    expect(summaryRow(result.output, 'GET /cooks (no auth)')).toMatch(/-\s*$/);
    // HAR-81: negotiate reads no devices, so every negotiate line has no RU.
    const negotiateLines = requestLines.filter(line => /^\s+POST\s+\/negotiate\s/.test(line));
    expect(negotiateLines.length).toBeGreaterThan(0);
    // Request lines end `RU -`; the summary rows show `-` for both RU columns.
    expect(negotiateLines.every(line => /(RU -|\s-\s+-)$/.test(line))).toBe(true);
    // #749: how many requests each group sends, and how many of its steps a
    // broken route fails, are in that group's own spec (itFailsOnItsOwnRoutes).
  });

  // #749: the whole suite against each broken route. Every failure names the
  // route; which groups fail, and how often, is each group's own spec's to say.
  it.each([...ROUTES, ...DEVICE_ROUTES, ...USER_ROUTES, ...RECIPE_ROUTES])(
    '(b) exits non-zero and names %s in every failure when it returns a wrong status',
    async route => {
      const result = await runAgainstStub({ failRoute: { route, status: 503 } });

      expect(result.exitCode).not.toBe(0);
      expect(result.failures.length).toBeGreaterThan(0);
      for (const failure of result.failures) {
        expect(failure).toMatch(new RegExp(`${escape(route)}( \\(peer\\))? → 503`));
      }
    }
  );

  it.each([...ROUTES, ...DEVICE_ROUTES])(
    '(c) exits non-zero when %s omits the RU header, naming it in every failure',
    async route => {
      const result = await runAgainstStub({ omitChargeOn: route });

      expect(result.exitCode).not.toBe(0);
      expect(result.failures.length).toBeGreaterThan(0);
      for (const failure of result.failures) {
        expect(failure).toContain(route);
        expect(failure).toContain(`missing ${REQUEST_CHARGE_HEADER} header`);
      }
    }
  );
});
