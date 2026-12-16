import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../lib/main.mjs';
import { bugBody } from '../lib/record.mjs';
import { NoAnswer, runScenario, simArgs } from '../lib/runner.mjs';
import { SCENARIOS as REAL_SCENARIOS } from '../scenarios/index.mjs';
import EXAMPLE from './example-scenario.mjs';
import { fakeApi, fakeCtx, fakeShell } from './fakes.mjs';

// The real scenarios plus the worked example, whose id is on no Owner checks issue.
const SCENARIOS = { ...REAL_SCENARIOS, [EXAMPLE.id]: EXAMPLE };
const SCENARIO = EXAMPLE;
const SCRIPT = '/repo/.github/agent-runner/owner-checks.py';
const READY = {
  '/repo/apps/data-pusher/dist/simdevice': 60,
  '/home/o/.meatgeek/owner-sim-1.pem': 'pem',
};

function world({ answers, onSleep, owned = true, files = READY } = {}) {
  const f = fakeApi({ owned });
  const shell = fakeShell({ apiState: f.state, files });
  const c = fakeCtx({ shell, answers, onSleep });
  c.ctx.simEnv = { MEATGEEK_DEVICE_ID: 'owner-sim-1' };
  return { f, shell, ...c };
}

test('0.1: the Cook the check needs, the readings in order, then the two questions', async () => {
  const w = world({ answers: ['y', 'y'] });
  const result = await runScenario(w.ctx, w.f.api, SCENARIO);
  assert.equal(result.passed, true);
  const cook = w.f.state.cooks.get(result.cookId);
  assert.equal(cook.name, 'Ready test');
  assert.equal(cook.smokerTarget, 225);
  assert.equal(cook.deviceId, 'owner-sim-1');
  assert.deepEqual(w.shell.sims, [
    '--twin --count 3 --interval 10s',
    '--twin --count 2 --interval 10s --smoker 150',
    '--twin --count 3 --interval 10s',
  ]);
  assert.equal(w.ctx.slept, 120_000);
  assert.equal(w.asked[0], 'Press Enter when done. ');
  assert.match(
    w.asked[1],
    /"Ready test: Smoker ready at <temp> °F" \(no body\), marked Time Sensitive\? \[y\/n\/\?\] $/
  );
  assert.match(w.asked[2], /nothing new since the lid dip\? \[y\/n\/\?\] $/);
  assert.deepEqual(w.f.active(), [], 'the Cook is stopped at the end');
});

test('? re-shows what to look for, then asks again', async () => {
  const w = world({ answers: ['?', 'y', 'y'] });
  await runScenario(w.ctx, w.f.api, SCENARIO);
  assert.ok(w.out.includes(SCENARIO.steps[2].look));
  assert.equal(w.asked.filter(q => q.startsWith('Look at your lock screen')).length, 2);
});

test('n stops the check there and reports the step; the Cook is stopped', async () => {
  const w = world({ answers: ['n'] });
  const result = await runScenario(w.ctx, w.f.api, SCENARIO);
  assert.equal(result.passed, false);
  assert.equal(result.failed.ask, SCENARIO.steps[2].ask);
  assert.equal(w.shell.sims.length, 1, 'no lid dip after a failed first question');
  assert.deepEqual(w.f.active(), []);
});

test('Ctrl-C during the wait: no Cook left running, nothing recorded', async () => {
  const w = world({ answers: ['y'], onSleep: a => a.abort() });
  await assert.rejects(main(['0.1'], w.ctx, w.f.api, SCENARIOS), { name: 'AbortError' });
  assert.equal(w.f.state.cooks.size, 1);
  assert.deepEqual(w.f.active(), []);
  assert.ok(!w.shell.calls.some(c => c.startsWith('python3 /') || c.startsWith('gh issue')));
});

test('Ctrl-C during a simdevice run: no Cook left running', async () => {
  const w = world();
  const runSim = w.ctx.runSim;
  w.ctx.runSim = async (cmd, args, o) => {
    w.aborter.abort();
    return runSim(cmd, args, o);
  };
  await assert.rejects(runScenario(w.ctx, w.f.api, SCENARIO), { name: 'AbortError' });
  assert.deepEqual(w.f.active(), []);
});

test('no answer in time: stops the Cook and throws NoAnswer', async () => {
  const w = world({ answers: [null] });
  await assert.rejects(runScenario(w.ctx, w.f.api, SCENARIO), NoAnswer);
  assert.deepEqual(w.f.active(), []);
});

test('a twin without the Cook stops the check (the device does not know it)', async () => {
  const w = world({ answers: ['y', 'y'] });
  const runSim = w.ctx.runSim;
  w.ctx.runSim = async (cmd, args, o) => ({
    ...(await runSim(cmd, args, o)),
    stdout: '{"event":"twin","desired":{"activeCookId":null}}',
  });
  await assert.rejects(runScenario(w.ctx, w.f.api, SCENARIO), /does not know the Cook/);
  assert.deepEqual(w.f.active(), []);
});

test('a Cook someone started meanwhile (409) is stopped and the start retried', async () => {
  const w = world({ answers: ['y', 'y'] });
  w.f.state.cooks.set('other', { id: 'other', deviceId: 'owner-sim-1', status: 'active' });
  const result = await runScenario(w.ctx, w.f.api, SCENARIO);
  assert.equal(result.passed, true);
  assert.equal(w.f.state.cooks.get('other').status, 'completed');
});

test('an expired token is refreshed once', async () => {
  const w = world({ answers: ['y', 'y'] });
  await w.f.api.activeCookIds('owner-sim-1');
  w.f.state.expireToken = 't1';
  await runScenario(w.ctx, w.f.api, SCENARIO);
  assert.equal(w.f.state.tokensIssued, 2);
});

test('all yes: 0.1 is set done with the answers and time', async () => {
  const w = world({ answers: ['y', 'y'] });
  assert.equal(await main(['0.1'], w.ctx, w.f.api, SCENARIOS), 0);
  const set = w.shell.calls.find(c => c.startsWith('python3 /'));
  assert.equal(
    set,
    `python3 ${SCRIPT} set 0.1 done --note owner-checks runner: y,y at 2026-12-02 18:30 UTC`
  );
  assert.ok(!w.shell.calls.some(c => c.startsWith('gh issue')));
  assert.ok(w.out.includes('0.1 is done on the Owner checks issue.'));
  assert.equal(w.out.at(-1), '\nDone. 0.1: done');
});

test('a no: files a ready-for-agent bug with the step, expected text and answer, then marks 0.1 failed', async () => {
  const w = world({ answers: ['y', 'n'] });
  assert.equal(await main(['0.1'], w.ctx, w.f.api, SCENARIOS), 0);
  const gh = w.shell.calls.find(c => c.startsWith('gh issue create'));
  assert.match(gh, /--label ready-for-agent/);
  assert.match(gh, /\*\*Step:\*\* Is that first notification still the only one/);
  assert.match(
    gh,
    /\*\*Expected:\*\* Since "Ready test: Smoker ready at …", no other MeatGeek notification arrived/
  );
  assert.match(gh, /\*\*Owner's answer:\*\* no/);
  assert.ok(w.shell.calls.includes(`python3 ${SCRIPT} set 0.1 failed --note #999`));
  assert.ok(w.out.includes('0.1 is failed on the Owner checks issue.'));
  assert.equal(w.out.at(-1), '\nDone. 0.1: failed (bug #999)');
});

test('Ctrl-C during setup: no Cook is started, nothing recorded', async () => {
  const w = world({ answers: ['y', 'y'] });
  const exec = w.ctx.exec;
  w.ctx.exec = async (cmd, args, o) => {
    if (args[0]?.endsWith('enrol-device.sh')) w.aborter.abort();
    return exec(cmd, args, o);
  };
  await assert.rejects(main(['0.1'], w.ctx, w.f.api, SCENARIOS), { name: 'AbortError' });
  assert.equal(w.f.state.cooks.size, 0);
  assert.ok(!w.shell.calls.some(c => c.startsWith('python3 /') || c.startsWith('gh issue')));
});

test('a Cook that cannot be stopped: the answers are still recorded, and the run exits 1', async () => {
  const w = world({ answers: ['y', 'y'] });
  w.f.api.stopCook = async id => {
    throw new Error(`stop cook ${id}: HTTP 500`);
  };
  assert.equal(await main(['0.1'], w.ctx, w.f.api, SCENARIOS), 1);
  assert.equal(w.out.filter(l => l.startsWith('Could not stop the Cook')).length, 1);
  assert.ok(w.shell.calls.some(c => c.includes('set 0.1 done')));
  assert.match(w.out.at(-1), /0\.1: done \(a Cook is still running\)/);
});

test('every step done and the Cook stopped: the result says it was cleaned up', async () => {
  const w = world({ answers: ['y', 'y'] });
  const result = await runScenario(w.ctx, w.f.api, SCENARIO);
  assert.equal(result.cleanedUp, true);
  assert.ok(result.cookId);
});

test('--sitting phone runs every open phone check that has a scenario, after one setup', async () => {
  const w = world({ answers: ['y', 'y'] });
  const exec = w.ctx.exec;
  w.ctx.exec = async (cmd, args, o) =>
    args[1] === 'list'
      ? {
          code: 0,
          stdout: '{"id":"293.5","kind":"phone"}\n{"id":"0.1","kind":"phone"}\n',
          stderr: '',
        }
      : exec(cmd, args, o);
  assert.equal(await main(['--sitting', 'phone'], w.ctx, w.f.api, SCENARIOS), 0);
  assert.ok(
    w.out.includes('No scenario yet for 293.5; do it by hand from the Owner checks issue.')
  );
  assert.equal(w.shell.calls.filter(c => c.includes('enrol-device.sh')).length, 1);
  assert.ok(w.shell.calls.some(c => c.includes('set 0.1 done')));
});

test('an unknown id or no argument prints usage and exits 2', async () => {
  const w = world();
  assert.equal(await main(['1.1'], w.ctx, w.f.api, SCENARIOS), 2);
  assert.equal(await main([], w.ctx, w.f.api, SCENARIOS), 2);
  assert.deepEqual(w.f.state.calls, []);
});

test('simArgs and the bug body', () => {
  assert.deepEqual(simArgs({ count: 2, smoker: 150 }), [
    '--twin',
    '--count',
    '2',
    '--interval',
    '10s',
    '--smoker',
    '150',
  ]);
  const body = bugBody(SCENARIO, { cookId: 'c1', failed: { ask: 'Q?', look: 'L', at: 'T' } });
  assert.match(body, /Cook: `c1` on the Device `owner-sim-1`/);
  assert.doesNotMatch(body, /\b(close[sd]?|fix(e[sd])?|resolve[sd]?) #/i);
});

test('every scenario is well formed', () => {
  for (const [id, s] of Object.entries(SCENARIOS)) {
    assert.equal(s.id, id);
    // A check on the owner's real Device starts no Cook and drives no simdevice;
    // only it may set the Device's unit.
    const pi = s.device === 'pi';
    assert.ok(s.device === undefined || pi, `${id}: device is 'pi' or absent`);
    assert.ok(
      s.title && (pi ? !s.cook : s.cook?.name),
      `${id} has a title, and a cook name unless on the Pi`
    );
    const allowed = pi
      ? ['say', 'waitSeconds', 'ask', 'unit']
      : ['sim', 'say', 'waitSeconds', 'ask', 'stop'];
    for (const step of s.steps) {
      const kinds = ['sim', 'say', 'waitSeconds', 'ask', 'stop', 'unit'].filter(
        k => step[k] !== undefined
      );
      assert.equal(kinds.length, 1, `${id}: one kind per step: ${JSON.stringify(step)}`);
      assert.ok(allowed.includes(kinds[0]), `${id}: no ${kinds[0]} step here`);
      if (step.unit)
        assert.ok(['fahrenheit', 'celsius'].includes(step.unit), `${id}: a TemperatureUnit`);
      if (step.ask) assert.ok(step.look, `${id}: every question says what to look for`);
    }
    assert.ok(
      s.steps.some(st => st.ask),
      `${id} asks something`
    );
  }
});

test('a stop step stops the Cook through the API there, and the questions after it still run', async () => {
  const w = world({ answers: ['y'] });
  const result = await runScenario(w.ctx, w.f.api, {
    id: 'stop.1',
    title: 'stop in the middle',
    cook: { name: 'Stop test' },
    steps: [
      { stop: true, why: 'the activity ends' },
      { ask: 'Ended?', look: 'It reads Cook ended.' },
    ],
  });
  assert.equal(result.passed, true);
  assert.equal(w.f.state.cooks.get(result.cookId).status, 'completed');
  assert.ok(
    w.out.includes(`Stopping cook ${result.cookId} through the dev API (the activity ends)…`)
  );
  assert.ok(w.out.includes(`Stopped cook ${result.cookId}.`));
  assert.equal(w.asked[0], 'Ended? [y/n/?] ', 'the question comes after the stop');
});

test('823.5: Push-to-start, an update, then Stop and the question about Cook ended', async () => {
  const w = world({ answers: ['y', 'y', 'y'] });
  const s = SCENARIOS['823.5'];
  const result = await runScenario(w.ctx, w.f.api, s);
  assert.equal(result.passed, true);
  assert.deepEqual(w.shell.sims, ['--twin --count 3 --interval 10s']);
  assert.equal(w.f.state.cooks.get(result.cookId).status, 'completed');
  const stopAt = s.steps.findIndex(st => st.stop);
  assert.ok(stopAt > 0 && s.steps.slice(stopAt + 1).some(st => st.ask), 'asked after the stop');
});
