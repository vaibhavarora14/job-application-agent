import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import worker, { resetStreamValuesMemo, sha256Hex } from '../src/worker.mjs';
import { deliveryProjection } from '../../job-application-agent/scripts/application-accounting.mjs';
import { createMemoryD1, hasNodeSqlite } from './d1-mock.mjs';
import { createMemoryR2 } from './r2-mock.mjs';

const TOKEN_A = 'accounting-mac-token-with-sufficient-length-aaaa';
const TOKEN_B = 'accounting-vps-token-with-sufficient-length-bbbb';
const sqliteTest = hasNodeSqlite ? test : test.skip;
const canonicalUrl = 'https://jobs.example.com/app';

async function setup({ streamStats = true } = {}) {
  const schema = await readFile(new URL('../migrations/0001_private_state.sql', import.meta.url), 'utf8');
  const DB = createMemoryD1(schema);
  if (streamStats) await DB.exec(await readFile(new URL('../migrations/0004_stream_stats_and_read_indexes.sql', import.meta.url), 'utf8'));
  const now = new Date().toISOString();
  for (const [id, token] of [['client-mac', TOKEN_A], ['client-vps', TOKEN_B]]) {
    await DB.prepare('INSERT INTO clients (client_id, name, token_hash, created_at) VALUES (?, ?, ?, ?)')
      .bind(id, id, sha256Hex(token), now).run();
  }
  return { DB, STATE: createMemoryR2(), STATE_TOKEN: 'legacy-token' };
}

function request(path, { method = 'GET', token = TOKEN_A, body } = {}) {
  return new Request(`https://state.example.com${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function failure(overrides = {}) {
  return { version: 1, id: 'failure-event', applicationId: 'app', attemptId: 'initial:app', type: 'delivery-failed', occurredAt: new Date().toISOString(), evidenceType: 'final-delivery-failure', evidence: 'Synthetic final recipient failure matched to original email.', ...overrides };
}

function envelope(value) {
  return { recordKey: value.id, idempotencyKey: value.id, occurredAt: value.occurredAt ?? value.observedAt ?? new Date().toISOString(), value };
}

async function seedRecord(env, stream, value) {
  const now = new Date().toISOString();
  await env.DB.prepare('INSERT INTO records (stream, record_key, idempotency_key, payload_json, occurred_at, received_at, client_id, provenance) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(stream, value.id, value.id, JSON.stringify(value), now, now, 'client-mac', 'synthetic-test').run();
}

async function seedApplication(env, { failed = true, source = 'email' } = {}) {
  await seedRecord(env, 'applications', { id: 'app', source, company: 'Example', role: 'Engineer', url: canonicalUrl, status: 'submitted', submittedAt: new Date().toISOString() });
  if (failed) await seedRecord(env, 'delivery', failure());
}

async function acquireLease(env) {
  const response = await worker.fetch(request('/v2/leases/application-run', { method: 'POST', body: { action: 'acquire' } }), env);
  assert.equal(response.status, 201);
  return (await response.json()).leaseId;
}

async function prepareRetry(env, leaseId) {
  return worker.fetch(request('/v2/intents', { method: 'POST', body: { applicationId: 'app', canonicalUrl, leaseId, retry: true } }), env);
}

function retryEvent(intentId) {
  const now = new Date().toISOString();
  return { version: 1, id: 'retry-event', applicationId: 'app', attemptId: intentId, type: 'retry-confirmed', channel: 'browser', url: canonicalUrl, channelVerifiedAt: now, approval: 'STANDING AUTHORIZATION', evidenceType: 'browser-confirmation', evidence: 'Synthetic visible confirmation', occurredAt: now };
}

sqliteTest('accounting backend advertises its shared protocol capability', async () => {
  const env = await setup();
  const status = await (await worker.fetch(request('/v2/status'), env)).json();
  assert.ok(status.capabilities?.includes('application-accounting-v1'));
});

sqliteTest('delivery records are validated, idempotent, and visible across trusted clients', async () => {
  const env = await setup();
  await seedApplication(env, { failed: false });
  const invalid = await worker.fetch(request('/v2/streams/delivery', { method: 'POST', body: envelope(failure({ evidenceType: 'guessed-bounce' })) }), env);
  assert.equal(invalid.status, 400);
  const value = failure();
  const first = await worker.fetch(request('/v2/streams/delivery', { method: 'POST', body: envelope(value) }), env);
  assert.equal(first.status, 201);
  const replay = await worker.fetch(request('/v2/streams/delivery', { method: 'POST', body: envelope(value) }), env);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).duplicate, true);
  const list = await (await worker.fetch(request('/v2/streams/delivery', { token: TOKEN_B }), env)).json();
  assert.equal(list.records.length, 1);
  assert.equal(list.records[0].value.evidence, value.evidence);
});

sqliteTest('orphan delivery evidence is rejected without recording a dangling application or attempt', async () => {
  const env = await setup();
  const absentApplication = await worker.fetch(request('/v2/streams/delivery', { method: 'POST', body: envelope(failure()) }), env);
  assert.equal(absentApplication.status, 400);
  await seedApplication(env, { failed: false });
  const absentAttempt = await worker.fetch(request('/v2/streams/delivery', { method: 'POST', body: envelope(failure({ attemptId: 'unknown-attempt' })) }), env);
  assert.equal(absentAttempt.status, 400);
  const list = await (await worker.fetch(request('/v2/streams/delivery'), env)).json();
  assert.equal(list.records.length, 0);
});

sqliteTest('delivery batch validation rejects invalid schema without partially appending evidence', async () => {
  const env = await setup();
  await seedApplication(env, { failed: false });
  const records = [envelope(failure()), envelope(failure({ id: 'invalid-failure', evidenceType: 'guessed-bounce' }))];
  const response = await worker.fetch(request('/v2/streams/delivery/batch', { method: 'POST', body: { records } }), env);
  assert.equal(response.status, 400);
  const list = await (await worker.fetch(request('/v2/streams/delivery'), env)).json();
  assert.equal(list.records.length, 0);
});

sqliteTest('versioned discovery validates dispositions while preserving unfamiliar legacy records', async () => {
  const env = await setup();
  const legacy = { id: 'legacy-lead', type: 'lead-reviewed', roundId: 'old-round', leadId: 'lead-1', disposition: 'closed-or-stale' };
  const saved = await worker.fetch(request('/v2/streams/discovery', { method: 'POST', body: envelope(legacy) }), env);
  assert.equal(saved.status, 201);
  const invalid = { version: 1, type: 'lead-reviewed', id: 'invalid-lead', roundId: 'round-1', sourceId: 'direct', url: canonicalUrl, company: 'Example', role: 'Engineer', disposition: 'invented-disposition', observedAt: new Date().toISOString(), evidence: 'Synthetic assessment' };
  const denied = await worker.fetch(request('/v2/streams/discovery', { method: 'POST', body: envelope(invalid) }), env);
  assert.equal(denied.status, 400);
  const list = await (await worker.fetch(request('/v2/streams/discovery', { token: TOKEN_B }), env)).json();
  assert.deepEqual(list.records.map(row => row.value), [legacy]);
});

sqliteTest('recovery intent requires a live lease and excludes a different client', async () => {
  const env = await setup();
  await seedApplication(env);
  assert.equal((await prepareRetry(env, 'missing')).status, 409);
  const leaseId = await acquireLease(env);
  const foreign = await worker.fetch(request('/v2/intents', { method: 'POST', token: TOKEN_B, body: { applicationId: 'app', canonicalUrl, leaseId, retry: true } }), env);
  assert.equal(foreign.status, 409);
});

sqliteTest('recovery is denied until every original attempt has a verified final delivery failure', async () => {
  const env = await setup();
  await seedApplication(env, { failed: false });
  const leaseId = await acquireLease(env);
  assert.equal((await prepareRetry(env, leaseId)).status, 409);
  await seedRecord(env, 'delivery', failure());
  assert.equal((await prepareRetry(env, leaseId)).status, 201);
});

sqliteTest('browser notification failure and conflicting evidence never authorize recovery', async () => {
  for (const source of ['ashby', 'email']) {
    const env = await setup();
    await seedApplication(env, { source });
    if (source === 'email') await seedRecord(env, 'delivery', failure({ id: 'receipt-event', type: 'receipt-confirmed', evidenceType: 'employer-acknowledgement' }));
    const leaseId = await acquireLease(env);
    assert.equal((await prepareRetry(env, leaseId)).status, 409, source);
  }
});

sqliteTest('prepared and sent-unverified recovery intents block another recovery transmission', async () => {
  const env = await setup();
  await seedApplication(env);
  const leaseId = await acquireLease(env);
  const prepared = await prepareRetry(env, leaseId);
  assert.equal(prepared.status, 201);
  const { intentId } = await prepared.json();
  assert.equal((await prepareRetry(env, leaseId)).status, 409);
  const uncertain = await worker.fetch(request(`/v2/intents/${intentId}/sent-unverified`, { method: 'POST', body: { leaseId } }), env);
  assert.equal(uncertain.status, 200);
  assert.equal((await prepareRetry(env, leaseId)).status, 409);
});

sqliteTest('simultaneous recovery preparation creates exactly one live intent', async () => {
  const env = await setup();
  await seedApplication(env);
  const leaseId = await acquireLease(env);
  const responses = await Promise.all([prepareRetry(env, leaseId), prepareRetry(env, leaseId)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
  const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM application_intents WHERE application_id = ? AND status IN ('prepared', 'sent-unverified')").bind('app').first();
  assert.equal(count.count, 1);
});

sqliteTest('concurrent confirmations with different evidence IDs create only one retry attempt', async () => {
  const env = await setup();
  await seedApplication(env);
  const leaseId = await acquireLease(env);
  const prepared = await prepareRetry(env, leaseId);
  assert.equal(prepared.status, 201);
  const { intentId } = await prepared.json();
  const event = retryEvent(intentId);
  const responses = await Promise.all(['retry-event-a', 'retry-event-b'].map(id => worker.fetch(request(`/v2/intents/${intentId}/confirm`, {
    method: 'POST', body: { leaseId, delivery: { ...event, id } },
  }), env)));
  assert.ok(responses.some(response => response.status === 200));
  assert.ok(responses.every(response => [200, 409].includes(response.status)));
  const applications = await (await worker.fetch(request('/v2/streams/applications'), env)).json();
  const deliveries = await (await worker.fetch(request('/v2/streams/delivery'), env)).json();
  assert.equal(applications.records.length, 1);
  assert.equal(deliveries.records.filter(row => row.value.type === 'retry-confirmed').length, 1);
});

sqliteTest('confirmed recovery appends one retry attempt and preserves a single application', async () => {
  const env = await setup();
  await seedApplication(env);
  const leaseId = await acquireLease(env);
  const prepared = await prepareRetry(env, leaseId);
  assert.equal(prepared.status, 201);
  const { intentId } = await prepared.json();
  const body = { leaseId, delivery: retryEvent(intentId) };
  const confirmation = await worker.fetch(request(`/v2/intents/${intentId}/confirm`, { method: 'POST', body }), env);
  assert.equal(confirmation.status, 200);
  const replay = await worker.fetch(request(`/v2/intents/${intentId}/confirm`, { method: 'POST', body }), env);
  assert.equal(replay.status, 200);
  const applications = await (await worker.fetch(request('/v2/streams/applications', { token: TOKEN_B }), env)).json();
  const deliveries = await (await worker.fetch(request('/v2/streams/delivery', { token: TOKEN_B }), env)).json();
  assert.equal(applications.records.length, 1);
  const events = deliveries.records.map(row => row.value);
  assert.equal(events.filter(event => event.type === 'retry-confirmed').length, 1);
  const projected = deliveryProjection(applications.records.map(row => row.value), events);
  assert.equal(projected.effectiveSubmissionCount, 1);
  assert.equal(projected.applications[0].attempts.length, 2);
  assert.equal((await prepareRetry(env, leaseId)).status, 409);
});

sqliteTest('lease expiry blocks both recovery preparation and confirmation', async () => {
  const env = await setup();
  await seedApplication(env);
  const leaseId = await acquireLease(env);
  const prepared = await prepareRetry(env, leaseId);
  assert.equal(prepared.status, 201);
  const { intentId } = await prepared.json();
  await env.DB.prepare("UPDATE leases SET expires_at = ? WHERE name = 'application-run'").bind('2020-01-01T00:00:00.000Z').run();
  assert.equal((await prepareRetry(env, leaseId)).status, 409);
  const confirmation = await worker.fetch(request(`/v2/intents/${intentId}/confirm`, { method: 'POST', body: { leaseId, delivery: retryEvent(intentId) } }), env);
  assert.equal(confirmation.status, 409);
});

for (const observation of ['receipt', 'correction']) {
  sqliteTest(`already transmitted recovery remains recordable after a late original-attempt ${observation}`, async () => {
    const env = await setup();
    await seedApplication(env);
    const leaseId = await acquireLease(env);
    const prepared = await prepareRetry(env, leaseId);
    assert.equal(prepared.status, 201);
    const { intentId } = await prepared.json();
    const transmission = retryEvent(intentId);
    const sent = await worker.fetch(request(`/v2/intents/${intentId}/sent-unverified`, { method: 'POST', body: { leaseId } }), env);
    assert.equal(sent.status, 200);
    const lateEvidence = failure({
      id: `late-${observation}`,
      type: observation === 'receipt' ? 'receipt-confirmed' : 'correction',
      evidenceType: 'employer-acknowledgement',
      evidence: 'Synthetic employer acknowledgement arrived after replacement transmission.',
      ...(observation === 'correction' ? { supersedes: 'failure-event', status: 'receipt-confirmed' } : {}),
    });
    const received = await worker.fetch(request('/v2/streams/delivery', { method: 'POST', token: TOKEN_B, body: envelope(lateEvidence) }), env);
    assert.equal(received.status, 201);

    const confirmed = await worker.fetch(request(`/v2/intents/${intentId}/confirm`, { method: 'POST', body: { leaseId, delivery: transmission } }), env);
    assert.equal(confirmed.status, 200);
    const applications = await (await worker.fetch(request('/v2/streams/applications'), env)).json();
    const deliveries = await (await worker.fetch(request('/v2/streams/delivery'), env)).json();
    assert.equal(applications.records.length, 1);
    assert.equal(deliveries.records.filter(row => row.value.type === 'retry-confirmed' && row.value.attemptId === intentId).length, 1);
    assert.equal((await env.DB.prepare('SELECT status FROM application_intents WHERE intent_id = ?').bind(intentId).first()).status, 'confirmed');
  });
}

sqliteTest('automatic startup recovery accepts validated historical retries through batch reconciliation', async () => {
  const env = await setup();
  await seedApplication(env, { failed: false });
  const historicalRetry = retryEvent('historical-recovery-attempt');
  const records = [failure(), historicalRetry].map(value => ({ ...envelope(value), provenance: 'automatic-recovery' }));
  const imported = await worker.fetch(request('/v2/streams/delivery/batch', { method: 'POST', body: { records } }), env);
  assert.equal(imported.status, 201);
  const replayed = await worker.fetch(request('/v2/streams/delivery/batch', { method: 'POST', body: { records } }), env);
  assert.equal(replayed.status, 200);
  const deliveries = await (await worker.fetch(request('/v2/streams/delivery'), env)).json();
  assert.equal(deliveries.records.length, 2);
  assert.ok(deliveries.records.every(row => row.provenance === 'automatic-recovery'));
  const applications = await (await worker.fetch(request('/v2/streams/applications'), env)).json();
  assert.equal(applications.records.length, 1);
  assert.equal(deliveryProjection(applications.records.map(row => row.value), deliveries.records.map(row => row.value)).effectiveSubmissionCount, 1);
});

for (const stream of ['delivery', 'discovery']) {
  sqliteTest(`concurrent ${stream} batches cannot both accept different payloads for the same event ID`, async () => {
    const env = await setup();
    await seedApplication(env, { failed: false });
    const first = stream === 'delivery'
      ? failure()
      : { version: 1, type: 'lead-reviewed', id: 'shared-lead-event', roundId: 'round-1', sourceId: 'direct', url: canonicalUrl, company: 'Example', role: 'Engineer', disposition: 'qualified', observedAt: new Date().toISOString(), evidence: 'Synthetic initial candidate assessment.' };
    const competing = { ...first, evidence: 'Synthetic different observation using the same event ID.' };
    const requests = [first, competing].map((value, index) => request(`/v2/streams/${stream}/batch`, {
      method: 'POST', token: index === 0 ? TOKEN_A : TOKEN_B, body: { records: [envelope(value)] },
    }));
    const responses = await Promise.all(requests.map(input => worker.fetch(input, env)));
    assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
    const stored = await (await worker.fetch(request(`/v2/streams/${stream}`), env)).json();
    assert.equal(stored.records.length, 1);
    const successfulIndex = responses.findIndex(response => response.status === 201);
    assert.equal(stored.records[0].value.id, first.id);
    assert.equal(stored.records[0].value.evidence, [first, competing][successfulIndex].evidence);
  });
}

// hosted#73: whole-stream reads are memoised per isolate, keyed by stream_stats.
const FULL_STREAM_READ = /SELECT r\.sequence, r\.payload_json FROM records r WHERE r\.stream = \?/;

function countFullStreamReads(env, onRead = () => {}) {
  const reads = [];
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql) => {
    const statement = prepare(sql);
    if (!FULL_STREAM_READ.test(sql)) return statement;
    const bind = statement.bind.bind(statement);
    statement.bind = (...values) => { reads.push(values[0]); onRead(values[0]); return bind(...values); };
    return statement;
  };
  return reads;
}

sqliteTest('accounting validation reuses unchanged whole-stream reads instead of re-reading D1', async () => {
  const env = await setup();
  await seedApplication(env, { failed: false });
  const reads = countFullStreamReads(env);
  const orphan = (id) => worker.fetch(request('/v2/streams/delivery', { method: 'POST', body: envelope(failure({ id, attemptId: 'unknown-attempt' })) }), env);
  assert.equal((await orphan('orphan-1')).status, 400);
  assert.deepEqual(reads.sort(), ['applications', 'delivery']);
  reads.length = 0;
  assert.equal((await orphan('orphan-2')).status, 400);
  assert.deepEqual(reads, [], 'unchanged streams must not be read again');
  // An append changes the delivery version only; applications stays memoised.
  assert.equal((await worker.fetch(request('/v2/streams/delivery', { method: 'POST', body: envelope(failure()) }), env)).status, 201);
  reads.length = 0;
  assert.equal((await orphan('orphan-3')).status, 400);
  assert.deepEqual(reads, ['delivery']);
});

sqliteTest('stream memo never files a concurrent append under the older version, so a later correction is seen', async () => {
  const env = { ...(await setup()), STATE_ADMIN_TOKEN: 'admin-token-with-sufficient-length-aaaa' };
  await seedApplication(env, { failed: false });
  const app2 = { id: 'app2', source: 'email', company: 'Example', role: 'Engineer', url: canonicalUrl, status: 'submitted', submittedAt: new Date().toISOString() };
  let injected = false;
  countFullStreamReads(env, (stream) => {
    // Lands after streamValues read stream_stats (1 visible row) but before it reads the rows.
    if (stream !== 'applications' || injected) return;
    injected = true;
    const now = new Date().toISOString();
    env.DB.database.prepare('INSERT INTO records (stream, record_key, idempotency_key, payload_json, occurred_at, received_at, client_id, provenance) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('applications', 'app2', 'app2', JSON.stringify(app2), now, now, 'client-mac', 'synthetic-test');
  });
  const forApp2 = (id) => envelope(failure({ id, applicationId: 'app2', attemptId: 'initial:app2' }));
  assert.equal((await worker.fetch(request('/v2/streams/delivery', { method: 'POST', body: forApp2('app2-failure-1') }), env)).status, 201);
  const { sequence } = await env.DB.prepare("SELECT sequence FROM records WHERE stream = 'applications' AND record_key = 'app2'").first();
  const corrected = await worker.fetch(request('/v2/admin/record-corrections', { method: 'POST', token: 'admin-token-with-sufficient-length-aaaa', body: { records: [{ sequence, reason: 'test-fixture' }] } }), env);
  assert.equal(corrected.status, 201);
  // stream_stats is back to the pre-append (count, latest) pair; the memo must not answer with app2.
  assert.equal((await worker.fetch(request('/v2/streams/delivery', { method: 'POST', body: forApp2('app2-failure-2') }), env)).status, 400);
});

sqliteTest('a database without stream_stats (before migration 0004) is read every time and never memoised', async () => {
  const env = await setup({ streamStats: false });
  await seedApplication(env, { failed: false });
  const reads = countFullStreamReads(env);
  const orphan = (id) => worker.fetch(request('/v2/streams/delivery', { method: 'POST', body: envelope(failure({ id, attemptId: 'unknown-attempt' })) }), env);
  assert.equal((await orphan('orphan-1')).status, 400);
  assert.equal((await orphan('orphan-2')).status, 400);
  assert.deepEqual(reads.sort(), ['applications', 'applications', 'delivery', 'delivery']);
});

// #436: the per-binding memo cap (8M chars in production) is injectable for tests.
async function streamChars(env) {
  const rows = (await env.DB.prepare('SELECT stream, SUM(LENGTH(payload_json)) AS chars FROM records GROUP BY stream').all()).results;
  return Object.fromEntries(rows.map(row => [row.stream, Number(row.chars)]));
}

sqliteTest('a stream larger than the per-binding memo cap is never memoised and evicts nothing', async () => {
  const env = await setup();
  await seedApplication(env, { failed: true });
  const chars = await streamChars(env);
  resetStreamValuesMemo({ maxChars: Math.min(chars.applications, chars.delivery) - 1 });
  try {
    const reads = countFullStreamReads(env);
    const orphan = (id) => worker.fetch(request('/v2/streams/delivery', { method: 'POST', body: envelope(failure({ id, attemptId: 'unknown-attempt' })) }), env);
    assert.equal((await orphan('orphan-1')).status, 400);
    assert.equal((await orphan('orphan-2')).status, 400);
    assert.deepEqual(reads.sort(), ['applications', 'applications', 'delivery', 'delivery']);
  } finally { resetStreamValuesMemo(); }
});

sqliteTest('streams that fit the cap alone but not together evict each other instead of exceeding it', async () => {
  const env = await setup();
  await seedApplication(env, { failed: true });
  const chars = await streamChars(env);
  assert.ok(chars.applications > 0 && chars.delivery > 0);
  resetStreamValuesMemo({ maxChars: chars.applications + chars.delivery - 1 });
  try {
    const reads = countFullStreamReads(env);
    const orphan = (id) => worker.fetch(request('/v2/streams/delivery', { method: 'POST', body: envelope(failure({ id, attemptId: 'unknown-attempt' })) }), env);
    assert.equal((await orphan('orphan-1')).status, 400);
    assert.equal(reads.length, 2);
    const [first] = reads;
    reads.length = 0;
    // Storing the second stream cleared the first, so the first is read again first
    // (and storing it in turn clears the second: the memo never holds over the cap).
    assert.equal((await orphan('orphan-2')).status, 400);
    assert.equal(reads[0], first);
    // One char more and both fit: nothing is read again.
    resetStreamValuesMemo({ maxChars: chars.applications + chars.delivery });
    assert.equal((await orphan('orphan-3')).status, 400);
    reads.length = 0;
    assert.equal((await orphan('orphan-4')).status, 400);
    assert.deepEqual(reads, []);
  } finally { resetStreamValuesMemo(); }
});
