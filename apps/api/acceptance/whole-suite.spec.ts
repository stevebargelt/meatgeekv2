/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { REQUEST_CHARGE_HEADER } from '../src/shared/cosmos/request-charge';
import {
  CHART_DEVICE,
  COOK_CHART_ROUTE,
  COOK_ITEM_ROUTE,
  DEVICE_ROUTES,
  PEER_TOKEN,
  RECIPE_ROUTES,
  ROUTES,
  RU,
  SIM_DEVICE,
  TEMPERATURE_ROUTES,
  USER_ROUTES,
  escape,
  currentStub,
  installStubHarness,
  runAgainstStub,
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

  // #749: what every group that registers a device must do, with no count of
  // groups or devices, so a new group's device is checked without an edit here.
  // Each group's own sequence (peer refusals, re-claims, revokes) is in its spec.
  it('(a) HAR-85, HAR-140: every fresh device is enrolled, claimed, released by its owner and deleted; nothing is left and no secret is printed', async () => {
    const result = await runAgainstStub();

    expect(result.failures).toEqual([]);
    const idOf = (args: string[]) => args[args.indexOf('--device-id') + 1];
    const fresh = [
      ...new Set(
        currentStub()
          .scriptRuns.filter(r => r.script === 'enrol-device.sh')
          .map(r => idOf(r.args))
      ),
    ];
    expect(fresh.length).toBeGreaterThan(0);
    const ownerDeletes = currentStub()
      .requests.filter(
        r =>
          r.method === 'DELETE' &&
          r.path.startsWith('/api/devices/') &&
          r.authorization !== `Bearer ${PEER_TOKEN}`
      )
      .map(r => decodeURIComponent(r.path.slice('/api/devices/'.length)));
    for (const id of fresh) {
      expect(id).toMatch(/^acceptance-[a-z]+-\d/);
      const runs = currentStub().scriptRuns.filter(r => idOf(r.args) === id);
      expect(runs[0].script).toBe('enrol-device.sh');
      expect(runs[runs.length - 1].script).toBe('delete-device.sh');
      expect(runs[runs.length - 1].args).toEqual(
        expect.arrayContaining(['--only-prefix', 'acceptance-'])
      );
      expect(ownerDeletes).toContain(id);
    }
    // Only the standing simulated and chart devices are left.
    expect(currentStub().deviceIds()).toEqual([SIM_DEVICE, CHART_DEVICE].sort());
    expect(currentStub().enrolledIds()).toEqual([]);
    expect(currentStub().revokedIds()).toEqual([]);
    // One fresh claim by the owner, and one delete-device.sh, per fresh device.
    expect(
      result.lines.filter(line => /^\s+POST\s+\/devices\/claim\s+201\s/.test(line))
    ).toHaveLength(fresh.length);
    expect(
      result.lines.filter(line => /delete-device\.sh .* exit 0 .*  deleted acceptance-/.test(line))
    ).toHaveLength(fresh.length);
    // Every device DELETE line carries its RU.
    const deleteLines = result.lines.filter(line =>
      /^\s+DELETE\s+\/devices\/\{id\}(\s+\(peer\))?\s+\d{3}\s/.test(line)
    );
    expect(deleteLines.length).toBeGreaterThan(0);
    expect(deleteLines.filter(line => !line.endsWith(`RU ${RU['DELETE /devices/{id}']}`))).toEqual(
      []
    );
    expect(currentStub().mintedCodes.length).toBeGreaterThan(0);
    for (const code of currentStub().mintedCodes) expect(result.output).not.toContain(code);
    expect(result.output).not.toContain('BEGIN CERTIFICATE');
    expect(result.output).not.toContain('PRIVATE KEY');
    expect(result.output).not.toContain('"claimCode"');
    // The standing simulated and chart devices are there from the start, and
    // are not swept.
    expect(result.output).toMatch(/^METRIC acceptance-devices-before 2$/m);
    expect(result.output).toMatch(/^METRIC acceptance-devices-swept 0$/m);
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
