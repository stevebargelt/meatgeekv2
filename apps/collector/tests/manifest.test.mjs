// The OCB manifest builds exactly the seven components #433 decision 4 names, all at one pinned version that is at
// least 0.148, the same version build.sh installs the builder at. Run: node --test apps/collector/tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const here = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const manifest = yaml.load(readFileSync(here('manifest.yaml'), 'utf8'));
const buildScript = readFileSync(here('build.sh'), 'utf8');

const modulesOf = (kind) => (manifest[kind] ?? []).map((c) => c.import ?? c.gomod.split(' ')[0]);
const versionOf = (component) => component.gomod.split(' ')[1];
const COMPONENT_KINDS = ['receivers', 'processors', 'exporters', 'extensions', 'connectors'];

test('builds exactly the seven components and nothing else', () => {
  const core = 'go.opentelemetry.io/collector';
  const contrib = 'github.com/open-telemetry/opentelemetry-collector-contrib';
  assert.deepEqual(
    Object.fromEntries(COMPONENT_KINDS.map((k) => [k, modulesOf(k).sort()])),
    {
      receivers: [
        `${contrib}/receiver/journaldreceiver`,
        `${core}/receiver/otlpreceiver`,
      ],
      processors: [`${core}/processor/batchprocessor`, `${core}/processor/memorylimiterprocessor`],
      exporters: [`${core}/exporter/otlphttpexporter`],
      extensions: [`${contrib}/extension/azureauthextension`, `${contrib}/extension/storage/filestorage`],
      connectors: [],
    },
  );
});

test('every component, the distribution and the builder share one version, at least 0.148', () => {
  const builder = buildScript.match(/^BUILDER_VERSION=(\S+)$/m)?.[1];
  assert.ok(builder, 'build.sh sets BUILDER_VERSION');
  const [major, minor] = builder.split('.').map(Number);
  assert.ok(major > 0 || minor >= 148, `collector ${builder} is older than 0.148`);

  assert.equal(manifest.dist.version, builder);
  const versions = COMPONENT_KINDS.flatMap((k) => (manifest[k] ?? []).map(versionOf));
  assert.deepEqual([...new Set(versions)], [`v${builder}`]);
});
