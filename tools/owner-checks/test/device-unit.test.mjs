// 1009.3: a Device scenario. No Cook and no simdevice: the runner sets the
// owner's real Device's unit through the API, asks one question about its
// displays, and always puts the unit back.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../lib/main.mjs';
import { NoAnswer, runScenario } from '../lib/runner.mjs';
import { SCENARIOS } from '../scenarios/index.mjs';
import { fakeApi, fakeCtx, fakeShell } from './fakes.mjs';

const SCRIPT = '/repo/.github/agent-runner/owner-checks.py';
const S = SCENARIOS['1009.3'];
const PI = {
  id: 'meatgeek-proto-1',
  name: 'Proto smoker',
  configuration: { temperatureUnit: 'fahrenheit', pollingInterval: 30 },
};

function world({ answers, devices = [PI] } = {}) {
  const f = fakeApi({ owned: true, devices });
  const shell = fakeShell({ apiState: f.state });
  const c = fakeCtx({ shell, answers });
  return { f, shell, ...c };
}

const unit = w => w.f.state.devices.get(PI.id).configuration.temperatureUnit;

test('1009.3: sets the Pi to celsius, asks about its displays, then puts fahrenheit back', async () => {
  const w = world({ answers: ['y'] });
  const result = await runScenario(w.ctx, w.f.api, S);
  assert.equal(result.passed, true);
  assert.equal(result.cleanedUp, true);
  assert.equal(result.deviceId, PI.id);
  assert.deepEqual(w.f.state.patches, [
    { id: PI.id, body: { configuration: { temperatureUnit: 'celsius' } } },
    { id: PI.id, body: { configuration: { temperatureUnit: 'fahrenheit' } } },
  ]);
  assert.equal(unit(w), 'fahrenheit');
  const asked = w.asked.filter(q => q.endsWith('[y/n/?] '));
  assert.equal(asked.length, 1, 'one question');
  assert.match(asked[0], /°C/);
  const setAt = w.out.findIndex(l => l.includes('to celsius'));
  const restoredAt = w.out.findIndex(l => l.includes('back to fahrenheit'));
  assert.ok(setAt >= 0 && restoredAt > setAt);
  assert.equal(w.f.state.cooks.size, 0, 'no Cook is started');
  assert.deepEqual(w.shell.sims, [], 'simdevice never runs');
});

test('1009.3: a Device already on celsius is put back on celsius', async () => {
  const w = world({
    answers: ['y'],
    devices: [{ ...PI, configuration: { temperatureUnit: 'celsius' } }],
  });
  await runScenario(w.ctx, w.f.api, S);
  assert.deepEqual(
    w.f.state.patches.map(p => p.body.configuration.temperatureUnit),
    ['celsius', 'celsius']
  );
});

test('1009.3: a Device with no unit stored is put back on fahrenheit, the default', async () => {
  const w = world({ answers: ['y'], devices: [{ id: PI.id, name: PI.name }] });
  await runScenario(w.ctx, w.f.api, S);
  assert.equal(unit(w), 'fahrenheit');
});

test('1009.3: n still restores the unit, files the bug about the Device and marks it failed', async () => {
  const w = world({ answers: ['n'] });
  assert.equal(await main(['1009.3'], w.ctx, w.f.api, SCENARIOS), 0);
  assert.equal(unit(w), 'fahrenheit');
  assert.equal(w.f.state.patches.length, 2);
  const gh = w.shell.calls.find(c => c.startsWith('gh issue create'));
  assert.match(gh, /--label ready-for-agent/);
  assert.match(gh, /\*\*Owner's answer:\*\* no/);
  assert.match(gh, /the Device `meatgeek-proto-1` in dev/);
  assert.doesNotMatch(gh, /Cook:/);
  assert.ok(w.shell.calls.includes(`python3 ${SCRIPT} set 1009.3 failed --note #999`));
});

test('1009.3 run end to end: only the az, gh and python3 setup, then done with the answer', async () => {
  const w = world({ answers: ['y'] });
  assert.equal(await main(['1009.3'], w.ctx, w.f.api, SCENARIOS), 0);
  assert.ok(
    !w.shell.calls.some(c => /^(go|simdevice|bash) /.test(c) || c.startsWith('az iot')),
    'no simdevice build, identity, enrolment or DPS read'
  );
  assert.ok(w.shell.calls.includes('az account show -o none'));
  assert.ok(w.shell.calls.includes('gh auth status'));
  assert.equal(
    w.shell.calls.find(c => c.startsWith('python3 /')),
    `python3 ${SCRIPT} set 1009.3 done --note owner-checks runner: y at 2026-12-02 18:30 UTC`
  );
  assert.equal(w.out.at(-1), '\nDone. 1009.3: done');
});

test('1009.3: the PATCH to celsius fails: the check stops, and the unit is still put back', async () => {
  const w = world({ answers: ['y'] });
  w.f.state.patchFail = [500];
  await assert.rejects(
    runScenario(w.ctx, w.f.api, S),
    /PATCH \/devices\/meatgeek-proto-1: HTTP 500/
  );
  assert.deepEqual(
    w.f.state.patches.map(p => p.body.configuration.temperatureUnit),
    ['celsius', 'fahrenheit']
  );
  assert.equal(unit(w), 'fahrenheit');
  assert.deepEqual(
    w.asked.filter(q => q.endsWith('[y/n/?] ')),
    [],
    'nothing is asked'
  );
});

test('1009.3: no answer in time still restores the unit', async () => {
  const w = world({ answers: [null] });
  await assert.rejects(runScenario(w.ctx, w.f.api, S), NoAnswer);
  assert.equal(unit(w), 'fahrenheit');
});

test('1009.3: Ctrl-C at the question still restores the unit, and records nothing', async () => {
  const w = world({ answers: ['y'] });
  const ask = w.ctx.ask;
  w.ctx.ask = async (prompt, o) => {
    if (prompt.endsWith('[y/n/?] ')) w.aborter.abort();
    return ask(prompt, o);
  };
  await assert.rejects(main(['1009.3'], w.ctx, w.f.api, SCENARIOS), { name: 'AbortError' });
  assert.equal(unit(w), 'fahrenheit');
  assert.ok(!w.shell.calls.some(c => c.startsWith('python3 /') || c.startsWith('gh issue')));
});

test('1009.3: a restore refused once (409) is retried', async () => {
  const w = world({ answers: ['y'] });
  const patch = w.f.api.updateDevice;
  let refused = false;
  w.f.api.updateDevice = async (id, body) => {
    if (body.configuration.temperatureUnit === 'fahrenheit' && !refused) {
      refused = true;
      w.f.state.patchFail = [409];
    }
    return patch(id, body);
  };
  const result = await runScenario(w.ctx, w.f.api, S);
  assert.equal(result.cleanedUp, true);
  assert.equal(w.f.state.patches.length, 3, 'one set, a refused restore, its retry');
  assert.equal(unit(w), 'fahrenheit');
});

test('1009.3: a unit that cannot be restored: the answer is recorded, the fix is printed, exit 1', async () => {
  const w = world({ answers: ['y'] });
  const patch = w.f.api.updateDevice;
  w.f.api.updateDevice = async (id, body) => {
    if (body.configuration.temperatureUnit === 'fahrenheit') w.f.state.patchFail = [500];
    return patch(id, body);
  };
  assert.equal(await main(['1009.3'], w.ctx, w.f.api, SCENARIOS), 1);
  assert.equal(w.f.state.patches.length, 4, 'one set, three tries to restore');
  assert.ok(
    w.out.some(l =>
      l.includes(
        `.claude/skills/verify-meatgeek/scripts/verify.sh api PATCH /devices/meatgeek-proto-1 '{"configuration":{"temperatureUnit":"fahrenheit"}}'`
      )
    )
  );
  assert.ok(w.shell.calls.some(c => c.includes('set 1009.3 done')));
  assert.match(w.out.at(-1), /1009\.3: done \(the Device's unit is not restored\)/);
});

test('several Devices besides the simulated one: the owner picks the Pi by number', async () => {
  const other = { id: 'meatgeek-old', name: 'Old smoker', configuration: {} };
  const w = world({ answers: ['2', 'y'], devices: [other, PI] });
  const result = await runScenario(w.ctx, w.f.api, S);
  assert.equal(result.deviceId, PI.id);
  assert.ok(w.out.includes('  1) Old smoker (meatgeek-old)'));
  assert.ok(w.out.includes('  2) Proto smoker (meatgeek-proto-1)'));
  assert.equal(unit(w), 'fahrenheit');
  assert.equal(w.f.state.devices.get('meatgeek-old').configuration.temperatureUnit, undefined);
});

test('no Device besides the simulated one: stops before any PATCH, with the fix', async () => {
  const w = world({ devices: [] });
  await assert.rejects(
    runScenario(w.ctx, w.f.api, S),
    e => /onboard-pi\.sh/.test(e.fix) && /no Device of yours/.test(e.message)
  );
  assert.deepEqual(w.f.state.patches, []);
});
