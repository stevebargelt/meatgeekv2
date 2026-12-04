/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import type { AcceptanceApi, SimDeviceOptions } from '../lib/proof';
import { runAcceptance } from '../lib/runner';
import roundtripGroup from './telemetry-roundtrip.proof';
import volumeGroup, { topupDrainedAt, VOLUME } from './telemetry-volume.proof';
import {
  PEER_TOKEN,
  RU,
  Run,
  SIM_DEVICE,
  SIM_TIMESTAMP,
  TOKEN,
  TOPUP_EPOCH,
  fakeClock,
  currentStub,
  installStubHarness,
  run,
  runAgainstStub,
  setStub,
  simEnv,
  startStub,
  stub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('telemetry volume (HAR-45, HAR-75, against the stub and a fake simdevice)', () => {
  const GROUP = 'telemetry volume ›';
  const STEPS = [
    'GET /temperatures/history walks the simulated device page by page',
    'simdevice tops the volume up to one long cook when it is short',
    'GET /temperatures/current/{deviceId} shows the end of the top-up',
    'GET /temperatures/history walked again: the last page costs at most 1.5 × the first',
  ];
  const volumeFailures = (result: Run) =>
    result.failures.filter(line => line.startsWith(`FAIL ${GROUP}`));
  const metric = (result: Run, name: string) =>
    result.lines.filter(line => line.startsWith(`METRIC ${name} `));
  /** The volume group's history reads of the simulated device (no window), as
   *  their query after the deviceId. */
  const volumeReads = () =>
    currentStub().requests
      .filter(r => r.path.startsWith(`/api/temperatures/history?deviceId=${SIM_DEVICE}`))
      .map(r => new URL(r.path, 'http://stub').searchParams)
      .filter(params => !params.has('startTime') && !params.has('cookId'))
      .map(params => params.toString().replace(/^deviceId=[^&]+&?/, ''));
  /** One walk of `readings` at the self-test's page size, as volumeReads shows it. */
  const walk = (readings: number) =>
    Array.from({ length: Math.max(1, Math.ceil(readings / VOLUME.pageLimit)) }, (_, page) =>
      page === 0
        ? `limit=${VOLUME.pageLimit}`
        : `limit=${VOLUME.pageLimit}&continuationToken=v-${page * VOLUME.pageLimit}`
    );

  it('(a) walks twice without a top-up when the volume is already at the target', async () => {
    const result = await runAgainstStub();

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    STEPS.forEach(step => expect(result.lines).toContain(`PASS ${GROUP} ${step}`));
    // No simdevice top-up: the only sends are the isolation proof's (HAR-67),
    // the live push's (HAR-63) and the round trip's, one reading each, besides
    // the twin group's two reconnects (HAR-68), the milestone-reached and
    // smoker-ready groups' one each (#370), the smoker-ready group's excursion
    // and return (#296), the milestone-reached group's Food Probe lost and
    // back runs (#298) and the run's one claim of the device (HAR-140: a twin
    // sync, then its claim code).
    expect(currentStub().topups).toEqual([]);
    // HAR-140: the simulated device's runs only; fresh devices run as themselves.
    const execs = result.lines.filter(line => /^\s+EXEC\s+simdevice\s(?!\()/.test(line));
    // #688: the history cookId group's two runs, 1 s apart, one of them --twin.
    const windowRuns = execs.filter(line => /\s--interval 1s\s/.test(line));
    expect(windowRuns).toHaveLength(2);
    const sends = execs.filter(
      line => !/^\s+EXEC\s+simdevice (--twin|claim-code)\s/.test(line) && !windowRuns.includes(line)
    );
    expect(execs).toHaveLength(sends.length + 1 + 11);
    expect(sends).toHaveLength(3);
    sends.forEach(line => expect(line).toMatch(/^\s+EXEC\s+simdevice --count 1\s/));
    // Two walks, page by page by continuation token: never an offset, never a total.
    const pages = walk(VOLUME.target);
    expect(pages.length).toBeGreaterThan(1);
    expect(volumeReads()).toEqual([...pages, ...pages]);
    expect(currentStub().drainTotals).toEqual([]);
    expect(metric(result, 'history-readings-before')).toEqual([
      `METRIC history-readings-before ${VOLUME.target}`,
    ]);
    expect(metric(result, 'topup-sent')).toEqual(['METRIC topup-sent 0']);
    expect(metric(result, 'history-readings')).toEqual([
      `METRIC history-readings ${VOLUME.target}`,
    ]);
    expect(metric(result, 'history-pages')).toEqual([`METRIC history-pages ${pages.length}`]);
    // #505: how many readings each end of the measuring walk held.
    expect(metric(result, 'history-readings-first-page')).toEqual([
      `METRIC history-readings-first-page ${VOLUME.pageLimit}`,
    ]);
    expect(metric(result, 'history-readings-last-page')).toEqual([
      `METRIC history-readings-last-page ${VOLUME.target - (pages.length - 1) * VOLUME.pageLimit}`,
    ]);
    // The stub charges 7.71 RU for every history page.
    for (const name of ['history-ru-first-page', 'history-ru-last-page']) {
      expect(metric(result, name)).toEqual([`METRIC ${name} 7.71`]);
    }
    expect(result.output).not.toMatch(/^METRIC history-(total|ru-max-page|max-page)/m);
  });

  it('(b) tops up a short volume, waits for its end in the current reading, then walks again', async () => {
    const before = 40;
    const count = VOLUME.target - before + VOLUME.margin;
    const result = await runAgainstStub({ simVolume: before, simDrainPerPoll: 80 });

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    STEPS.forEach(step => expect(result.lines).toContain(`PASS ${GROUP} ${step}`));
    expect(currentStub().topups).toEqual([
      ['--count', String(count), '--inflight', '32', '--interval', '50ms'],
    ]);
    expect(
      result.lines.some(line =>
        new RegExp(
          `^\\s+EXEC\\s+simdevice --count ${count} --inflight 32 --interval 50ms\\s+exit 0\\s.*${count} message`
        ).test(line)
      )
    ).toBe(true);
    expect(metric(result, 'history-readings-before')).toEqual([
      `METRIC history-readings-before ${before}`,
    ]);
    expect(metric(result, 'topup-sent')).toEqual([`METRIC topup-sent ${count}`]);
    expect(metric(result, 'topup-ms')).toHaveLength(1);
    expect(metric(result, 'topup-ms')[0]).toMatch(/^METRIC topup-ms \d+$/);
    // The current reading was polled, 80 readings routed a poll, until it
    // showed the top-up's end; then the measuring walk saw all of it.
    expect(currentStub().drainTotals).toEqual([120, 200, before + count]);
    expect(volumeReads()).toEqual([...walk(before), ...walk(before + count)]);
    expect(metric(result, 'history-readings')).toEqual([
      `METRIC history-readings ${before + count}`,
    ]);
    expect(metric(result, 'history-pages')).toEqual([
      `METRIC history-pages ${walk(before + count).length}`,
    ]);
    expect(metric(result, 'history-ru-first-page')).toHaveLength(1);
    expect(metric(result, 'history-ru-last-page')).toHaveLength(1);
  });

  it('(c) fails naming the cap when the top-up never reaches the current reading', async () => {
    const result = await runAgainstStub({ simVolume: 40, simTopupNeverRouted: true });

    expect(result.exitCode).not.toBe(0);
    const failures = volumeFailures(result);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(`${GROUP} ${STEPS[2]}`);
    expect(failures[0]).toContain('GET /temperatures/current/{deviceId} → 200');
    expect(failures[0]).toContain(
      `the current reading is "${SIM_TIMESTAMP}", before the top-up's end`
    );
    expect(failures[0]).toContain('after the 900 s cap');
    // HAR-120: the live pacing on the fake clock: a read at 0 s, then one every
    // 10 s up to the 15 min cap.
    expect(currentStub().drainTotals).toHaveLength(1 + 900 / 10);
    expect(result.output).toContain(`SKIP ${GROUP} ${STEPS[3]}`);
    // (#688's history-ru-cookid and #718's history-readings-cookid and
    // history-ru-cookid-baseline are the history cookId group's.)
    expect(result.output).not.toMatch(
      /^METRIC history-(readings(?!-cookid )|pages|ru-(?!cookid)[a-z-]+) /m
    );
    // Only this group failed.
    expect(result.failures).toEqual(failures);
  });

  it('(d) fails with the exit code when simdevice exits 1 during the top-up', async () => {
    const result = await runAgainstStub({ simVolume: 40 }, 'topup-exit1');

    expect(result.exitCode).not.toBe(0);
    const failures = volumeFailures(result);
    expect(failures).toHaveLength(1);
    expect(result.failures).toEqual(failures);
    expect(failures[0]).toContain(`${GROUP} ${STEPS[1]}`);
    expect(failures[0]).toContain('simdevice → exit 1');
    expect(failures[0]).toContain(
      `simdevice exited 1, expected 0 (0 of ${VOLUME.target - 40 + VOLUME.margin} message(s) sent): ` +
        `send reading 3 of ${VOLUME.target - 40 + VOLUME.margin}: connection lost`
    );
    expect(result.output).not.toContain('more detail');
    expect(result.output).toContain(`SKIP ${GROUP} ${STEPS[2]}`);
    expect(result.output).not.toMatch(/^METRIC (topup-sent|history-readings|history-pages) /m);
  });

  it.each([
    ['11.56', true],
    ['11.57', false],
  ])(
    '(f) HAR-75: a last page of %s RU against a first of 7.71 passes: %s (the bound is 1.5 ×)',
    async (deep, passes) => {
      const result = await runAgainstStub({ simDeepPageCharge: deep });

      expect(metric(result, 'history-ru-first-page')).toEqual([
        'METRIC history-ru-first-page 7.71',
      ]);
      expect(metric(result, 'history-ru-last-page')).toEqual([
        `METRIC history-ru-last-page ${deep}`,
      ]);
      const failures = volumeFailures(result);
      if (passes) {
        expect(result.failures).toEqual([]);
      } else {
        expect(result.failures).toEqual(failures);
        expect(failures).toHaveLength(1);
        expect(failures[0]).toContain(`${GROUP} ${STEPS[3]}`);
        expect(failures[0]).toContain(
          `the last page (page ${walk(VOLUME.target).length}) cost ${deep} RU, more than 1.5 × ` +
            "the first page's 7.71 RU"
        );
      }
    }
  );

  it('(g) HAR-75: the drain point is the top-up reading `inflight` places from the end', () => {
    const at = (i: number) => TOPUP_EPOCH + i * 50;
    const sent = Array.from({ length: 100 }, (_, i) => at(i)).reverse();
    expect(topupDrainedAt(sent, 32)).toBe(at(68));
    expect(topupDrainedAt(sent, 1)).toBe(at(99));
    expect(topupDrainedAt([at(0), at(1)], 32)).toBe(at(0));
  });

  it('(e) kills the top-up at count × 50 ms × 1.5 + 120 s, with 32 sends in flight', async () => {
    const before = 40;
    const count = VOLUME.target - before + VOLUME.margin;
    setStub(await startStub({ simVolume: before, simDrainPerPoll: 1_000 }));
    const calls: { args: readonly string[]; options?: SimDeviceOptions }[] = [];
    // The real volume proofs, handed an api whose runSimDevice is recorded,
    // after the round trip that registers the device (as in a full run).
    const recorded = {
      name: volumeGroup.name,
      create: () =>
        volumeGroup.create().map(proof => ({
          name: proof.name,
          run: (api: AcceptanceApi) =>
            proof.run(
              Object.assign(Object.create(api) as AcceptanceApi, {
                runSimDevice(args: readonly string[], options?: SimDeviceOptions) {
                  calls.push({ args, options });
                  return api.runSimDevice(args, options);
                },
              })
            ),
        })),
    };
    const lines: string[] = [];
    const result = await runAcceptance({
      env: {
        ACCEPTANCE_BASE_URL: currentStub().baseUrl,
        ACCEPTANCE_BEARER_TOKEN: TOKEN,
        ACCEPTANCE_PEER_BEARER_TOKEN: PEER_TOKEN,
        ...simEnv(),
      },
      write: line => lines.push(line),
      groups: [roundtripGroup, recorded],
    });

    expect(result.failures).toEqual([]);
    expect(lines).toContain(`METRIC topup-sent ${count}`);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual([
      '--count',
      String(count),
      '--inflight',
      '32',
      '--interval',
      '50ms',
    ]);
    expect(calls[0].options?.timeoutMs).toBe(count * 50 * 1.5 + 120_000);
  });

  it('runSimDevice kills a run that outlasts the time limit the proof passes', async () => {
    setStub(await startStub());
    const lines: string[] = [];
    let exitCode: number | null | undefined;
    let killedAfterMs: number | undefined;
    const running = runAcceptance({
      env: {
        ACCEPTANCE_BASE_URL: currentStub().baseUrl,
        ACCEPTANCE_BEARER_TOKEN: TOKEN,
        ACCEPTANCE_PEER_BEARER_TOKEN: PEER_TOKEN,
        ...simEnv('hang'),
      },
      write: line => lines.push(line),
      groups: [
        {
          name: 'slow simdevice',
          create: () => [
            {
              name: 'a hung simdevice is killed at the limit',
              run: async api => {
                ({ exitCode, killedAfterMs } = await api.runSimDevice(['--count', '1'], {
                  timeoutMs: 200,
                }));
              },
            },
          ],
        },
      ],
    });
    // HAR-120: the hung child is killed when the fake time reaches the limit,
    // and not before: one tick short, the deadline is still pending.
    await fakeClock.armed(200);
    fakeClock.advance(199);
    expect(fakeClock.deadlines()).toEqual([1]);
    fakeClock.advance(1);
    const result = await running;

    expect(result.exitCode).toBe(0);
    expect(exitCode).toBeNull();
    expect(killedAfterMs).toBe(200);
    expect(lines.some(line => /^\s+EXEC\s+simdevice --count 1\s+exit killed\s/.test(line))).toBe(
      true
    );
  });
});
