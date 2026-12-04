import test from 'node:test';
import assert from 'node:assert/strict';
import { probeOrigin, REQUESTS, ORIGINS, FORBIDDEN_HOMEPAGE, isBreach, previousConclusion } from '../health-check.mjs';

function fetcherFor({ home = 'COMING SOON Founding reservation · $49 Reserve for $49', statuses = {} } = {}) {
  return async (url, options) => {
    const path = new URL(url).pathname, method = options.method;
    const status = statuses[`${method} ${path}`] ?? (path === '/api/health' ? 200 : path === '/api/founding/intent' ? 410 : path === '/api/webhooks/dodo' ? 401 : path === '/api/payments/webhook' ? 404 : 200);
    return { status, text: async () => path === '/api/health' ? '{"status":"ok"}' : path === '/' ? home : '' };
  };
}
test('health probe passes documented method/path contract and excludes checkout', async () => {
  assert.deepEqual(REQUESTS, [['GET','/api/health'],['POST','/api/founding/intent'],['POST','/api/webhooks/dodo'],['POST','/api/payments/webhook'],['GET','/']]);
  assert.equal(REQUESTS.some(([, path]) => path.includes('/api/checkout')), false);
  const calls = [];
  const result = await probeOrigin(ORIGINS[1], async (url, opts) => { calls.push([opts.method, new URL(url).pathname]); return fetcherFor()(url, opts); });
  assert.equal(result.outcomes.length, 0);
  assert.deepEqual(calls, REQUESTS);
});
test('health probe detects endpoint and forbidden homepage mismatches', async () => {
  const mismatch = await probeOrigin(ORIGINS[1], fetcherFor({ home: 'COMING SOON HOSTED OPEN' , statuses: { 'POST /api/webhooks/dodo': 200 } }));
  assert.ok(mismatch.outcomes.some(x => x.check === 'POST /api/webhooks/dodo'));
  assert.ok(mismatch.outcomes.some(x => x.got === 'forbidden claim matched'));
  assert.equal(FORBIDDEN_HOMEPAGE.length, 2);
});
test('apex 403 health and homepage are accepted with notes', async () => {
  const result = await probeOrigin(ORIGINS[0], fetcherFor({ statuses: { 'GET /api/health': 403, 'GET /': 403 } }));
  assert.equal(result.outcomes.length, 0);
  assert.equal(result.notes.length, 2);
  const other = await probeOrigin(ORIGINS[1], fetcherFor({ statuses: { 'GET /api/health': 403 } }));
  assert.ok(other.outcomes.length);
});
test('breach requires current mismatch and previous failure; prior lookup excludes current and dry dispatch', async () => {
  assert.equal(isBreach({ currentMismatch: true, previousConclusion: 'failure' }), true);
  assert.equal(isBreach({ currentMismatch: false, previousConclusion: 'failure' }), false);
  assert.equal(isBreach({ currentMismatch: true, previousConclusion: 'success' }), false);
  const conclusion = await previousConclusion({ runId: 10, dry: true, runner: () => JSON.stringify([{ databaseId: 10, conclusion: 'failure', event: 'schedule' }, { databaseId: 9, conclusion: 'failure', event: 'workflow_dispatch' }, { databaseId: 8, conclusion: 'success', event: 'schedule' }]) });
  assert.equal(conclusion, 'success');
});
