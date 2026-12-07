import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { SKILL_VERSION as telemetryVersion } from '../scripts/telemetry-client.mjs';
import { SKILL_VERSION } from '../scripts/version.mjs';

test('the packaged skill and telemetry report the npm package version', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(SKILL_VERSION, manifest.version);
  assert.equal(telemetryVersion, manifest.version);
});

test('plugin manifests match the npm package version', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  const pluginPaths = [
    '../../plugins/job-application-agent/plugin.json',
    '../../plugins/job-application-agent/.claude-plugin/plugin.json',
    '../../plugins/job-application-agent/.cursor-plugin/plugin.json',
  ];
  for (const pluginPath of pluginPaths) {
    const plugin = JSON.parse(await readFile(new URL(pluginPath, import.meta.url), 'utf8'));
    assert.equal(plugin.name, manifest.name, pluginPath);
    assert.equal(plugin.version, manifest.version, pluginPath);
  }
});
