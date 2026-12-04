#!/usr/bin/env node
// Self-test for check-complete.mjs: its parsers and its matching, on small inputs.
// Exits 0 only when every case gives the expected answer.

import assert from 'node:assert/strict';
import { apiTriggers, missingNames, signalrMessages } from './check-complete.mjs';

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
];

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
