import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import worker, { resetStreamPageCache, sha256Hex } from '../src/worker.mjs';
import { createMemoryD1, hasNodeSqlite } from './d1-mock.mjs';
import { createMemoryR2 } from './r2-mock.mjs';

const TOKEN_A = 'mac-client-token-with-sufficient-length-aaaa';
const TOKEN_B = 'vps-client-token-with-sufficient-length-bbbb';
const sqliteTest = hasNodeSqlite ? test : test.skip;

async function setup() {
  const schema = await readFile(new URL('../migrations/0001_private_state.sql', import.meta.url), 'utf8');
  const DB = createMemoryD1(schema);
  await DB.exec(await readFile(new URL('../migrations/0004_stream_stats_and_read_indexes.sql', import.meta.url), 'utf8'));
  const now = new Date().toISOString();
  await DB.prepare('INSERT INTO clients (client_id, name, token_hash, created_at) VALUES (?, ?, ?, ?)')
    .bind('client-mac', 'Mac Codex', sha256Hex(TOKEN_A), now).run();
  await DB.prepare('INSERT INTO clients (client_id, name, token_hash, created_at) VALUES (?, ?, ?, ?)')
    .bind('client-vps', 'VPS Codex', sha256Hex(TOKEN_B), now).run();
  return { DB, STATE: createMemoryR2(), STATE_TOKEN: 'legacy-token', STATE_ADMIN_TOKEN: 'admin-token-with-sufficient-length-aaaa', LEGACY_WRITES_DISABLED: '1' };
}

function request(path, { method = 'GET', token = TOKEN_A, body, headers = {} } = {}) {
  const next = { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) };
  if (body !== undefined && !next['content-type']) next['content-type'] = 'application/json';
  const requestBody = body === undefined ? undefined : typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body);
  return new Request(`https://state.example.com${path}`, { method, headers: next, body: requestBody });
}

sqliteTest('v2 authenticates separate revocable clients without exposing hashes', async () => {
  const env = await setup();
  const response = await worker.fetch(request('/v2/status', { token: TOKEN_B }), env);
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.equal(status.client.id, 'client-vps');
  assert.equal(JSON.stringify(status).includes('token_hash'), false);

  await env.DB.prepare('UPDATE clients SET revoked_at = ? WHERE client_id = ?').bind(new Date().toISOString(), 'client-vps').run();
  assert.equal((await worker.fetch(request('/v2/status', { token: TOKEN_B }), env)).status, 401);
});

sqliteTest('health check is public and exposes no private state', async () => {
  const env = await setup();
  const response = await worker.fetch(request('/healthz', { token: null }), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});

sqliteTest('documents use revisions and reject stale updates', async () => {
  const env = await setup();
  const first = await worker.fetch(request('/v2/documents/profile', { method: 'PUT', body: { value: { name: 'Ada' } }, headers: { 'if-match': '0' } }), env);
  assert.equal(first.status, 201);
  assert.equal((await first.json()).revision, 1);
  const stale = await worker.fetch(request('/v2/documents/profile', { method: 'PUT', body: { value: { name: 'Grace' } }, headers: { 'if-match': '0' } }), env);
  assert.equal(stale.status, 409);
  const get = await worker.fetch(request('/v2/documents/profile', { token: TOKEN_B }), env);
  assert.deepEqual((await get.json()).value, { name: 'Ada' });
});

sqliteTest('record appends are idempotent and visible across clients', async () => {
  const env = await setup();
  const payload = { recordKey: 'app-1', idempotencyKey: 'migration:app-1', occurredAt: '2026-01-01T00:00:00.000Z', value: { id: 'app-1', company: 'Example' }, provenance: 'mac-migration' };
  const first = await worker.fetch(request('/v2/streams/applications', { method: 'POST', body: payload }), env);
  assert.equal(first.status, 201);
  const retry = await worker.fetch(request('/v2/streams/applications', { method: 'POST', body: payload }), env);
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).duplicate, true);
  const list = await worker.fetch(request('/v2/streams/applications', { token: TOKEN_B }), env);
  const body = await list.json();
  assert.equal(body.records.length, 1);
  assert.deepEqual(body.records[0].value, payload.value);
});

sqliteTest('discovery review records are private and visible across trusted clients', async () => {
  const env = await setup();
  const value = { type: 'lead-reviewed', roundId: 'round-1', leadId: 'lead-1', disposition: 'closed-or-stale' };
  const payload = { recordKey: 'round-1:lead-1', idempotencyKey: 'discovery:round-1:lead-1', occurredAt: '2026-01-01T00:00:00.000Z', value };
  assert.equal((await worker.fetch(request('/v2/streams/discovery', { method: 'POST', body: payload }), env)).status, 201);
  const list = await worker.fetch(request('/v2/streams/discovery', { token: TOKEN_B }), env);
  assert.deepEqual((await list.json()).records[0].value, value);
});

sqliteTest('owner corrections preserve bad rows while removing them from reads and counts', async () => {
  resetStreamPageCache();
  const env = await setup();
  const payload = { recordKey: 'fixture-1', idempotencyKey: 'fixture-1', occurredAt: '2026-01-01T00:00:00.000Z', value: { id: 'fixture-1', company: 'Synthetic Fixture' } };
  const appended = await worker.fetch(request('/v2/streams/applications', { method: 'POST', body: payload }), env);
  const sequence = (await appended.json()).sequence;

  const corrected = await worker.fetch(request('/v2/admin/record-corrections', { method: 'POST', token: 'admin-token-with-sufficient-length-aaaa', body: { records: [{ sequence, reason: 'test-fixture' }] } }), env);
  assert.equal(corrected.status, 201);
  assert.deepEqual(await corrected.json(), { attempted: 1, inserted: 1, duplicates: 0 });

  const list = await worker.fetch(request('/v2/streams/applications', { token: TOKEN_B }), env);
  assert.equal((await list.json()).records.length, 0);
  const status = await worker.fetch(request('/v2/status'), env);
  assert.equal((await status.json()).streams.some((row) => row.stream === 'applications'), false);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS count FROM records WHERE sequence = ?').bind(sequence).first()).count, 1);
  assert.equal((await env.DB.prepare('SELECT reason FROM record_corrections WHERE record_sequence = ?').bind(sequence).first()).reason, 'test-fixture');
  const stats = await env.DB.prepare("SELECT row_count FROM stream_stats WHERE stream = 'applications'").first();
  assert.equal(stats.row_count, 0);
});

sqliteTest('stream page cache is versioned by counters and corrections invalidate cached pages', async () => {
  resetStreamPageCache();
  const env = await setup();
  const payload = { recordKey: 'cached-1', idempotencyKey: 'cached-1', occurredAt: '2026-01-01T00:00:00.000Z', value: { id: 'cached-1' } };
  const appended = await worker.fetch(request('/v2/streams/applications', { method: 'POST', body: payload }), env);
  const sequence = (await appended.json()).sequence;
  const queries = [];
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => { queries.push(sql); return prepare(sql); };
  const first = await worker.fetch(request('/v2/streams/applications?after=0&limit=20'), env);
  assert.equal((await first.json()).records.length, 1);
  queries.length = 0;
  const second = await worker.fetch(request('/v2/streams/applications?after=0&limit=20', { token: TOKEN_B }), env);
  assert.equal((await second.json()).records.length, 1);
  assert.equal(queries.some(sql => /FROM records\s+r/i.test(sql)), false);
  assert.ok(queries.some(sql => /FROM stream_stats/.test(sql)));
  const corrected = await worker.fetch(request('/v2/admin/record-corrections', { method: 'POST', token: 'admin-token-with-sufficient-length-aaaa', body: { records: [{ sequence, reason: 'test-fixture' }] } }), env);
  assert.equal(corrected.status, 201);
  const afterCorrection = await worker.fetch(request('/v2/streams/applications?after=0&limit=20'), env);
  assert.equal((await afterCorrection.json()).records.length, 0);
});

sqliteTest('stream listing seeks records_stream_sequence and status reads only persisted stream counters', async () => {
  const env = await setup();
  const priorPlan = JSON.stringify(env.DB.database.prepare(`EXPLAIN QUERY PLAN
    SELECT sequence FROM records WHERE stream = ? AND record_key = ? AND sequence < ?`).all('applications', 'same-key', 100));
  assert.match(priorPlan, /records_stream_key/);
  const plan = JSON.stringify(env.DB.database.prepare(`EXPLAIN QUERY PLAN
    SELECT r.sequence, r.record_key
    FROM records r
    WHERE r.stream = ? AND r.sequence > ?
      AND NOT EXISTS (SELECT 1 FROM record_corrections c WHERE c.record_sequence = r.sequence)
    ORDER BY r.sequence ASC LIMIT ?`).all('applications', 100, 1000));
  assert.match(plan, /records_stream_sequence/);

  const statements = [];
  const originalPrepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => { statements.push(sql); return originalPrepare(sql); };
  const listed = await worker.fetch(request('/v2/streams/applications?after=100&limit=3'), env);
  assert.equal(listed.status, 200);
  assert.ok(statements.some(sql => /NOT EXISTS\s*\(SELECT 1 FROM record_corrections/i.test(sql)));
  statements.length = 0;
  const response = await worker.fetch(request('/v2/status'), env);
  assert.equal(response.status, 200);
  assert.ok(statements.some(sql => /FROM stream_stats/.test(sql)));
  assert.ok(statements.every(sql => !/FROM records\b/i.test(sql)));
  assert.ok((await response.json()).streams.length <= 8);
});

sqliteTest('batch record import is bounded and idempotent', async () => {
  const env = await setup();
  const records = [1, 2].map((number) => ({ recordKey: `app-${number}`, idempotencyKey: `batch-${number}`, occurredAt: '2026-01-01T00:00:00.000Z', value: { id: `app-${number}` }, provenance: 'cutover' }));
  const first = await worker.fetch(request('/v2/streams/applications/batch', { method: 'POST', body: { records } }), env);
  assert.equal(first.status, 201);
  assert.deepEqual(await first.json(), { stream: 'applications', attempted: 2, inserted: 2, duplicates: 0 });
  const retry = await worker.fetch(request('/v2/streams/applications/batch', { method: 'POST', body: { records } }), env);
  assert.equal((await retry.json()).duplicates, 2);
});

sqliteTest('one application lease excludes other clients and expires safely', async () => {
  const env = await setup();
  const acquired = await worker.fetch(request('/v2/leases/application-run', { method: 'POST', body: { action: 'acquire' } }), env);
  assert.equal(acquired.status, 201);
  const lease = await acquired.json();
  const denied = await worker.fetch(request('/v2/leases/application-run', { method: 'POST', token: TOKEN_B, body: { action: 'acquire' } }), env);
  assert.equal(denied.status, 409);
  const renewed = await worker.fetch(request('/v2/leases/application-run', { method: 'POST', body: { action: 'renew', leaseId: lease.leaseId } }), env);
  assert.equal(renewed.status, 200);
  assert.ok(Date.parse((await renewed.json()).expiresAt) > Date.now());
});

sqliteTest('resume is stored privately in R2 and verified by checksum', async () => {
  const env = await setup();
  const bytes = Buffer.from('%PDF-1.7\nsynthetic-test-pdf-content');
  const put = await worker.fetch(request('/v2/files/resume.pdf', { method: 'PUT', body: bytes, headers: { 'content-type': 'application/pdf', 'if-match': '0', 'x-content-sha256': sha256Hex(bytes) } }), env);
  assert.equal(put.status, 201);
  const get = await worker.fetch(request('/v2/files/resume.pdf', { token: TOKEN_B }), env);
  assert.equal(get.status, 200);
  assert.equal(Buffer.from(await get.arrayBuffer()).equals(bytes), true);
  assert.equal(get.headers.get('x-sha256'), sha256Hex(bytes));
});

sqliteTest('resume storage works through the existing Workers KV fallback', async () => {
  const env = await setup();
  delete env.STATE;
  const entries = new Map();
  env.STATE_KV = {
    async getWithMetadata(key, type) {
      const found = entries.get(key);
      if (!found) return { value: null, metadata: null };
      return { value: type === 'arrayBuffer' ? found.bytes.buffer.slice(found.bytes.byteOffset, found.bytes.byteOffset + found.bytes.byteLength) : new TextDecoder().decode(found.bytes), metadata: found.metadata };
    },
    async put(key, value, options = {}) {
      const bytes = value instanceof Uint8Array ? value.slice() : new Uint8Array(value);
      entries.set(key, { bytes, metadata: options.metadata ?? {} });
    },
    async delete(key) { entries.delete(key); },
  };
  const bytes = Buffer.from('%PDF-1.7\nsynthetic-kv-pdf-content');
  const put = await worker.fetch(request('/v2/files/resume.pdf', { method: 'PUT', body: bytes, headers: { 'content-type': 'application/pdf', 'if-match': '0', 'x-content-sha256': sha256Hex(bytes) } }), env);
  assert.equal(put.status, 201);
  const get = await worker.fetch(request('/v2/files/resume.pdf', { token: TOKEN_B }), env);
  assert.equal(Buffer.from(await get.arrayBuffer()).equals(bytes), true);
  assert.equal(get.headers.get('x-sha256'), sha256Hex(bytes));
});

sqliteTest('legacy reads remain available but whole-ledger writes are disabled', async () => {
  const env = await setup();
  const legacyRead = await worker.fetch(request('/v1/manifest', { token: 'legacy-token' }), env);
  assert.equal(legacyRead.status, 200);
  const legacyWrite = await worker.fetch(request('/v1/ledgers/applications.ndjson', { method: 'POST', token: 'legacy-token', body: { lines: ['{"id":"a1"}'] } }), env);
  assert.equal(legacyWrite.status, 410);
});

sqliteTest('forbidden credential-like fields are rejected from structured storage', async () => {
  const env = await setup();
  const response = await worker.fetch(request('/v2/streams/attention', { method: 'POST', body: { recordKey: 'x', idempotencyKey: 'x', value: { password: 'do-not-store' } } }), env);
  assert.equal(response.status, 400);
});

sqliteTest('submission intent requires the lease and confirmation atomically records application and round', async () => {
  const env = await setup();
  const lease = await (await worker.fetch(request('/v2/leases/application-run', { method: 'POST', body: { action: 'acquire' } }), env)).json();
  const preparedResponse = await worker.fetch(request('/v2/intents', { method: 'POST', body: { applicationId: 'app-2', roundId: 'round-1', canonicalUrl: 'https://jobs.example/app-2', leaseId: lease.leaseId } }), env);
  assert.equal(preparedResponse.status, 201);
  const prepared = await preparedResponse.json();
  const uncertain = await worker.fetch(request(`/v2/intents/${prepared.intentId}/sent-unverified`, { method: 'POST', body: { leaseId: lease.leaseId } }), env);
  assert.equal((await uncertain.json()).requiresVerification, true);

  const confirmation = await worker.fetch(request(`/v2/intents/${prepared.intentId}/confirm`, { method: 'POST', body: { leaseId: lease.leaseId, application: { id: 'app-2', roundId: 'round-1', submittedAt: '2026-01-02T00:00:00.000Z' } } }), env);
  assert.equal(confirmation.status, 200);
  const applications = await (await worker.fetch(request('/v2/streams/applications'), env)).json();
  const rounds = await (await worker.fetch(request('/v2/streams/rounds'), env)).json();
  assert.equal(applications.records.length, 1);
  assert.equal(rounds.records.length, 1);
  assert.equal(rounds.records[0].value.applicationId, 'app-2');
});

sqliteTest('intent is rejected without a live lease and an uncertain intent prevents retry', async () => {
  const env = await setup();
  assert.equal((await worker.fetch(request('/v2/intents', { method: 'POST', body: { applicationId: 'app-3', canonicalUrl: 'https://jobs.example/app-3', leaseId: 'missing' } }), env)).status, 409);
  const lease = await (await worker.fetch(request('/v2/leases/application-run', { method: 'POST', body: { action: 'acquire' } }), env)).json();
  const intent = await (await worker.fetch(request('/v2/intents', { method: 'POST', body: { applicationId: 'app-3', canonicalUrl: 'https://jobs.example/app-3', leaseId: lease.leaseId } }), env)).json();
  await worker.fetch(request(`/v2/intents/${intent.intentId}/sent-unverified`, { method: 'POST', body: { leaseId: lease.leaseId } }), env);
  const retry = await worker.fetch(request('/v2/intents', { method: 'POST', body: { applicationId: 'app-3', canonicalUrl: 'https://jobs.example/app-3', leaseId: lease.leaseId } }), env);
  assert.equal(retry.status, 409);
  assert.match((await retry.json()).error, /sent-unverified/);
});
