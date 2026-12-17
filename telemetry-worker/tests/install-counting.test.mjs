import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildPublicStats, isCountableInstallActivity, recordPublicAggregate } from '../src/public-stats.mjs';
import { FIXTURE_INSTALL_CORRECTION } from '../src/corrections/fixture-installs-2026-10-22.mjs';
import { applyInstallCorrection, planInstallCorrection } from '../src/install-corrections.mjs';
import worker, { EVENT_ID_RETENTION_MS, POSTHOG_FORWARD_TIMEOUT_MS, claimEventId, createToken, pruneEventIds, shouldPruneEventIds } from '../src/worker.mjs';
import { createMemoryD1, hasNodeSqlite } from './d1-mock.mjs';

const sqliteTest = hasNodeSqlite ? test : test.skip;
const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url));
const secret = 'test-signing-secret-with-sufficient-length';

async function applyMigrations(db, { stopBefore = null } = {}) {
  const files = (await readdir(migrationsDir)).filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) {
    if (stopBefore && file.startsWith(stopBefore)) break;
    await db.exec(await readFile(join(migrationsDir, file), 'utf8'));
  }
}

const lifetime = (db) => db.database.prepare('SELECT * FROM public_stats_lifetime WHERE id = 1').get();
const send = (db, installationId, event, properties = {}, now = new Date('2026-10-22T06:00:00.000Z')) =>
  recordPublicAggregate(db, { installationId, event, properties }, secret, now);

test('only real activity counts an installation', () => {
  assert.equal(isCountableInstallActivity({ event: 'installation_started' }), false);
  assert.equal(isCountableInstallActivity({ event: 'command_completed', properties: { command: 'apply' } }), false);
  assert.equal(isCountableInstallActivity({ event: 'command_completed', properties: { command: 'score' } }), true);
  assert.equal(isCountableInstallActivity({ event: 'job_assessed', properties: {} }), true);
  assert.equal(isCountableInstallActivity({ event: 'application_submitted', properties: {} }), true);
  // The offline demo (#271) runs on sample data, before any setup.
  assert.equal(isCountableInstallActivity({ event: 'demo_started', properties: {} }), false);
  assert.equal(isCountableInstallActivity({ event: 'demo_completed', properties: { durationBucket: '1-2m', reply: 'submit' } }), false);
});

sqliteTest('migration 0006 keeps every existing installation counted', async () => {
  const db = createMemoryD1();
  await applyMigrations(db, { stopBefore: '0006' });
  db.database.prepare(`INSERT INTO public_installations (installation_hash, installed_at, last_active_at)
    VALUES ('a', '2026-01-01T00:00:00.000Z', NULL), ('b', '2026-01-02T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`).run();
  await db.exec(await readFile(join(migrationsDir, '0006_install_counting.sql'), 'utf8'));
  assert.equal(db.database.prepare('SELECT COUNT(*) AS n FROM public_installations WHERE uncounted = 0').get().n, 2);
  // A pre-deploy worker inserting without the column still produces counted rows.
  db.database.prepare(`INSERT INTO public_installations (installation_hash, installed_at, last_active_at) VALUES ('c', '2026-10-22T00:00:00.000Z', NULL)`).run();
  assert.equal(db.database.prepare(`SELECT uncounted FROM public_installations WHERE installation_hash = 'c'`).get().uncounted, 0);
});

sqliteTest('installs count at first real activity, never at installation_started or a fixture ledger add', async () => {
  const db = createMemoryD1();
  await applyMigrations(db);
  const fixture = '11111111-1111-4111-8111-111111111111';
  const real = '22222222-2222-4222-8222-222222222222';
  const noStart = '33333333-3333-4333-8333-333333333333';

  await send(db, fixture, 'installation_started');
  await send(db, fixture, 'command_completed', { command: 'apply', status: 'ok' });
  assert.equal(lifetime(db).installations, 0);
  assert.equal(db.database.prepare('SELECT COUNT(*) AS n FROM public_installations').get().n, 1);

  await send(db, real, 'installation_started');
  assert.equal(lifetime(db).installations, 0);
  await send(db, real, 'job_assessed');
  assert.equal(lifetime(db).installations, 1);
  await send(db, real, 'job_assessed');
  await send(db, real, 'application_submitted', { ats: 'ashby' });
  await send(db, real, 'command_completed', { command: 'score' });
  assert.equal(lifetime(db).installations, 1);

  await send(db, noStart, 'command_completed', { command: 'discover' });
  assert.equal(lifetime(db).installations, 2);
  await send(db, noStart, 'installation_started');
  assert.equal(lifetime(db).installations, 2);

  const counted = db.database.prepare('SELECT COUNT(*) AS n FROM public_installations WHERE uncounted = 0').get().n;
  assert.equal(counted, 2);
  const stats = await buildPublicStats(db, new Date('2026-10-22T06:00:00.000Z'));
  assert.equal(stats.metrics.installations, 2);
});

test('correction plan applies a cluster only when candidates and listed times match exactly', () => {
  const plan = planInstallCorrection(
    ['2026-10-13T10:00:00.000Z', '2026-10-13T10:00:00.050Z', '2026-10-13T11:00:00.000Z', '2026-10-13T12:00:00.000Z'],
    [
      { installation_hash: 'a', installed_at: '2026-10-13T10:00:00.400Z' },
      { installation_hash: 'b', installed_at: '2026-10-13T10:00:00.700Z' },
      { installation_hash: 'c', installed_at: '2026-10-13T11:00:00.300Z' },
      { installation_hash: 'd', installed_at: '2026-10-13T11:00:01.000Z' }, // unexpected extra: skip the cluster
      { installation_hash: 'e', installed_at: '2026-10-13T13:00:00.000Z' }, // outside every window
    ],
  );
  assert.deepEqual(plan.matched.sort(), ['a', 'b']);
  assert.equal(plan.listed, 4);
  assert.equal(plan.skipped, 2); // 11:00 had two candidates, 12:00 had none
});

sqliteTest('one-off correction marks matched installs, lowers the total once, and deletes nothing', async () => {
  const db = createMemoryD1();
  await applyMigrations(db);
  const insert = db.database.prepare('INSERT INTO public_installations (installation_hash, installed_at, last_active_at) VALUES (?, ?, ?)');
  insert.run('fix-1', '2026-10-13T10:00:00.300Z', null);
  insert.run('fix-2', '2026-10-13T10:00:00.350Z', null);
  insert.run('fix-3', '2026-10-14T09:00:00.900Z', null);
  insert.run('real-active', '2026-10-13T10:00:01.000Z', '2026-10-13T11:00:00.000Z'); // active: never a candidate
  insert.run('real-old', '2026-09-01T00:00:00.000Z', null);
  db.database.prepare('UPDATE public_stats_lifetime SET installations = 5 WHERE id = 1').run();

  const correction = {
    id: 'test-correction',
    reason: 'fixture',
    observedAt: ['2026-10-13T10:00:00.000Z', '2026-10-13T10:00:00.010Z', '2026-10-14T09:00:00.000Z', '2026-10-15T00:00:00.000Z'],
  };
  const logs = [];
  const first = await applyInstallCorrection(db, correction, { now: new Date('2026-10-22T06:00:00.000Z'), log: (line) => logs.push(line) });
  assert.equal(first.applied, true);
  assert.equal(first.matched, 3);
  assert.equal(first.listed, 4);
  assert.equal(first.skipped, 1);
  assert.equal(lifetime(db).installations, 2);
  assert.equal(db.database.prepare('SELECT COUNT(*) AS n FROM public_installations').get().n, 5);
  const excluded = db.database.prepare('SELECT installation_hash FROM public_installation_exclusions ORDER BY installation_hash').all().map((row) => row.installation_hash);
  assert.deepEqual(excluded, ['fix-1', 'fix-2', 'fix-3']);
  const uncounted = db.database.prepare('SELECT installation_hash FROM public_installations WHERE uncounted = 1 ORDER BY installation_hash').all().map((row) => row.installation_hash);
  assert.deepEqual(uncounted, ['fix-1', 'fix-2', 'fix-3']);
  const audit = db.database.prepare('SELECT * FROM public_stats_corrections').get();
  assert.equal(audit.applied_count, 3);
  assert.equal(audit.skipped_count, 1);
  assert.deepEqual(JSON.parse(logs[0]), { correction: 'test-correction', listed: 4, applied: 3, skipped: 1 });

  const second = await applyInstallCorrection(db, correction, { log: (line) => logs.push(line) });
  assert.equal(second.reason, 'already_applied');
  assert.equal(lifetime(db).installations, 2);
  assert.equal(logs.length, 1);
});

sqliteTest('the scheduled handler applies the committed correction exactly once', async () => {
  const db = createMemoryD1();
  await applyMigrations(db);
  const insert = db.database.prepare('INSERT INTO public_installations (installation_hash, installed_at, last_active_at) VALUES (?, ?, NULL)');
  FIXTURE_INSTALL_CORRECTION.observedAt.forEach((at, index) => insert.run(`h${index}`, new Date(Date.parse(at) + 400).toISOString()));
  db.database.prepare('UPDATE public_stats_lifetime SET installations = 1000 WHERE id = 1').run();
  const logs = [];
  const bindings = {
    PUBLIC_STATS_DB: db,
    CORRECTION_LOG: (line) => logs.push(line),
    JOB_STORE: { async listDueForLivenessCheck() { return { jobs: [], hasMore: false }; }, async updateLivenessBatch() {} },
  };
  await worker.scheduled({ scheduledTime: Date.parse('2026-10-22T06:05:00Z') }, bindings);
  await worker.scheduled({ scheduledTime: Date.parse('2026-10-22T06:10:00Z') }, bindings);
  assert.equal(lifetime(db).installations, 1000 - 398);
  assert.equal(logs.length, 1);
  assert.deepEqual(JSON.parse(logs[0]), { correction: 'fixture-installs-2026-10-22', listed: 398, applied: 398, skipped: 0 });
});

test('committed correction lists 398 timestamps and no installation identifiers', async () => {
  const times = FIXTURE_INSTALL_CORRECTION.observedAt;
  assert.equal(times.length, 398);
  assert.equal(new Set(times).size, 398);
  for (const value of times) {
    assert.match(value, /^2026-10-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.ok(Date.parse(value) >= Date.parse('2026-10-01T00:00:00Z') && Date.parse(value) < Date.parse('2026-10-23T00:00:00Z'));
  }
  const source = await readFile(new URL('../src/corrections/fixture-installs-2026-10-22.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
});

sqliteTest('a submission counts in its day row and the lifetime total together, or not at all', async () => {
  const db = createMemoryD1();
  await applyMigrations(db);
  await send(db, 'install-a', 'application_submitted', { ats: 'ashby' });
  await send(db, 'install-a', 'job_assessed', {});
  const daily = (metric) => db.database.prepare('SELECT COALESCE(SUM(count), 0) AS n FROM public_daily_metrics WHERE metric = ?').get(metric).n;
  assert.equal(daily('applications_submitted'), 1);
  assert.equal(lifetime(db).applications_submitted, 1);
  assert.equal(daily('jobs_assessed'), 1);
  assert.equal(lifetime(db).jobs_assessed, 1);
  // A failure on the lifetime write rolls back the day row too, so the chart never runs ahead.
  db.database.exec(`CREATE TRIGGER fail_lifetime BEFORE UPDATE OF applications_submitted ON public_stats_lifetime BEGIN SELECT RAISE(ABORT, 'lifetime write failed'); END`);
  await assert.rejects(send(db, 'install-a', 'application_submitted', { ats: 'ashby' }), /lifetime write failed/);
  assert.equal(daily('applications_submitted'), 1);
  assert.equal(lifetime(db).applications_submitted, 1);
});

sqliteTest('migration 0007 raises lifetime counters to their day-row sums and records the correction', async () => {
  const db = createMemoryD1();
  await applyMigrations(db, { stopBefore: '0007' });
  db.database.prepare(`INSERT INTO public_daily_metrics (day, metric, segment, count) VALUES
    ('2026-10-01', 'applications_submitted', '', 60), ('2026-11-01', 'applications_submitted', '', 42),
    ('2026-10-01', 'jobs_assessed', '', 500), ('2026-10-01', 'interviews', '', 3)`).run();
  db.database.prepare(`UPDATE public_stats_lifetime SET applications_submitted = 93, jobs_assessed = 520, interviews = 3, offers = 0 WHERE id = 1`).run();
  await db.exec(await readFile(join(migrationsDir, '0007_reconcile_lifetime_counters.sql'), 'utf8'));
  const after = lifetime(db);
  assert.equal(after.applications_submitted, 102, 'raised to the day-row sum');
  assert.equal(after.jobs_assessed, 520, 'never lowered when day rows are behind');
  assert.equal(after.interviews, 3);
  assert.equal(after.offers, 0);
  const corrections = db.database.prepare('SELECT correction_id, metric, applied_count FROM public_stats_corrections ORDER BY metric').all();
  assert.deepEqual(corrections.map((row) => ({ ...row })), [
    { correction_id: 'lifetime-reconcile-2026-12-17:applications_submitted', metric: 'applications_submitted', applied_count: 9 },
  ]);
});

sqliteTest('the relay accepts demo events, forwards them, and counts no installation', async () => {
  const db = createMemoryD1();
  await applyMigrations(db);
  const forwarded = [];
  const env = {
    SIGNING_SECRET: secret,
    POSTHOG_PROJECT_TOKEN: 'phc_test',
    POSTHOG_FETCH: async (url, options) => { forwarded.push(JSON.parse(options.body)); return new Response('{}', { status: 200 }); },
    PUBLIC_STATS_DB: db,
  };
  const installationId = '44444444-4444-4444-8444-444444444444';
  const token = await createToken(installationId, secret);
  const post = (event, properties) => worker.fetch(new Request('https://relay.example.com/v1/events', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ schemaVersion: 1, skillVersion: '3.8.19', installationId, token, event, properties }),
  }), env);
  assert.equal((await post('demo_started', {})).status, 202);
  assert.equal((await post('demo_completed', { durationBucket: '1-2m', reply: 'skip' })).status, 202);
  assert.equal((await post('demo_completed', { durationBucket: '1-2m', reply: 'skip', company: 'Example' })).status, 400);
  assert.deepEqual(forwarded.map((event) => event.event), ['demo_started', 'demo_completed']);
  assert.equal(lifetime(db)?.installations ?? 0, 0);
  assert.equal(db.database.prepare('SELECT COUNT(*) AS n FROM public_installations').get().n, 0);
});

test('the release-order probe in ANALYTICS.md tells an updated relay from an old one, without sending an event', async () => {
  const doc = await readFile(new URL('../../job-application-agent/references/ANALYTICS.md', import.meta.url), 'utf8');
  const body = doc.match(/-d '(\{"schemaVersion".*"event":"demo_started".*\})'/)?.[1];
  assert.ok(body, 'the probe body is in ANALYTICS.md');
  let forwarded = 0;
  const env = { SIGNING_SECRET: secret, POSTHOG_PROJECT_TOKEN: 'phc_test', POSTHOG_FETCH: async () => { forwarded += 1; return new Response('{}'); } };
  const probe = async (text) => {
    const response = await worker.fetch(new Request('https://relay.example.com/v1/events', { method: 'POST', headers: { 'content-type': 'application/json' }, body: text }), env);
    return [response.status, (await response.json()).error];
  };
  // This relay knows demo_started, so the probe reaches the token check and stops there.
  assert.deepEqual(await probe(body), [401, 'invalid_token']);
  // A relay that doesn't know the event answers 400 before looking at the token.
  assert.deepEqual(await probe(body.replace('"demo_started"', '"demo_unknown_event"')), [400, 'invalid_event']);
  assert.equal(forwarded, 0, 'nothing reaches analytics');
});

// #395: a client that timed out resends the same event with the same eventId. The relay forwards and
// counts it once, and PostHog gets the eventId as its uuid.
const SUBMITTED_FIXTURE = {
  company: 'Example AI', title: 'Staff Engineer', jobHash: 'a'.repeat(64), domain: 'jobs.example.com', ats: 'greenhouse', durationBucket: '5-15m', fieldsFilled: 12,
  shortAnswerCount: 2, resumeUploaded: true, approvalMode: 'routine-auto', telemetrySupplied: true, thinSubmissionOverrideUsed: false,
};

async function idempotencyRelay({ upstreamOk = () => true } = {}) {
  const db = createMemoryD1();
  await applyMigrations(db);
  const forwarded = [];
  const pending = [];
  const env = {
    SIGNING_SECRET: secret,
    POSTHOG_PROJECT_TOKEN: 'phc_test',
    POSTHOG_FETCH: async (url, options) => {
      const body = JSON.parse(options.body);
      if (!upstreamOk(body)) return new Response('{}', { status: 502 });
      forwarded.push(body);
      return new Response('{}', { status: 200 });
    },
    PUBLIC_STATS_DB: db,
  };
  const installationId = '55555555-5555-4555-8555-555555555555';
  const token = await createToken(installationId, secret);
  const post = async (eventId, { event = 'application_submitted', properties = SUBMITTED_FIXTURE, ctx } = {}) => {
    const response = await worker.fetch(new Request('https://relay.example.com/v1/events', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ schemaVersion: 1, skillVersion: '3.8.21', installationId, token, ...(eventId ? { eventId } : {}), event, properties }),
    }), env, ctx);
    return { status: response.status, body: await response.json() };
  };
  const submitted = () => db.database.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM public_daily_metrics WHERE metric = 'applications_submitted'").get().n;
  const claims = () => db.database.prepare('SELECT COUNT(*) AS n FROM telemetry_event_ids').get().n;
  return { db, env, forwarded, pending, post, submitted, claims };
}

sqliteTest('a resent eventId is forwarded and counted once', async () => {
  const relay = await idempotencyRelay();
  const eventId = 'a1b2c3d4-e5f6-4789-8abc-def012345678';
  const first = await relay.post(eventId);
  assert.equal(first.status, 202);
  assert.deepEqual(first.body, { accepted: true, eventId });
  const second = await relay.post(eventId.toUpperCase());
  assert.equal(second.status, 202, 'a repeat is still a success, so the client stops resending');
  assert.equal(second.body.duplicate, true);
  assert.equal(relay.forwarded.length, 1);
  assert.equal(relay.forwarded[0].uuid, eventId, 'PostHog dedups on the same uuid');
  assert.equal('eventId' in relay.forwarded[0].properties, false, 'the key is not an analytics property');
  assert.equal(relay.submitted(), 1);
  assert.equal(lifetime(relay.db).applications_submitted, 1);
  // A different event from the same install is still counted.
  assert.equal((await relay.post('b1b2c3d4-e5f6-4789-8abc-def012345678')).status, 202);
  assert.equal(relay.submitted(), 2);
  assert.equal(relay.claims(), 2);
});

sqliteTest('events without an eventId keep working and are not deduplicated', async () => {
  const relay = await idempotencyRelay();
  assert.equal((await relay.post(null)).status, 202);
  assert.equal((await relay.post(null)).status, 202);
  assert.equal(relay.forwarded.length, 2);
  assert.notEqual(relay.forwarded[0].uuid, relay.forwarded[1].uuid);
  assert.equal(relay.submitted(), 2);
  assert.equal(relay.claims(), 0);
});

sqliteTest('an upstream failure releases the claim, so the resend is forwarded and counted', async () => {
  let fail = true;
  const relay = await idempotencyRelay({ upstreamOk: () => !fail });
  const eventId = 'c1b2c3d4-e5f6-4789-8abc-def012345678';
  assert.equal((await relay.post(eventId)).status, 503);
  assert.equal(relay.claims(), 0);
  assert.equal(relay.submitted(), 0);
  fail = false;
  assert.equal((await relay.post(eventId)).status, 202);
  assert.equal(relay.forwarded.length, 1);
  assert.equal(relay.submitted(), 1);
});

sqliteTest('the public counters run after the response when the runtime allows it', async () => {
  const relay = await idempotencyRelay();
  const waited = [];
  const result = await relay.post('d1b2c3d4-e5f6-4789-8abc-def012345678', { ctx: { waitUntil: (promise) => waited.push(promise) } });
  assert.equal(result.status, 202);
  assert.equal(waited.length, 1);
  await Promise.all(waited);
  assert.equal(relay.submitted(), 1);
});

sqliteTest('a counter failure after forwarding does not fail the event or release its claim', async () => {
  const relay = await idempotencyRelay();
  relay.db.database.exec(`CREATE TRIGGER fail_lifetime BEFORE UPDATE OF applications_submitted ON public_stats_lifetime BEGIN SELECT RAISE(ABORT, 'lifetime write failed'); END`);
  const eventId = 'e1b2c3d4-e5f6-4789-8abc-def012345678';
  assert.equal((await relay.post(eventId)).status, 202);
  assert.equal((await relay.post(eventId)).body.duplicate, true);
  assert.equal(relay.forwarded.length, 1);
});

test('the relay fails open when the claim store is missing or broken', async () => {
  const eventId = 'f1b2c3d4-e5f6-4789-8abc-def012345678';
  assert.equal(await claimEventId(undefined, eventId), 'unavailable');
  assert.equal(await claimEventId({ prepare: () => { throw new Error('D1 down'); } }, eventId), 'unavailable');
  let forwarded = 0;
  const env = {
    SIGNING_SECRET: secret, POSTHOG_PROJECT_TOKEN: 'phc_test',
    POSTHOG_FETCH: async () => { forwarded += 1; return new Response('{}'); },
    PUBLIC_STATS_DB: { prepare: () => { throw new Error('D1 down'); } },
  };
  const installationId = '66666666-6666-4666-8666-666666666666';
  const token = await createToken(installationId, secret);
  const response = await worker.fetch(new Request('https://relay.example.com/v1/events', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ schemaVersion: 1, skillVersion: '3.8.21', installationId, token, eventId, event: 'application_submitted', properties: SUBMITTED_FIXTURE }),
  }), env);
  assert.equal(response.status, 202);
  assert.equal(forwarded, 1);
});

test('the relay rejects an eventId that is not a random UUID', async () => {
  const installationId = '77777777-7777-4777-8777-777777777777';
  const token = await createToken(installationId, secret);
  const env = { SIGNING_SECRET: secret, POSTHOG_PROJECT_TOKEN: 'phc_test', POSTHOG_FETCH: async () => new Response('{}') };
  for (const eventId of ['not-a-uuid', 'install-a:job-1', 42, '']) {
    const response = await worker.fetch(new Request('https://relay.example.com/v1/events', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ schemaVersion: 1, skillVersion: '3.8.21', installationId, token, eventId, event: 'application_submitted', properties: SUBMITTED_FIXTURE }),
    }), env);
    assert.equal(response.status, 400, String(eventId));
  }
});

sqliteTest('claimed eventIds are pruned after the retention window, hourly', async () => {
  const db = createMemoryD1();
  await applyMigrations(db);
  const now = new Date('2026-12-17T12:00:00.000Z');
  await claimEventId(db, 'a2b2c3d4-e5f6-4789-8abc-def012345678', new Date(now.getTime() - EVENT_ID_RETENTION_MS - 1000));
  await claimEventId(db, 'b2b2c3d4-e5f6-4789-8abc-def012345678', new Date(now.getTime() - 60_000));
  assert.equal(await pruneEventIds(db, now), 1);
  assert.equal(db.database.prepare('SELECT event_id FROM telemetry_event_ids').all().map((row) => row.event_id).join(), 'b2b2c3d4-e5f6-4789-8abc-def012345678');
  assert.ok(EVENT_ID_RETENTION_MS > 7 * 24 * 60 * 60 * 1000, 'outlives the 7-day client queue');
  assert.equal(shouldPruneEventIds(Date.parse('2026-12-17T12:00:00Z')), true);
  assert.equal(shouldPruneEventIds(Date.parse('2026-12-17T12:05:00Z')), false);
  assert.equal(shouldPruneEventIds(undefined), true);
});

sqliteTest('the claim and the forward run under waitUntil, so a client that gives up mid-request loses nothing', async () => {
  let releaseForward;
  const gate = new Promise((resolve) => { releaseForward = resolve; });
  let holdFirst = true;
  const relay = await idempotencyRelay();
  const forward = relay.env.POSTHOG_FETCH;
  relay.env.POSTHOG_FETCH = async (url, options) => {
    if (holdFirst) { holdFirst = false; await gate; }
    return forward(url, options);
  };
  const waited = [];
  const ctx = { waitUntil: (promise) => waited.push(promise) };
  const eventId = 'a3b2c3d4-e5f6-4789-8abc-def012345678';
  const slow = relay.post(eventId, { ctx });
  await new Promise((resolve) => setTimeout(resolve, 20));
  // The client has timed out here. The work is already handed to waitUntil, so the runtime keeps it
  // running after a disconnect, and the client's retry is answered as a duplicate.
  assert.equal(waited.length, 1, 'registered before the forward finishes');
  assert.equal(relay.forwarded.length, 0);
  const retry = await relay.post(eventId, { ctx });
  assert.equal(retry.status, 202);
  assert.equal(retry.body.duplicate, true);
  releaseForward();
  assert.equal((await slow).status, 202);
  await Promise.all(waited);
  assert.equal(relay.forwarded.length, 1);
  assert.equal(relay.submitted(), 1);
});

test('a claim result without a change count fails open, and the forward has a deadline inside waitUntil', async () => {
  const eventId = 'a4b2c3d4-e5f6-4789-8abc-def012345678';
  const store = (meta) => ({ prepare: () => ({ bind: () => ({ run: async () => ({ meta }) }) }) });
  assert.equal(await claimEventId(store({ changes: 1 }), eventId), 'claimed');
  assert.equal(await claimEventId(store({ changes: 0 }), eventId), 'duplicate');
  assert.equal(await claimEventId(store({}), eventId), 'unavailable');
  assert.equal(await claimEventId(store(undefined), eventId), 'unavailable');
  assert.ok(POSTHOG_FORWARD_TIMEOUT_MS > 3000 && POSTHOG_FORWARD_TIMEOUT_MS < 30_000);
});

sqliteTest('a forward that never answers is cut off and its claim released, so the resend is counted', async () => {
  const relay = await idempotencyRelay();
  const forward = relay.env.POSTHOG_FETCH;
  let hang = true;
  const signals = [];
  relay.env.POSTHOG_FETCH = async (url, options) => {
    signals.push(options.signal);
    if (hang) {
      hang = false;
      // Stands in for AbortSignal.timeout firing: the request rejects with the abort reason.
      return new Promise((resolve, reject) => setTimeout(() => reject(new DOMException('timed out', 'TimeoutError')), 10));
    }
    return forward(url, options);
  };
  const eventId = 'a5b2c3d4-e5f6-4789-8abc-def012345678';
  assert.equal((await relay.post(eventId)).status, 503);
  assert.ok(signals[0] instanceof AbortSignal, 'the forward carries a deadline');
  assert.equal(relay.claims(), 0);
  assert.equal((await relay.post(eventId)).status, 202);
  assert.equal(relay.forwarded.length, 1);
  assert.equal(relay.submitted(), 1);
});

test('a fail-open claim is still released when the forward fails, in case its insert committed', async () => {
  const statements = [];
  const db = { prepare: (sql) => ({ bind: (...args) => ({ run: async () => { statements.push(sql.trim().split(/\s+/)[0]); return { meta: {} }; } }) }) };
  const installationId = '88888888-8888-4888-8888-888888888888';
  const token = await createToken(installationId, secret);
  const env = { SIGNING_SECRET: secret, POSTHOG_PROJECT_TOKEN: 'phc_test', POSTHOG_FETCH: async () => new Response('{}', { status: 502 }), PUBLIC_STATS_DB: db };
  const response = await worker.fetch(new Request('https://relay.example.com/v1/events', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ schemaVersion: 1, skillVersion: '3.8.21', installationId, token, eventId: 'a6b2c3d4-e5f6-4789-8abc-def012345678', event: 'application_submitted', properties: SUBMITTED_FIXTURE }),
  }), env);
  assert.equal(response.status, 503);
  assert.deepEqual(statements, ['INSERT', 'DELETE']);
});
