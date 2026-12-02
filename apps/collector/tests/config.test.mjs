// The sample configuration uses azure_auth only to sign the exporter in (never to check callers: GHSA-pjv4-3c63-699f),
// queues on disk, and puts memory_limiter first. check.sh also runs the binary's `validate` on it.
// Run: node --test apps/collector/tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const config = yaml.load(
  readFileSync(fileURLToPath(new URL('../config.sample.yaml', import.meta.url)), 'utf8'),
);

// Every `auth.authenticator` under a subtree, with where it was found.
function authenticators(node, path = []) {
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === 'auth' && value && typeof value === 'object' && 'authenticator' in value
      ? [{ path: [...path, key].join('.'), name: value.authenticator }]
      : authenticators(value, [...path, key]),
  );
}
const isAzureAuth = (name) => name === 'azure_auth' || String(name).startsWith('azure_auth/');

test('no receiver authenticates callers with azure_auth', () => {
  // The search can fail: it finds the exporter's azure_auth, so an empty result below means none is there.
  assert.deepEqual(authenticators(config.exporters, ['exporters']), [
    { path: 'exporters.otlp_http/azuremonitor.auth', name: 'azure_auth' },
  ]);
  assert.deepEqual(
    authenticators(config.receivers, ['receivers']).filter((a) => isAzureAuth(a.name)),
    [],
  );
});

test('azure_auth has no server block, so it never validates inbound tokens', () => {
  const azureAuths = Object.entries(config.extensions).filter(([id]) => isAzureAuth(id));
  assert.deepEqual(
    azureAuths.map(([id]) => id),
    ['azure_auth'],
  );
  for (const [id, ext] of azureAuths) {
    assert.equal(ext?.server, undefined, `${id} has a server block`);
  }
});

test('the exporter signs in with azure_auth and queues on disk', () => {
  const exporters = Object.entries(config.exporters);
  assert.equal(exporters.length, 1);
  const [, exporter] = exporters[0];
  assert.equal(exporter.auth.authenticator, 'azure_auth');
  assert.equal(exporter.sending_queue.enabled, true);
  assert.equal(exporter.sending_queue.storage, 'file_storage');
  assert.ok(config.service.extensions.includes('file_storage'));
});

test('every pipeline starts with memory_limiter and sends to the exporter', () => {
  const pipelines = config.service.pipelines;
  assert.deepEqual(Object.keys(pipelines).sort(), ['logs', 'metrics', 'traces']);
  for (const [name, p] of Object.entries(pipelines)) {
    assert.equal(p.processors[0], 'memory_limiter', `${name} does not start with memory_limiter`);
    assert.deepEqual(p.exporters, Object.keys(config.exporters), name);
  }
});

test("the metrics pipeline takes the services' OTLP metrics (data-pusher's RED metrics, #590)", () => {
  assert.deepEqual(config.service.pipelines.metrics.receivers, ['otlp']);
  assert.ok(config.exporters['otlp_http/azuremonitor'].metrics_endpoint);
});

test('journald reads only the two MeatGeek units', () => {
  assert.deepEqual(config.receivers.journald.units, ['meatgeek-pusher', 'meatgeek-controller']);
  assert.ok(config.service.pipelines.logs.receivers.includes('journald'));
});
