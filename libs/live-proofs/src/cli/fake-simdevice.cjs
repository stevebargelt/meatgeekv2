#!/usr/bin/env node
// #966: a fake simdevice for the command-line adapter's end-to-end test
// (commands.spec.ts). It stands in for apps/data-pusher/cmd/simdevice
// (internal/simdevice/simdevice.go) and mirrors what the adapter relies on:
// one JSON line on stdout per Reading sent ({messageId, deviceId, timestamp,
// sentAt}, timestamps with milliseconds), logs on stderr prefixed
// `simdevice: `, exit 2 when a sending run lacks MEATGEEK_DPS_ID_SCOPE or
// MEATGEEK_DEVICE_ID (dpsmode.Validate; MEATGEEK_STATE_DIR has a default
// there), and, on SIGTERM, "interrupted after i of N readings" and exit 1. It reads the state
// dir (--state-dir, or MEATGEEK_STATE_DIR) for what to do, and appends each
// run's arguments and environment names to <state dir>/runs.jsonl.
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
const say = line => process.stderr.write(`simdevice: ${line}\n`);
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
// Every sending run connects as a DPS device (simdevice.go: "DPS mode: …",
// from dpsmode.Validate's messages).
const dpsError = !process.env.MEATGEEK_DPS_ID_SCOPE
  ? 'MEATGEEK_DPS_ID_SCOPE is not set'
  : !process.env.MEATGEEK_DEVICE_ID
    ? 'MEATGEEK_DEVICE_ID is required with MEATGEEK_DPS_ID_SCOPE'
    : undefined;
if (dpsError) {
  say(
    `DPS mode: ${dpsError}; simdevice connects only as a DPS device with its own X.509 identity (see docs/devices/runbook.md)`
  );
  process.exit(2);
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
const count = Number(flag('--count'));
const silent = has('steady-silent');
const interrupted = () => {
  fs.writeFileSync(path.join(stateDir, 'steady.exited'), 'SIGTERM');
  say(`interrupted after ${silent ? 0 : 2} of ${count} readings`);
  process.exit(1);
};
process.on('SIGTERM', () => {
  // `slow-stop`: wind down only when the test says so (SIGUSR2), so it can
  // signal the adapter again while the stop is waiting.
  if (!has('slow-stop')) interrupted();
  process.on('SIGUSR2', interrupted);
  fs.writeFileSync(path.join(stateDir, 'steady.stopping'), 'SIGTERM');
});
// Only once the handler is in place: a test that signals on seeing the pid
// must never find the fake without it.
fs.writeFileSync(path.join(stateDir, 'steady.pid'), String(process.pid));
// `steady-silent`: connected, but no Reading is ever acknowledged.
if (!silent) {
  print(reading(0, '2026-12-16T10:00:00.000Z'));
  print(reading(1, '2026-12-16T10:00:02.000Z'));
}
setInterval(() => {}, 1 << 30);
