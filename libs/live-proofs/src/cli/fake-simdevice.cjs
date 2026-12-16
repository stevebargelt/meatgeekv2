#!/usr/bin/env node
// #966: a fake simdevice for the command-line adapter's end-to-end test
// (commands.spec.ts). It reads the state dir (--state-dir, or
// MEATGEEK_STATE_DIR) for what to do, appends each run's arguments and
// environment names to <state dir>/runs.jsonl, and prints what simdevice
// prints: JSON lines on stdout, logs on stderr.
'use strict';
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const flag = name => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const stateDir = flag('--state-dir') ?? process.env.MEATGEEK_STATE_DIR;
const has = file => fs.existsSync(path.join(stateDir, file));
const say = line => process.stderr.write(`${line}\n`);
const print = value => process.stdout.write(`${JSON.stringify(value)}\n`);
fs.appendFileSync(
  path.join(stateDir, 'runs.jsonl'),
  `${JSON.stringify({ args, env: Object.keys(process.env).sort() })}\n`
);
const device = process.env.MEATGEEK_DEVICE_ID;
const reading = (n, timestamp) => ({
  messageId: `m${n}`,
  deviceId: device,
  timestamp,
  sentAt: timestamp,
});

if (args[0] === 'claim-code') {
  if (!has('claim.json')) {
    say('claim-code: no claim file');
    process.exit(3);
  }
  process.stdout.write(fs.readFileSync(path.join(stateDir, 'claim.json')));
  process.exit(0);
}
if (args.includes('--twin')) {
  say('iothub: hub assigned');
  print({ event: 'twin', desired: {}, reported: {} });
  process.exit(0);
}
if (args.includes('--start')) {
  if (has('fail-burst')) {
    say('iothub: hub assigned');
    say('iothub: refused (code 7K3M-9QXR-2HTV)');
    process.exit(1);
  }
  const start = Date.parse(flag('--start'));
  const step = Number(flag('--step').replace('ms', ''));
  for (let i = 0; i < Number(flag('--count')); i += 1) {
    print(reading(i, new Date(start + i * step).toISOString()));
  }
  process.exit(0);
}
// The steady sender: two Readings, then running until a signal ends it.
if (has('steady-dies')) {
  say('provision: refused (code 9QXR-7K3M-2HTV)');
  process.exit(1);
}
fs.writeFileSync(path.join(stateDir, 'steady.pid'), String(process.pid));
process.on('SIGTERM', () => {
  fs.writeFileSync(path.join(stateDir, 'steady.exited'), 'SIGTERM');
  process.exit(0);
});
print(reading(0, '2026-12-16T10:00:00Z'));
print(reading(1, '2026-12-16T10:00:02Z'));
setInterval(() => {}, 1 << 30);
