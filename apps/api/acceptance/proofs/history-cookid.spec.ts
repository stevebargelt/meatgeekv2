/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import historyCookIdGroup, { WINDOW } from './history-cookid.proof';
import {
  FakeMode,
  RU,
  Run,
  SIM_DEVICE,
  Stub,
  StubOptions,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  run,
  runAgainstStub,
  stub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('history cookId (#688, against the stub and a fake simdevice)', () => {
  const GROUP = 'history cookId ›';
  const MEMBERSHIP = 'window membership';
  const COST = 'cookId page cost: at most 2 RU over the same window without cookId';
  /** The stub of the test's run. */
  const running = (): Stub => {
    if (!stub) throw new Error('no stub is running');
    return stub;
  };
  const runWindow = (options: StubOptions = {}, mode: FakeMode = 'ok') =>
    runAgainstStub(options, mode, [historyCookIdGroup]);
  const historyRequests = () =>
    running().requests.filter(r => r.path.startsWith('/api/temperatures/history'));

  it("(a) passes: the page is the Cook's window, untagged first Reading and all, costs no more than the window without cookId, and prints the METRICs", async () => {
    const result = await runWindow();

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(result.lines).toContain(`PASS ${GROUP} ${MEMBERSHIP}`);
    expect(result.lines).toContain(`PASS ${GROUP} ${COST}`);
    const [cook] = running().simCooks();
    const { startTime, endTime } = running().cookWindow(cook.id);
    const startMs = Date.parse(startTime);
    const endMs = Date.parse(endTime);
    const inWindow = running().windowReadings.filter(
      r => Date.parse(r.timestamp) >= startMs && Date.parse(r.timestamp) < endMs
    ).length;
    expect(inWindow).toBeGreaterThan(0);
    expect(result.lines.filter(line => line.startsWith('METRIC history-'))).toEqual([
      'METRIC history-ru-cookid 7.71',
      `METRIC history-readings-cookid ${inWindow}`,
      'METRIC history-ru-cookid-baseline 7.71',
    ]);
    expect(running().simCooks()).toEqual([{ id: cook.id, status: 'completed' }]);
    const window = new URLSearchParams({
      deviceId: SIM_DEVICE,
      startTime,
      endTime,
      limit: '1000',
    });
    expect(historyRequests().map(r => r.path)).toEqual([
      `/api/temperatures/history?deviceId=${SIM_DEVICE}&cookId=${cook.id}&limit=1000`,
      `/api/temperatures/history?${window.toString()}`,
    ]);
    // The untagged run, then the tagged one; the Cook's page held only the
    // first's Readings from its start on.
    expect(running().twinRuns.map(args => args.join(' '))).toEqual([
      `--twin --count ${WINDOW.taggedCount} --interval 1s --timeout 60s`,
    ]);
    expect(running().windowReadings).toHaveLength(WINDOW.untaggedCount + WINDOW.taggedCount);
    expect(
      running()
        .windowReadings.slice(WINDOW.untaggedCount)
        .map(r => r.cookId)
    ).toEqual(Array(WINDOW.taggedCount).fill(cook.id));
  });

  it('(a) reports the page charges the API sent, and passes at the baseline + 2 RU', async () => {
    const result = await runWindow({ historyCookIdCharge: '8.94', historyWindowCharge: '6.94' });

    expect(result.failures).toEqual([]);
    expect(result.lines).toContain('METRIC history-ru-cookid 8.94');
    expect(result.lines).toContain('METRIC history-ru-cookid-baseline 6.94');
    expect(result.lines).toContain(`PASS ${GROUP} ${COST}`);
  });

  it('(b) #718: fails naming both charges when the cookId page costs over its window without cookId + 2 RU', async () => {
    const result = await runWindow({ historyCookIdCharge: '46.94', historyWindowCharge: '9.01' });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${GROUP} ${COST}`);
    expect(result.failures[0]).toContain(
      'history-ru-cookid 46.94 is more than history-ru-cookid-baseline 9.01 + 2 RU'
    );
    // Both are printed, so the run's log shows the numbers it compared.
    expect(result.lines).toContain('METRIC history-ru-cookid 46.94');
    expect(result.lines).toContain('METRIC history-ru-cookid-baseline 9.01');
    expect(running().activeCookDevices()).toEqual([]);
  });

  it('(b) #718: fails when the window without cookId holds a different number of Readings, so the charges are not like for like', async () => {
    const result = await runWindow({ historyWindowFault: 'short' });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${GROUP} ${COST}`);
    expect(result.failures[0]).toMatch(
      /the window without cookId holds \d+ Reading\(s\), the cookId page \d+: not the same page/
    );
  });

  it('(b) #718: fails when the window without cookId has more pages, even with as many Readings on the first', async () => {
    const result = await runWindow({ historyWindowFault: 'more' });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${GROUP} ${COST}`);
    const [cookIdLine] = result.lines.filter(line =>
      line.startsWith('METRIC history-readings-cookid ')
    );
    const readings = cookIdLine.split(' ')[2];
    expect(result.failures[0]).toContain(
      `the window without cookId holds ${readings} Reading(s), the cookId page ${readings}: ` +
        'not the same page (hasMore true)'
    );
  });

  it('(c) #718: the cost step is skipped when the membership step failed', async () => {
    const result = await runWindow({ historyCookIdFault: 'truncated' });

    expect(result.failures).toHaveLength(1);
    expect(result.output).toContain(`SKIP ${GROUP} ${COST}`);
    expect(historyRequests()).toHaveLength(1);
  });

  it('(b) fails when the page is chosen by the Readings’ tag, not the time', async () => {
    const result = await runWindow({ historyCookIdFault: 'by-tag' });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${GROUP} ${MEMBERSHIP}`);
    expect(result.failures[0]).toContain('the first Reading is stamped');
    // The cleanup still ran: no Cook is left active.
    expect(running().activeCookDevices()).toEqual([]);
  });

  it('(b) fails when Readings sent after the stop are in the page', async () => {
    const result = await runWindow({ historyCookIdFault: 'open-ended' });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${GROUP} ${MEMBERSHIP}`);
    expect(result.failures[0]).toContain('not before endTime');
  });

  it('(b) fails when the page holds a Reading the group did not send', async () => {
    const result = await runWindow({ historyCookIdFault: 'foreign-reading' });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${GROUP} ${MEMBERSHIP}`);
    expect(result.failures[0]).toContain("the Cook's page holds a Reading this group did not send");
  });

  it('(b) fails when the page is cut short, missing Readings well inside the window', async () => {
    const result = await runWindow({ historyCookIdFault: 'truncated' });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${GROUP} ${MEMBERSHIP}`);
    expect(result.failures[0]).toContain(
      "Reading(s) sent well inside the Cook's window are not in its page, the first stamped "
    );
  });

  /** The index of the first output line matching `pattern`. */
  const lineOf = (result: Run, pattern: RegExp) =>
    result.lines.findIndex(line => pattern.test(line));

  it('(c) a current-reading poll that fails while simdevice sends still waits for the run before it fails', async () => {
    // Step 3: the current reading answers 503 while the untagged run sends.
    const polled = await runWindow({
      failRoute: { route: 'GET /temperatures/current/{deviceId}', status: 503 },
    });

    expect(polled.failures).toHaveLength(1);
    expect(polled.failures[0]).toContain(`FAIL ${GROUP} POST /cooks starts a Cook`);
    const untaggedExec = lineOf(polled, /^\s+EXEC\s+simdevice --count 90 /);
    expect(untaggedExec).toBeGreaterThanOrEqual(0);
    expect(untaggedExec).toBeLessThan(lineOf(polled, /^FAIL /));
  });

  it('(c) a stop that fails while simdevice --twin sends still waits for the run before it fails', async () => {
    // Step 4: the stop answers 503 while the tagged run sends.
    const stopping = await runWindow({
      failRoute: { route: 'POST /cooks/{cookId}/stop', status: 503 },
    });

    expect(stopping.failures[0]).toContain(
      `FAIL ${GROUP} POST /cooks/{cookId}/stop stops the Cook`
    );
    const taggedExec = lineOf(stopping, /^\s+EXEC\s+simdevice --twin --count 30 /);
    expect(taggedExec).toBeGreaterThanOrEqual(0);
    expect(taggedExec).toBeLessThan(lineOf(stopping, /^FAIL /));
  });

  it('(c) fails naming the exit code when simdevice exits 1, and stops the Cook it never started', async () => {
    const result = await runWindow({}, 'exit1');

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(
      `FAIL ${GROUP} POST /cooks starts a Cook while simdevice sends untagged Readings, for about a minute`
    );
    expect(result.failures[0]).toContain('simdevice exited 1, expected 0');
    expect(result.output).toContain(`SKIP ${GROUP} ${MEMBERSHIP}`);
    expect(running().activeCookDevices()).toEqual([]);
    expect(historyRequests()).toEqual([]);
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('history cookId: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(historyCookIdGroup, 'history cookId', [
    ['POST /cooks', 1, 1],
    ['GET /cooks', 2, 2],
    ['POST /cooks/{cookId}/stop', 2, 1],
    ['POST /devices/claim', 1, 1],
  ]);
});
