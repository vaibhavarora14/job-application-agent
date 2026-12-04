import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyEvents, fetchEvents, isExcludedInstall, main, prop, submitBody } from '../submit-quality.mjs';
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
test('reads bare PostHog fields and preserves real values in flagged groups', () => {
  const healthy = classifyEvents([{ distinct_id: 'abcdef123456', telemetrySupplied: true, skillVersion: '3.8.16', ats: 'ashby', durationBucket: '5-30s' }]);
  assert.equal(healthy.flagged, 0);
  const flagged = classifyEvents([{ distinct_id: 'abcdef123456', telemetrySupplied: true, skillVersion: '3.8.16', ats: 'ashby', durationBucket: 'unknown' }]);
  assert.deepEqual([flagged.groups[0].skillVersion, flagged.groups[0].ats], ['3.8.16', 'ashby']);
  assert.equal(classifyEvents([{ distinct_id: 'abcdef123456', properties: { telemetrySupplied: true, skillVersion: '3.8.16', ats: 'ashby', durationBucket: '5-30s' } }]).flagged, 0);
  assert.equal(classifyEvents([{ distinct_id: 'abcdef123456', 'properties.telemetrySupplied': true, 'properties.skillVersion': '3.8.16', 'properties.ats': 'ashby', 'properties.durationBucket': '5-30s' }]).flagged, 0);
  assert.equal(prop({ telemetrySupplied: false, properties: { telemetrySupplied: true } }, 'telemetrySupplied'), false);
});
test('fetchEvents maps qualified and bare result columns to stable property keys', async () => {
  const { events } = await fetchEvents({ apiKey: 'test', fetcher: async () => ({ ok: true, json: async () => ({ columns: ['distinct_id', 'properties.skillVersion', 'telemetrySupplied', 'durationBucket', 'ats'], results: [['abcdef12', '3.8.16', true, '5-30s', 'ashby']] }) }) });
  assert.equal(prop(events[0], 'skillVersion'), '3.8.16');
  assert.equal(prop(events[0], 'telemetrySupplied'), true);
  assert.equal(classifyEvents(events).flagged, 0);
});
test('telemetry false encodings are flagged while true encodings are accepted', () => {
  for (const telemetrySupplied of [false, 'false', 'FALSE', '0']) assert.equal(classifyEvents([{ telemetrySupplied, durationBucket: '5-30s' }]).flagged, 1);
  for (const telemetrySupplied of [true, 'true', 'TRUE', '1']) assert.equal(classifyEvents([{ telemetrySupplied, durationBucket: '5-30s' }]).flagged, 0);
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
