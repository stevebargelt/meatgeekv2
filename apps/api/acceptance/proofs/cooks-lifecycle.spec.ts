/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import cooksLifecycleGroup from './cooks-lifecycle.proof';
import { REQUEST_CHARGE_HEADER } from '../../src/shared/cosmos/request-charge';
import {
  COOK_ITEM_ROUTE,
  PEER_TOKEN,
  RU,
  STANDING_CHART_COOK_ID,
  currentStub,
  TOKEN,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  runAgainstStub,
  stub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('live acceptance runner (against an in-process stub)', () => {
  it('(a) HAR-75: reads the cook by id as the owner (twice), the peer, an unknown id and the lock', async () => {
    const result = await runAgainstStub();

    expect(result.failures).toEqual([]);
    const reads = currentStub().requests
      .filter(r => r.method === 'GET' && /^\/api\/cooks\/[^/?]+$/.test(r.path))
      .map(r => ({
        id: decodeURIComponent(r.path.slice('/api/cooks/'.length)),
        as: r.authorization === `Bearer ${PEER_TOKEN}` ? 'peer' : 'owner',
      }));
    expect(reads).toHaveLength(11);
    const cookId = reads[0].id;
    expect(reads).toEqual([
      { id: cookId, as: 'owner' },
      { id: cookId, as: 'peer' },
      { id: expect.stringMatching(/^[0-9a-f-]{36}$/), as: 'owner' },
      { id: expect.stringMatching(/^active-device:acceptance-cook-/), as: 'owner' },
      { id: cookId, as: 'owner' },
      // The milestone-reached group reads its own cook until its Milestone is reached,
      // #298: then until its Food Probe Lost Alarm is raised, and until it clears.
      { id: expect.stringMatching(/^[0-9a-f-]{36}$/), as: 'owner' },
      { id: reads[5].id, as: 'owner' },
      { id: reads[5].id, as: 'owner' },
      // #370: the smoker-ready group reads its own cook until Smoker Ready fires,
      // #296: then until its Alarm is raised, and until it clears.
      { id: expect.stringMatching(/^[0-9a-f-]{36}$/), as: 'owner' },
      { id: reads[8].id, as: 'owner' },
      { id: reads[8].id, as: 'owner' },
    ]);
    expect(reads[2].id).not.toBe(cookId);
    expect(reads[5].id).not.toBe(cookId);
    expect(reads[8].id).not.toBe(cookId);
    expect(reads[8].id).not.toBe(reads[5].id);
    for (const step of [
      'GET /cooks/{cookId} as the owner returns the started cook',
      'GET /cooks/{cookId} as the peer is 404 NOT_FOUND',
      'GET /cooks/{cookId} for an unknown id is 404 NOT_FOUND',
      'GET /cooks/{cookId} for the device lock active-device:<deviceId> is 404 NOT_FOUND',
      'GET /cooks/{cookId} reads the cook back as completed with an endTime',
    ]) {
      expect(result.lines).toContain(`PASS cooks lifecycle › ${step}`);
    }
  });

  it('(a) HAR-86: reads the chart as the owner, for an unknown id, and as the peer', async () => {
    const result = await runAgainstStub();

    expect(result.failures).toEqual([]);
    const reads = currentStub().requests
      .filter(r => r.method === 'GET' && /^\/api\/cooks\/[^/?]+\/chart$/.test(r.path))
      .map(r => ({
        id: decodeURIComponent(r.path.slice('/api/cooks/'.length, -'/chart'.length)),
        as: r.authorization === `Bearer ${PEER_TOKEN}` ? 'peer' : 'owner',
      }))
      // HAR-87's standing cook is read by the cook-chart group.
      .filter(read => read.id !== STANDING_CHART_COOK_ID);
    expect(reads).toHaveLength(3);
    const cookId = reads[0].id;
    expect(reads).toEqual([
      { id: cookId, as: 'owner' },
      { id: expect.stringMatching(/^[0-9a-f-]{36}$/), as: 'owner' },
      { id: cookId, as: 'peer' },
    ]);
    expect(reads[1].id).not.toBe(cookId);
    for (const step of [
      'GET /cooks/{cookId}/chart as the owner is the chart of the started cook',
      'GET /cooks/{cookId}/chart for an unknown id is 404 NOT_FOUND',
      "GET /cooks/{cookId}/chart as the peer is 404 NOT_FOUND for the owner's cook",
    ]) {
      expect(result.lines).toContain(`PASS cooks lifecycle › ${step}`);
    }
  });

  it.each([
    [
      'peer-reads',
      "GET /cooks/{cookId}/chart as the peer is 404 NOT_FOUND for the owner's cook",
      'GET /cooks/{cookId}/chart (peer) → 200: expected 404',
    ],
    [
      'bad-body',
      'GET /cooks/{cookId}/chart as the owner is the chart of the started cook',
      'GET /cooks/{cookId}/chart → 200: contract: GET /cooks/{cookId}/chart (getCookChart) 200: the body does not match the schema',
    ],
  ] as const)('(b) HAR-86: exits non-zero when the chart %s', async (chartFault, step, shown) => {
    const result = await runAgainstStub({ chartFault });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL cooks lifecycle › ${step}`);
    expect(result.failures[0]).toContain(shown);
  });

  it.each([
    [
      'peer-reads',
      'GET /cooks/{cookId} as the peer is 404 NOT_FOUND',
      'GET /cooks/{cookId} (peer) → 200: expected 404',
    ],
    [
      'lock-reads',
      'GET /cooks/{cookId} for the device lock active-device:<deviceId> is 404 NOT_FOUND',
      // HAR-77: a lock is not a Cook, so the contract catches it first.
      "GET /cooks/{cookId} → 200: contract: GET /cooks/{cookId} (getCook) 200: the body does not match the schema: (root) must have required property 'name'",
    ],
  ] as const)(
    '(b) HAR-75: exits non-zero when GET /cooks/{cookId} %s',
    async (cookItemFault, step, shown) => {
      const result = await runAgainstStub({ cookItemFault });

      expect(result.exitCode).not.toBe(0);
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]).toContain(`FAIL cooks lifecycle › ${step}`);
      expect(result.failures[0]).toContain(shown);
    }
  );

  it('(b) HAR-75: exits non-zero and names GET /cooks/{cookId} when it returns a wrong status', async () => {
    const result = await runAgainstStub({ failRoute: { route: COOK_ITEM_ROUTE, status: 503 } });

    expect(result.exitCode).not.toBe(0);
    // The milestone-reached and smoker-ready groups read their cooks by id too.
    expect(result.failures).toHaveLength(3);
    expect(result.failures[0]).toContain(
      'FAIL cooks lifecycle › GET /cooks/{cookId} as the owner returns the started cook'
    );
    expect(result.failures[1]).toContain(
      "FAIL milestone reached › GET /cooks/{cookId} shows the Cut's Milestone reached"
    );
    expect(result.failures[2]).toContain(
      'FAIL smoker ready › GET /cooks/{cookId} shows Smoker Ready for 300 °F'
    );
    result.failures.forEach(failure => expect(failure).toContain('GET /cooks/{cookId} → 503'));
  });

  it('(c) HAR-75: exits non-zero when GET /cooks/{cookId} omits the RU header', async () => {
    const result = await runAgainstStub({ omitChargeOn: COOK_ITEM_ROUTE });

    expect(result.exitCode).not.toBe(0);
    // The cooks lifecycle, milestone-reached and smoker-ready groups.
    expect(result.failures).toHaveLength(3);
    for (const failure of result.failures) {
      expect(failure).toContain('GET /cooks/{cookId}');
      expect(failure).toContain(`missing ${REQUEST_CHARGE_HEADER} header`);
    }
  });


  it('(b) exits non-zero when POST /cooks on an unregistered device is not refused', async () => {
    // The pre-HAR-26 behaviour: a cook starts on any device.
    const result = await runAgainstStub({ allowAnyDevice: true });

    expect(result.exitCode).not.toBe(0);
    // HAR-67: the peer's start on the simulated device is not refused either.
    expect(result.failures).toHaveLength(2);
    expect(result.failures[0]).toContain('unregistered device is 403 DEVICE_NOT_OWNED');
    expect(result.failures[0]).toContain('POST /cooks → 201: expected 403');
    expect(result.failures[1]).toContain(
      'FAIL signalr isolation › the peer: POST /cooks on the simulated device is 403'
    );
    expect(result.failures[1]).toContain('POST /cooks (peer) → 201: expected 403');
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('cooks lifecycle: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(cooksLifecycleGroup, 'cooks lifecycle', [
  ['POST /cooks', 1, 1],
  ['GET /cooks', 2, 2],
  ['POST /cooks/{cookId}/stop', 2, 1],
  ['POST /devices/claim', 1, 1],
  ['DELETE /devices/{id}', 1, 1],
  ]);
});

describe('cooks lifecycle: the cooks requests it sends (#749)', () => {
  it('HAR-26, MG-87, HAR-136: starts one cook, is refused one on the unowned device, and lists the active cooks three times', async () => {
    const result = await runAgainstStub({}, 'ok', [cooksLifecycleGroup]);

    expect(result.failures).toEqual([]);
    const posts = currentStub().requests.filter(r => r.method === 'POST' && r.path === '/api/cooks');
    expect(posts.filter(r => r.authorization === `Bearer ${TOKEN}`)).toHaveLength(2);
    expect(posts.filter(r => r.authorization === `Bearer ${PEER_TOKEN}`)).toHaveLength(0);
    expect(
      currentStub().requests.filter(
        r => r.method === 'GET' && /^\/api\/cooks\?deviceId=acceptance-unowned-[^&]+$/.test(r.path)
      )
    ).toHaveLength(1);
    // MG-87: the reconcile query ran once while the cook was active, once after.
    // HAR-136: the cleanup lists the device's active cooks once more, to stop
    // any before it releases the device.
    const filtered = currentStub().requests.filter(
      r =>
        r.method === 'GET' && /^\/api\/cooks\?deviceId=acceptance-[^&]+&status=active$/.test(r.path)
    );
    expect(filtered).toHaveLength(3);
  });
});
