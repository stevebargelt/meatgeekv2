/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { once } from 'events';
import { chmodSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { ProofGroup } from '../lib/proof';
import { within } from '../lib/signalr';
import chartGroup, { CHART, CHART_RU_BUDGET, chartCoverage } from './volume-cook-chart.proof';
import {
  CHART_DEVICE,
  PEER_TOKEN,
  RU,
  Run,
  SIM_DEVICE,
  STANDING_CHART_COOK_ID,
  STANDING_CHART_END,
  STANDING_CHART_START,
  StubOptions,
  TOKEN,
  chartEnv,
  fakeClock,
  fakeDir,
  currentStub,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  run,
  runAgainstStub,
  setStub,
  simEnv,
  startStub,
  stub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('chart device (HAR-84)', () => {
  const baseEnv = () => ({
    ACCEPTANCE_BASE_URL: currentStub().baseUrl,
    ACCEPTANCE_BEARER_TOKEN: TOKEN,
    ACCEPTANCE_PEER_BEARER_TOKEN: PEER_TOKEN,
  });

  /** A one-proof group: send as `device`, then fail with whatever simdevice
   *  printed, so it reaches the failure line and the output. */
  const echoing = (device: 'simulated' | 'chart'): ProofGroup => ({
    name: 'chart device',
    create: () => [
      {
        name: `simdevice as the ${device} device`,
        run: async api => {
          const sent = await api.runSimDevice(['--count', '1'], { device });
          throw new Error(
            `simdevice said ${sent.stderrFirstLine} and ${JSON.stringify(sent.messages)}`
          );
        },
      },
    ],
  });

  it('(a) hands each simdevice run only the DPS inputs of the device it sends as', async () => {
    setStub(await startStub());
    const bin = join(fakeDir, 'simdevice-env-report');
    writeFileSync(
      bin,
      `#!${process.execPath}
process.stdout.write(JSON.stringify({
  device: process.env.MEATGEEK_DEVICE_ID,
  stateDir: JSON.parse(require('fs').readFileSync(require('path').join(process.env.MEATGEEK_STATE_DIR, 'identity.json'), 'utf8')).deviceId,
  simdeviceVariables: Object.keys(process.env).filter(k => k.startsWith('SIMDEVICE_')),
  token: process.env.ACCEPTANCE_BEARER_TOKEN !== undefined,
}) + '\\n');
`
    );
    chmodSync(bin, 0o755);
    const seen: Record<string, unknown> = {};
    let chartDeviceId: string | undefined;
    // A stray SIMDEVICE_* variable in the runner's own environment is not handed on.
    process.env['SIMDEVICE_STRAY'] = 'stray';
    try {
      const result = await run(
        { ...baseEnv(), ...simEnv(), ACCEPTANCE_SIMDEVICE_BIN: bin, ...chartEnv() },
        [
          {
            name: 'chart device',
            create: () => [
              {
                name: 'each device gets its own inputs',
                run: async api => {
                  chartDeviceId = api.chartDeviceId;
                  seen['simulated'] = (await api.runSimDevice(['--count', '1'])).messages[0];
                  seen['chart'] = (
                    await api.runSimDevice(['--count', '1'], { device: 'chart' })
                  ).messages[0];
                },
              },
            ],
          },
        ]
      );
      expect(result.failures).toEqual([]);
    } finally {
      delete process.env['SIMDEVICE_STRAY'];
    }

    expect(chartDeviceId).toBe(CHART_DEVICE);
    expect(seen['simulated']).toEqual({
      device: SIM_DEVICE,
      stateDir: SIM_DEVICE,
      simdeviceVariables: [],
      token: false,
    });
    expect(seen['chart']).toEqual({
      device: CHART_DEVICE,
      stateDir: CHART_DEVICE,
      simdeviceVariables: [],
      token: false,
    });
  });

  it('(b) is optional: without it chartDeviceId is undefined and a chart run fails, unstarted', async () => {
    setStub(await startStub());
    let chartDeviceId: string | undefined = 'unset';
    const result = await run({ ...baseEnv(), ...simEnv() }, [
      {
        name: 'chart device',
        create: () => [
          {
            name: 'reads the chart device id',
            run: async api => {
              chartDeviceId = api.chartDeviceId;
            },
          },
          {
            name: 'cannot send as an unconfigured chart device',
            run: async api => {
              await api.runSimDevice(['--count', '1'], { device: 'chart' });
            },
          },
        ],
      },
    ]);

    expect(chartDeviceId).toBeUndefined();
    expect(result.failures).toEqual([
      'FAIL chart device › cannot send as an unconfigured chart device — simdevice (chart) → ' +
        'not started: the chart device is not configured: ACCEPTANCE_CHART_DEVICE_ID and ' +
        'ACCEPTANCE_CHART_STATE_DIR are not set',
    ]);
  });

  it.each([
    ['ACCEPTANCE_CHART_DEVICE_ID', 'ACCEPTANCE_CHART_STATE_DIR'],
    ['ACCEPTANCE_CHART_STATE_DIR', 'ACCEPTANCE_CHART_DEVICE_ID'],
  ])('(c) stops at once when %s is set without %s', async (given, absent) => {
    setStub(await startStub());
    for (const value of [undefined, '  ']) {
      const result = await run({
        ...baseEnv(),
        ...simEnv(),
        ...chartEnv(),
        [absent]: value,
      });

      expect(result.exitCode).toBe(2);
      expect(result.failures).toEqual([
        `acceptance: ${given} is set but ${absent} is not; the chart device needs both or neither`,
      ]);
    }
    expect(currentStub().requests).toHaveLength(0);
  });
});

describe('cook chart (HAR-87, against the stub and a fake simdevice)', () => {
  const GROUP = 'cook chart ›';
  const STEPS = [
    'the chart device is configured (ACCEPTANCE_CHART_DEVICE_ID, ACCEPTANCE_CHART_STATE_DIR)',
    'POST /devices/claim claims the chart device for the caller with its own claim code',
    'GET /cooks?deviceId=<chart> finds the chart cook: the active one, else the newest completed one that ran 12 h (POST /cooks starts one when there is neither)',
    "GET /cooks/{cookId}/chart: is the chart cook's 12 h covered",
    'simdevice tops the chart device up to 12 h of readings from the cook start when it is not',
    'GET /cooks/{cookId}/chart covers 12 h once the top-up is rolled up',
    `GET /cooks/{cookId}/chart of a 12 h cook costs at most ${CHART_RU_BUDGET} RU`,
    'POST /cooks/{cookId}/stop stops the chart cook once its 12 h have passed',
  ];
  const metric = (result: Run, name: string) =>
    result.lines.filter(line => line.startsWith(`METRIC ${name} `));
  const chartRequests = (method: string, path: RegExp) =>
    currentStub().requests.filter(r => r.method === method && path.test(r.path));
  /** One run of the cook-chart group alone. */
  const runChart = (options: StubOptions = {}) => runAgainstStub(options, 'ok', [chartGroup]);
  /** The stub's chart in 60 s buckets: start minute to last reading's minute. */
  const pointsFor = (startTime: string) => {
    const start = Date.parse(startTime);
    const last = start + (CHART.readings - 1) * CHART.stepSeconds * 1000;
    return Math.floor((last - Math.floor(start / 60_000) * 60_000) / 60_000) + 1;
  };

  it('(a) with no standing cook: claims the device, starts a cook, tops it up once and measures', async () => {
    // HAR-140: in DPS mode, as in CI, so the device shows a claim code.
    const result = await runChart({ chartCook: 'none' });

    expect(result.failures).toEqual([]);
    STEPS.forEach(step => expect(result.lines).toContain(`PASS ${GROUP} ${step}`));
    // Claimed with its own code (201: nobody held it), and the cook started
    // with the standing name. Nothing is registered with POST /devices.
    expect(chartRequests('POST', /^\/api\/devices\/claim$/)).toHaveLength(1);
    expect(result.lines.some(line => /^\s+POST\s+\/devices\/claim\s+201\s/.test(line))).toBe(true);
    expect(chartRequests('POST', /^\/api\/devices$/)).toHaveLength(0);
    expect(currentStub().chartRegistered()).toBe(true);
    expect(chartRequests('POST', /^\/api\/cooks$/)).toHaveLength(1);
    const cooks = currentStub().chartCooks();
    expect(cooks).toHaveLength(1);
    // #348: it is not stopped before its 12 h have passed.
    expect(cooks[0].status).toBe('active');
    expect(chartRequests('POST', /\/stop$/)).toHaveLength(0);
    expect(metric(result, 'chart-cook-stopped')).toEqual(['METRIC chart-cook-stopped 0']);
    // One top-up, as the chart device, stamped from the cook's start.
    expect(currentStub().chartTopups).toEqual([
      [
        '--count',
        String(CHART.readings),
        '--start',
        new Date(Date.parse(cooks[0].startTime)).toISOString(),
        '--step',
        '5s',
        '--inflight',
        '32',
        '--interval',
        '50ms',
      ],
    ]);
    expect(
      result.lines.some(line =>
        new RegExp(`^\\s+EXEC\\s+simdevice \\(chart\\) --count ${CHART.readings} --start `).test(
          line
        )
      )
    ).toBe(true);
    expect(metric(result, 'chart-topup-sent')).toEqual([
      `METRIC chart-topup-sent ${CHART.readings}`,
    ]);
    expect(metric(result, 'chart-ru-12h')).toEqual(['METRIC chart-ru-12h 3.94']);
    expect(metric(result, 'chart-points')).toEqual([
      `METRIC chart-points ${pointsFor(cooks[0].startTime)}`,
    ]);
    expect(metric(result, 'chart-bucket-seconds')).toEqual(['METRIC chart-bucket-seconds 60']);
    // Loaded; polled until covered (on the second read after the top-up); measured.
    expect(chartRequests('GET', /\/chart$/)).toHaveLength(1 + 2 + 1);
  });

  it('(a) with an uncovered active cook past its 12 h: tops that cook up, starting nothing, then stops it', async () => {
    const result = await runChart({ chartCook: 'uncovered', chartCoveredFromRead: 3 });

    expect(result.failures).toEqual([]);
    expect(chartRequests('POST', /^\/api\/devices$/)).toHaveLength(0);
    expect(chartRequests('POST', /^\/api\/cooks$/)).toHaveLength(0);
    expect(currentStub().chartTopups).toHaveLength(1);
    expect(currentStub().chartTopups[0].slice(2, 4)).toEqual(['--start', STANDING_CHART_START]);
    expect(currentStub().chartCooks()).toEqual([
      {
        id: STANDING_CHART_COOK_ID,
        status: 'completed',
        startTime: STANDING_CHART_START,
        // Stopped at the fake clock's time after the top-up's polls.
        endTime: new Date(fakeClock.now()).toISOString(),
      },
    ]);
    expect(metric(result, 'chart-cook-stopped')).toEqual(['METRIC chart-cook-stopped 1']);
    expect(metric(result, 'chart-topup-sent')).toEqual([
      `METRIC chart-topup-sent ${CHART.readings}`,
    ]);
    expect(chartRequests('GET', /\/chart$/)).toHaveLength(1 + 3 + 1);
  });

  it('(b) a completed 12 h cook, covered: sends nothing, measures one more load and stops nothing', async () => {
    const result = await runChart();

    expect(result.failures).toEqual([]);
    STEPS.forEach(step => expect(result.lines).toContain(`PASS ${GROUP} ${step}`));
    expect(currentStub().chartTopups).toEqual([]);
    expect(chartRequests('GET', /^\/api\/cooks\?/).map(r => r.path)).toEqual([
      `/api/cooks?deviceId=${CHART_DEVICE}`,
    ]);
    expect(chartRequests('POST', /\/stop$/)).toHaveLength(0);
    expect(metric(result, 'chart-cook-stopped')).toEqual(['METRIC chart-cook-stopped 0']);
    expect(currentStub().chartCooks()).toEqual([
      {
        id: STANDING_CHART_COOK_ID,
        status: 'completed',
        startTime: STANDING_CHART_START,
        endTime: STANDING_CHART_END,
      },
    ]);
    // No send: the chart device only synced its twin and showed its claim code
    // for the claim (HAR-140).
    expect(result.lines.filter(line => /EXEC\s+simdevice/.test(line))).toEqual([
      expect.stringMatching(/^\s+EXEC\s+simdevice \(chart\) --twin --count 0 --timeout 6m\s/),
      expect.stringMatching(/^\s+EXEC\s+simdevice \(chart\) claim-code\s/),
    ]);
    expect(chartRequests('POST', /^\/api\/devices$/)).toHaveLength(0);
    expect(chartRequests('POST', /^\/api\/cooks$/)).toHaveLength(0);
    expect(metric(result, 'chart-topup-sent')).toEqual(['METRIC chart-topup-sent 0']);
    expect(metric(result, 'chart-ru-12h')).toEqual(['METRIC chart-ru-12h 3.94']);
    expect(metric(result, 'chart-points')).toEqual([
      `METRIC chart-points ${pointsFor(STANDING_CHART_START)}`,
    ]);
    // The coverage load, then the measurement.
    expect(
      chartRequests('GET', new RegExp(`/cooks/${STANDING_CHART_COOK_ID}/chart$`))
    ).toHaveLength(2);
  });

  it('(b) #348: an active, covered cook past its 12 h is measured, then stopped', async () => {
    const result = await runChart({ chartCook: 'covered' });

    expect(result.failures).toEqual([]);
    STEPS.forEach(step => expect(result.lines).toContain(`PASS ${GROUP} ${step}`));
    expect(currentStub().chartTopups).toEqual([]);
    expect(chartRequests('POST', /^\/api\/cooks$/)).toHaveLength(0);
    expect(chartRequests('POST', /\/stop$/).map(r => r.path)).toEqual([
      `/api/cooks/${STANDING_CHART_COOK_ID}/stop`,
    ]);
    // Stopped after the measurement: the last chart read comes before the stop.
    const chartIndex = currentStub()
      .requests.map(r => r.path)
      .lastIndexOf(`/api/cooks/${STANDING_CHART_COOK_ID}/chart`);
    const stopIndex = currentStub()
      .requests.map(r => r.path)
      .indexOf(`/api/cooks/${STANDING_CHART_COOK_ID}/stop`);
    expect(stopIndex).toBeGreaterThan(chartIndex);
    expect(metric(result, 'chart-cook-stopped')).toEqual(['METRIC chart-cook-stopped 1']);
    const [stopped] = currentStub().chartCooks();
    expect(stopped.status).toBe('completed');
    expect(
      Date.parse(stopped.endTime as string) - Date.parse(stopped.startTime)
    ).toBeGreaterThanOrEqual(CHART.readings * CHART.stepSeconds * 1000);
  });

  it('(b) #348: an active cook still inside its 12 h is measured and left active', async () => {
    const result = await runChart({ chartCook: 'fresh' });

    expect(result.failures).toEqual([]);
    expect(chartRequests('POST', /^\/api\/cooks$/)).toHaveLength(0);
    expect(chartRequests('POST', /\/stop$/)).toHaveLength(0);
    expect(metric(result, 'chart-cook-stopped')).toEqual(['METRIC chart-cook-stopped 0']);
    expect(
      currentStub()
        .chartCooks()
        .map(c => c.status)
    ).toEqual(['active']);
  });

  it('(b) #348: a completed cook that ran less than 12 h is not measured: a new cook is started and topped up', async () => {
    const result = await runChart({ chartCook: 'short' });

    expect(result.failures).toEqual([]);
    expect(chartRequests('POST', /^\/api\/cooks$/)).toHaveLength(1);
    const cooks = currentStub().chartCooks();
    expect(cooks).toHaveLength(2);
    const started = cooks.find(c => c.id !== STANDING_CHART_COOK_ID)!;
    expect(started.status).toBe('active');
    expect(currentStub().chartTopups).toHaveLength(1);
    expect(currentStub().chartTopups[0].slice(2, 4)).toEqual([
      '--start',
      new Date(Date.parse(started.startTime)).toISOString(),
    ]);
    expect(chartRequests('POST', /\/stop$/)).toHaveLength(0);
  });

  it('(c) #348: the cook past its 12 h is stopped even when the measurement fails', async () => {
    const result = await runChart({ chartCook: 'covered', chartCharge: '41' });

    expect(result.exitCode).toBe(1);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${GROUP} ${STEPS[6]}`);
    expect(result.lines).toContain(`PASS ${GROUP} ${STEPS[7]}`);
    expect(
      currentStub()
        .chartCooks()
        .map(c => c.status)
    ).toEqual(['completed']);
  });

  it('(c) #348: fails naming the stop when it is refused', async () => {
    const result = await runChart({
      chartCook: 'covered',
      failRoute: { route: 'POST /cooks/{cookId}/stop', status: 503 },
    });

    expect(result.exitCode).toBe(1);
    expect(result.failures).toEqual([
      expect.stringContaining(`FAIL ${GROUP} ${STEPS[7]} — POST /cooks/{cookId}/stop → 503`),
    ]);
    expect(
      currentStub()
        .chartCooks()
        .map(c => c.status)
    ).toEqual(['active']);
  });

  it('(b) the whole suite passes on a first run (no standing cook yet)', async () => {
    const result = await runAgainstStub({ chartCook: 'none' }, 'ok', undefined);

    expect(result.failures).toEqual([]);
    expect(currentStub().chartTopups).toHaveLength(1);
    expect(
      currentStub()
        .chartCooks()
        .map(c => c.status)
    ).toEqual(['active']);
  });

  it.each([
    ['40', true],
    ['41', false],
  ] as const)('(c) a chart costing %s RU is within the budget: %s', async (charge, passes) => {
    const result = await runChart({ chartCharge: charge });

    expect(metric(result, 'chart-ru-12h')).toEqual([`METRIC chart-ru-12h ${charge}`]);
    if (passes) {
      expect(result.failures).toEqual([]);
      return;
    }
    expect(result.exitCode).toBe(1);
    expect(result.failures).toEqual([
      `FAIL ${GROUP} ${STEPS[6]} — GET /cooks/{cookId}/chart → 200: the chart of a 12 h cook ` +
        `cost 41 RU, over the ${CHART_RU_BUDGET} RU budget (CHART_RU_BUDGET)`,
    ]);
  });

  it('(c) fails naming the cap when the top-up is never rolled up', async () => {
    const result = await runChart({ chartCook: 'uncovered', chartTopupNeverRolledUp: true });

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(
      `FAIL ${GROUP} ${STEPS[5]} — GET /cooks/{cookId}/chart → 200`
    );
    expect(result.failures[0]).toContain(
      'the chart is not covered: not done within the 900 s cap; last saw the chart has no points'
    );
    // HAR-120: the coverage load, then the live pacing on the fake clock: a
    // load at 0 s and one every 10 s before the 15 min cap; #949: none starts
    // at the cap itself, the last sleep ends there.
    expect(chartRequests('GET', /\/chart$/)).toHaveLength(1 + 900 / 10);
    expect(fakeClock.slept).toEqual(Array.from({ length: 900 / 10 }, () => CHART.pollIntervalMs));
    expect(result.lines).toContain(
      `SKIP ${GROUP} ${STEPS[6]} (an earlier proof in this group failed)`
    );
    expect(metric(result, 'chart-ru-12h')).toEqual([]);
    // #348: the last step runs anyway, and stops the cook past its 12 h.
    expect(result.lines).toContain(`PASS ${GROUP} ${STEPS[7]}`);
    expect(
      currentStub()
        .chartCooks()
        .map(c => c.status)
    ).toEqual(['completed']);
  });

  it('(d) fails clearly when neither chart variable is set, sending nothing', async () => {
    setStub(await startStub({ chartCook: 'none' }));
    const result = await run(
      {
        ACCEPTANCE_BASE_URL: currentStub().baseUrl,
        ACCEPTANCE_BEARER_TOKEN: TOKEN,
        ACCEPTANCE_PEER_BEARER_TOKEN: PEER_TOKEN,
        ...simEnv(),
      },
      [chartGroup]
    );

    expect(result.exitCode).toBe(1);
    expect(result.failures).toEqual([
      `FAIL ${GROUP} ${STEPS[0]} — before any request: ACCEPTANCE_CHART_DEVICE_ID and ` +
        'ACCEPTANCE_CHART_STATE_DIR are not set; the cook-chart proof needs the chart device',
    ]);
    STEPS.slice(1, 7).forEach(step =>
      expect(result.lines).toContain(
        `SKIP ${GROUP} ${step} (an earlier proof in this group failed)`
      )
    );
    // #348: the always-run stop finds no cook and sends nothing.
    expect(result.lines).toContain(`PASS ${GROUP} ${STEPS[7]}`);
    expect(currentStub().requests).toHaveLength(0);
  });

  it.each(['ACCEPTANCE_CHART_DEVICE_ID', 'ACCEPTANCE_CHART_STATE_DIR'])(
    '(d) fails at once naming the other variable when only %s is set',
    async given => {
      setStub(await startStub());
      const absent =
        given === 'ACCEPTANCE_CHART_DEVICE_ID'
          ? 'ACCEPTANCE_CHART_STATE_DIR'
          : 'ACCEPTANCE_CHART_DEVICE_ID';
      const result = await run(
        {
          ACCEPTANCE_BASE_URL: currentStub().baseUrl,
          ACCEPTANCE_BEARER_TOKEN: TOKEN,
          ACCEPTANCE_PEER_BEARER_TOKEN: PEER_TOKEN,
          ...simEnv(),
          [given]: chartEnv()[given],
        },
        [chartGroup]
      );

      expect(result.exitCode).toBe(2);
      expect(result.failures).toEqual([
        `acceptance: ${given} is set but ${absent} is not; the chart device needs both or neither`,
      ]);
      expect(currentStub().requests).toHaveLength(0);
    }
  );

  describe('chartCoverage', () => {
    const lastReadingOffsetMs = () => (CHART.readings - 1) * CHART.stepSeconds * 1000;
    const chartOf = (startTime: string, bucketSeconds: number, ts: number[]) => ({
      cookId: STANDING_CHART_COOK_ID,
      deviceId: CHART_DEVICE,
      startTime,
      bucketSeconds,
      points: ts.map(t => ({ t: new Date(t).toISOString() })),
    });

    it('is covered when the last bucket holds the last reading, even if it starts before startTime + span − bucket', () => {
      // startTime 2 s into its minute: buckets start on the minute, so the
      // bucket holding the last reading starts 2 s + step before
      // startTime + span − bucket.
      const start = Date.parse('2026-11-01T06:00:02.000Z');
      const minute = Date.parse('2026-11-01T06:00:00.000Z');
      const bucket = 60;
      const lastReading = start + lastReadingOffsetMs();
      const lastBucket = minute + Math.floor((lastReading - minute) / 60_000) * 60_000;
      expect(lastBucket).toBeLessThan(
        start + CHART.readings * CHART.stepSeconds * 1000 - bucket * 1000
      );
      expect(
        chartCoverage(chartOf(new Date(start).toISOString(), bucket, [minute, lastBucket])).covered
      ).toBe(true);
    });

    it.each([
      ['no points', [], 'the chart has no points'],
      [
        'a first point a bucket late',
        [60_000, 'last'],
        'more than one 60 s bucket after startTime',
      ],
      ['a last point a bucket short', [0, 'short'], 'ends before the last reading'],
    ] as const)('is not covered with %s', (_, offsets, reason) => {
      const start = Date.parse('2026-11-01T06:00:00.000Z');
      const lastBucket = start + Math.floor(lastReadingOffsetMs() / 60_000) * 60_000;
      const ts = offsets.map(o =>
        o === 'last' ? lastBucket : o === 'short' ? lastBucket - 60_000 : start + o
      );
      const coverage = chartCoverage(chartOf(new Date(start).toISOString(), 60, ts));
      expect(coverage.covered).toBe(false);
      expect(coverage.reason).toContain(reason);
    });
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('cook chart: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(chartGroup, 'cook chart', [
    ['POST /cooks', 0, 0],
    ['GET /cooks', 1, 1],
    ['POST /cooks/{cookId}/stop', 0, 0],
    ['POST /devices/claim', 1, 1],
  ]);
});
