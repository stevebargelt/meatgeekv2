#!/usr/bin/env node
// Self-test for check-complete.mjs: its parsers and its matching, on small inputs.
// Exits 0 only when every case gives the expected answer.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  apiTriggers,
  missingNames,
  repoWorkflows,
  signalrMessages,
  workflowFiles,
} from './check-complete.mjs';

const mainTs = `
app.http('getCook', { route: 'cooks/{id}' });
app.timer('deviceSilence', { schedule: '0 */5 * * * *', handler });
app.timer(
  'deviceSilentAlarms',
  { schedule: '*/30 * * * * *', handler }
);
app.eventHub('broadcastTemperature', { eventHubName: 'x' });
`;
const openapi = `
paths: {}
x-signalr:
  hub: temperatureHub
  negotiate: /negotiate
  messages:
    temperature:
      $ref: '#/components/schemas/TemperatureMessage'
    cook_changed:
      $ref: '#/components/schemas/CookChangedMessage'
components:
  schemas: {}
`;

const cases = [
  [
    'HTTP routes are not triggers; a name on the next line is found',
    () =>
      assert.deepEqual(
        apiTriggers(mainTs).map(t => t.name),
        ['deviceSilence', 'deviceSilentAlarms', 'broadcastTemperature']
      ),
  ],
  [
    'only the message keys, not their $ref lines or hub settings',
    () => assert.deepEqual(signalrMessages(openapi), ['temperature', 'cook_changed']),
  ],
  [
    'a name inside a longer word does not count (deviceSilence in deviceSilentAlarms)',
    () =>
      assert.deepEqual(
        missingNames(
          [{ name: 'deviceSilence' }],
          'the deviceSilenceX and deviceSilentAlarms timers',
          {}
        ),
        [{ name: 'deviceSilence' }]
      ),
  ],
  [
    'a whole-word mention counts, in prose or a quoted label',
    () =>
      assert.deepEqual(
        missingNames(
          [{ name: 'cook_changed' }, { name: 'temperature' }],
          "'temperature, cook_changed'",
          {}
        ),
        []
      ),
  ],
  [
    'an allowlisted name passes without a mention',
    () => assert.deepEqual(missingNames([{ name: 'x' }], '', { x: 'reason' }), []),
  ],
  [
    'workflow files: only .yml and .yaml files, by file name, sorted',
    () =>
      assert.deepEqual(
        workflowFiles(['web.yaml', 'README.md', 'ci.yml', '.keep']).map(w => w.name),
        ['ci.yml', 'web.yaml']
      ),
  ],
  [
    'a workflow file named nowhere is missing, by its file name',
    () =>
      assert.deepEqual(
        missingNames(
          workflowFiles(['ci.yml', 'mutation.yml']),
          'ci.yml runs on a pull request',
          {}
        ).map(m => m.name),
        ['mutation.yml']
      ),
  ],
  [
    'a workflow file counts as a path, in a list, or at the end of a sentence',
    () =>
      assert.deepEqual(
        missingNames(
          workflowFiles(['ci.yml', 'ios.yml', 'hat.yml']),
          "technology '.github/workflows/ci.yml, ios.yml'\nhat.yml.",
          {}
        ),
        []
      ),
  ],
  [
    'a workflow file inside a longer file name does not count (ios.yml in agent-ios.yml, ios.yml.bak)',
    () =>
      assert.deepEqual(
        missingNames(workflowFiles(['ios.yml']), 'agent-ios.yml and ios.yml.bak', {}).map(
          m => m.name
        ),
        ['ios.yml']
      ),
  ],
  [
    'the dot in a file name is literal (ciXyml is not ci.yml)',
    () =>
      assert.deepEqual(
        missingNames(workflowFiles(['ci.yml']), 'ciXyml', {}).map(m => m.name),
        ['ci.yml']
      ),
  ],
  [
    'an allowlisted workflow file passes without a mention',
    () => assert.deepEqual(missingNames(workflowFiles(['x.yml']), '', { 'x.yml': 'reason' }), []),
  ],
  [
    'a staged workflow counts, from its directory; a file in both counts once, as installed',
    () =>
      withRepo({ workflows: ['ci.yml', 'ios.yml'], staged: ['ios.yml', 'new.yml'] }, repo =>
        assert.deepEqual(
          repoWorkflows(repo).map(w => `${w.from}/${w.name}`),
          [
            '.github/workflows/ci.yml',
            '.github/workflows/ios.yml',
            '.github/staged-workflows/new.yml',
          ]
        )
      ),
  ],
  [
    'no staged directory: only the installed workflows',
    () =>
      withRepo({ workflows: ['ci.yml'] }, repo =>
        assert.deepEqual(
          repoWorkflows(repo).map(w => w.name),
          ['ci.yml']
        )
      ),
  ],
  [
    'no .github/workflows directory: unreadable, so the check cannot pass by finding nothing',
    () => withRepo({ staged: ['new.yml'] }, repo => assert.throws(() => repoWorkflows(repo))),
  ],
];

/** Runs `check` on a temporary repository holding the given workflow and staged file names. */
function withRepo({ workflows, staged }, check) {
  const repo = mkdtempSync(join(tmpdir(), 'check-complete-'));
  try {
    for (const [dir, names] of [
      ['.github/workflows', workflows],
      ['.github/staged-workflows', staged],
    ]) {
      if (!names) continue;
      mkdirSync(join(repo, dir), { recursive: true });
      for (const name of names) writeFileSync(join(repo, dir, name), 'on: push\n');
    }
    check(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

let failed = 0;
for (const [name, run] of cases) {
  try {
    run();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${name}\n     ${error.message.split('\n')[0]}`);
  }
}
console.log(
  failed ? `selftest-complete: ${failed} failed` : `selftest-complete: ${cases.length} passed`
);
process.exit(failed ? 1 : 0);
