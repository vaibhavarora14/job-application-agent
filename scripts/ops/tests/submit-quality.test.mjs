import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyEvents, isExcludedInstall, main, submitBody } from '../submit-quality.mjs';
import { fileURLToPath } from 'node:url';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/submit-events.json', import.meta.url)));
test('install exclusions cover distinct id, version, domain and source', () => {
  for (const e of [{ distinct_id: 'myDEVinstall' }, { 'properties.skillVersion': 'dev-build' }, { 'properties.domain': 'localhost' }, { 'properties.installSource': 'internal' }]) assert.equal(isExcludedInstall(e), true);
  assert.equal(isExcludedInstall({ distinct_id: 'normal' }), false);
  assert.equal(isExcludedInstall({ 'properties.installSource': 'npx-latest' }), false);
  assert.equal(isExcludedInstall({ 'properties.installSource': 'npx-test' }), true);
  const flaggedLatest = classifyEvents([{ distinct_id: 'abcdef123456', 'properties.installSource': 'npx-latest', 'properties.telemetrySupplied': false, 'properties.durationBucket': 'unknown', 'properties.skillVersion': '3.8.16', 'properties.ats': 'greenhouse' }]);
  assert.equal(flaggedLatest.excluded, 0);
  assert.equal(flaggedLatest.flagged, 1);
});
test('classifies event counts, buckets, telemetry and group aggregates without full ids', () => {
  const result = classifyEvents(fixture);
  assert.deepEqual({ total: result.total, excluded: result.excluded, logged: result.logged, real: result.real, flagged: result.flagged }, { total: 4, excluded: 1, logged: 1, real: 2, flagged: 2 });
  assert.deepEqual(result.groups.map(x => x.reason).sort(), ['bucket-under-1s','bucket-unknown','telemetry-missing']);
  assert.ok(result.groups.every(x => x.installPrefix.length <= 8));
  assert.doesNotMatch(submitBody(result), /installA123456789|normal-install-1/);
});
test('missing PostHog key skips cleanly', async () => {
  const old = process.env.POSTHOG_PERSONAL_API_KEY;
  delete process.env.POSTHOG_PERSONAL_API_KEY;
  let output = ''; const orig = console.log; console.log = value => { output += value; };
  try { assert.equal(await main([], { apiKey: '' }), 0); } finally { console.log = orig; if (old) process.env.POSTHOG_PERSONAL_API_KEY = old; }
  assert.match(output, /SKIPPED: POSTHOG_PERSONAL_API_KEY not configured/);
});
test('events-file dry run exercises fixture without a network request', async () => {
  assert.equal(await main(['--dry-run', '--events-file', fileURLToPath(new URL('./fixtures/submit-events.json', import.meta.url))], { fetcher: () => { throw new Error('network used'); } }), 0);
});
