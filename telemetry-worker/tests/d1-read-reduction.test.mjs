import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildPublicStats, isSnapshotServable, maybeWritePublicStatsSnapshot, publicStatsResponse, PUBLIC_STATS_SNAPSHOT_KEY, recordPublicAggregate, refreshActiveInstallations30d } from '../src/public-stats.mjs';
import worker from '../src/worker.mjs';
import { SNAPSHOT_KEY, publicationSnapshotServable, resetSnapshotMemo } from '../src/live-jobs-snapshot.mjs';
import { createMemoryD1, hasNodeSqlite } from './d1-mock.mjs';

const sqliteTest = hasNodeSqlite ? test : test.skip;
const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url));

async function applyMigrations(db) {
  const files = (await readdir(migrationsDir)).filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) {
    const sql = await readFile(join(migrationsDir, file), 'utf8');
    await db.exec(sql);
  }
}

function seedJobs(db, count = 200) {
  const insertJob = db.database.prepare(`
    INSERT INTO community_jobs (
      job_id, canonical_url, company, role, application_channel, discovery_source, provider_url,
      publication_status, review_status, published_at, reviewed_at, first_seen_at, last_seen_at,
      first_skill_version, last_skill_version, liveness_status, last_checked_at, closed_at, contribution_count
    ) VALUES (?, ?, 'Co', ?, 'url', NULL, ?, 'published', 'maintainer-reviewed', ?, ?, ?, ?, '3.7.0', '3.7.0', ?, ?, NULL, ?)
  `);
  const insertContrib = db.database.prepare(`
    INSERT INTO community_job_contributions (job_id, contributor_hash, first_seen_at, last_seen_at, skill_version)
    VALUES (?, ?, ?, ?, '3.7.0')
  `);
  for (let index = 0; index < count; index++) {
    const jobId = `job-${String(index).padStart(5, '0')}`;
    const seen = `2026-09-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z`;
    const open = index % 3 === 0;
    const checked = index % 5 === 0 ? null : `2026-10-13T${String(index % 24).padStart(2, '0')}:00:00.000Z`;
    const status = open ? 'open' : 'closed';
    const contribs = 1 + (index % 3);
    insertJob.run(
      jobId,
      `https://example.com/${jobId}`,
      `Role ${index}`,
      `https://example.com/${jobId}`,
      seen,
      seen,
      seen,
      seen,
      status,
      checked,
      contribs,
    );
    for (let contrib = 0; contrib < contribs; contrib++) {
      insertContrib.run(jobId, `hash-${index}-${contrib}`, seen, seen);
    }
  }
}

sqliteTest('liveness due + live-open query plans use dedicated indexes without TEMP sorts', async () => {
  const db = createMemoryD1();
  await applyMigrations(db);
  seedJobs(db, 300);

  const duePlan = db.explain(`
    SELECT jobs.job_id, jobs.contribution_count
    FROM community_jobs AS jobs
    WHERE jobs.publication_status = 'published'
      AND jobs.review_status = 'maintainer-reviewed'
    ORDER BY jobs.last_checked_at ASC, jobs.job_id ASC
    LIMIT 51
  `);
  const dueText = JSON.stringify(duePlan);
  assert.match(dueText, /idx_community_jobs_liveness_due/);
  assert.doesNotMatch(dueText, /TEMP B-TREE/);
  assert.doesNotMatch(dueText, /CORRELATED/);

  const livePlan = db.explain(`
    SELECT jobs.job_id, jobs.contribution_count
    FROM community_jobs AS jobs
    WHERE jobs.publication_status = 'published'
      AND jobs.review_status = 'maintainer-reviewed'
      AND jobs.liveness_status = 'open'
    ORDER BY jobs.last_seen_at DESC, jobs.job_id DESC
    LIMIT 101
  `);
  const liveText = JSON.stringify(livePlan);
  assert.match(liveText, /idx_community_jobs_live/);
  assert.doesNotMatch(liveText, /COALESCE/);
  assert.doesNotMatch(liveText, /CORRELATED/);

  const newestPlan = db.explain('SELECT newest_last_checked_at FROM public_liveness_meta WHERE id = 1');
  assert.match(JSON.stringify(newestPlan), /public_liveness_meta/);

  const lifetimePlan = db.explain(`
    SELECT installations, active_installations_30d, jobs_assessed, applications_submitted, interviews, offers
    FROM public_stats_lifetime WHERE id = 1
  `);
  assert.match(JSON.stringify(lifetimePlan), /public_stats_lifetime/);
});

sqliteTest('public lifetime summary matches prior aggregate values and increments identically', async () => {
  const db = createMemoryD1();
  await applyMigrations(db);
  const secret = 'test-signing-secret-with-sufficient-length';
  // refreshActiveInstallations30d counts against SQLite's real clock
  // (datetime('now', '-30 days')), so a fixed date falls out of the window.
  const now = new Date(Date.now() - 24 * 60 * 60 * 1000);

  await recordPublicAggregate(db, {
    installationId: '11111111-1111-4111-8111-111111111111',
    event: 'installation_started',
    properties: {},
  }, secret, now);
  await recordPublicAggregate(db, {
    installationId: '11111111-1111-4111-8111-111111111111',
    event: 'job_assessed',
    properties: {},
  }, secret, now);
  await recordPublicAggregate(db, {
    installationId: '11111111-1111-4111-8111-111111111111',
    event: 'application_submitted',
    properties: { ats: 'ashby' },
  }, secret, now);
  await recordPublicAggregate(db, {
    installationId: '11111111-1111-4111-8111-111111111111',
    event: 'outcome_recorded',
    properties: { outcome: 'interview' },
  }, secret, now);
  await recordPublicAggregate(db, {
    installationId: '22222222-2222-4222-8222-222222222222',
    event: 'installation_started',
    properties: {},
  }, secret, now);

  await refreshActiveInstallations30d(db, now);
  const stats = await buildPublicStats(db, now);
  // Only the installation with real activity is counted; installation_started alone is not.
  assert.equal(stats.metrics.installations, 1);
  assert.equal(stats.metrics.jobsAssessed, 1);
  assert.equal(stats.metrics.applicationsSubmitted, 1);
  assert.equal('interviews' in stats.metrics, false);
  assert.equal(stats.metrics.offers, 0);
  assert.equal(stats.metrics.activeInstallations30d, 1);

  const dailyJobs = db.database.prepare(
    `SELECT COALESCE(SUM(count), 0) AS total FROM public_daily_metrics WHERE metric = 'jobs_assessed'`,
  ).get().total;
  const dailyApps = db.database.prepare(
    `SELECT COALESCE(SUM(count), 0) AS total FROM public_daily_metrics WHERE metric = 'applications_submitted'`,
  ).get().total;
  const dailyInterviews = db.database.prepare(
    `SELECT COALESCE(SUM(count), 0) AS total FROM public_daily_metrics WHERE metric = 'interviews'`,
  ).get().total;
  const installCount = db.database.prepare('SELECT COUNT(*) AS total FROM public_installations WHERE uncounted = 0').get().total;
  const lifetimeInterviews = db.database.prepare('SELECT interviews FROM public_stats_lifetime WHERE id = 1').get().interviews;
  assert.equal(stats.metrics.jobsAssessed, dailyJobs);
  assert.equal(stats.metrics.applicationsSubmitted, dailyApps);
  assert.equal(lifetimeInterviews, dailyInterviews); // still collected internally, never public
  assert.equal(stats.metrics.installations, installCount);
});

sqliteTest('migration backfill keeps lifetime totals equal to table aggregates', async () => {
  const db = createMemoryD1();
  // Apply through 0004 only, seed, then 0005 to verify backfill identity.
  const files = (await readdir(migrationsDir)).filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) {
    if (file.startsWith('0005')) break;
    await db.exec(await readFile(join(migrationsDir, file), 'utf8'));
  }
  // 0005 counts active installs against the real clock (datetime('now', '-30 days')), so the
  // active one is seeded relative to now; a fixed date made this test fail 30 days later.
  const recentlyActive = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  db.database.prepare(`
    INSERT INTO public_installations (installation_hash, installed_at, last_active_at)
    VALUES ('a', '2026-01-01T00:00:00.000Z', ?),
           ('b', '2026-01-01T00:00:00.000Z', NULL)
  `).run(recentlyActive);
  db.database.prepare(`
    INSERT INTO public_daily_metrics (day, metric, segment, count) VALUES
      ('2026-10-01', 'jobs_assessed', '', 10),
      ('2026-10-01', 'applications_submitted', '', 4),
      ('2026-10-01', 'interviews', '', 2),
      ('2026-10-01', 'offers', '', 1)
  `).run();

  await db.exec(await readFile(join(migrationsDir, '0005_d1_read_reduction.sql'), 'utf8'));
  const row = db.database.prepare('SELECT * FROM public_stats_lifetime WHERE id = 1').get();
  assert.equal(row.installations, 2);
  assert.equal(row.jobs_assessed, 10);
  assert.equal(row.applications_submitted, 4);
  assert.equal(row.interviews, 2);
  assert.equal(row.offers, 1);
  assert.equal(row.active_installations_30d, 1);
});

sqliteTest('public stats return the last-good response when D1 reaches its daily row-read limit', async () => {
  const db = createMemoryD1();
  await applyMigrations(db);
  const request = new Request('https://relay.example.com/api/public-stats?last-good-test=1');
  const good = await publicStatsResponse(request, { PUBLIC_STATS_DB: db });
  assert.equal(good.status, 200);
  const expected = await good.json();
  const failingDb = { prepare() { return {
    async all() { throw new Error('D1_ERROR: Daily row read limit exceeded'); },
    async first() { throw new Error('D1_ERROR: Daily row read limit exceeded'); },
  }; } };
  const failed = await publicStatsResponse(request, { PUBLIC_STATS_DB: failingDb });
  assert.equal(failed.status, 200);
  assert.equal(failed.headers.get('x-last-good'), '1');
  assert.deepEqual(await failed.json(), expected);
});

sqliteTest('missing aggregate binding fails closed despite prior isolate last-good data', async () => {
  const db = createMemoryD1();
  await applyMigrations(db);
  const request = new Request('https://relay.example.com/api/public-stats?missing-binding-test=1');
  assert.equal((await publicStatsResponse(request, { PUBLIC_STATS_DB: db })).status, 200);
  const missing = await publicStatsResponse(request, {});
  assert.equal(missing.status, 503);
});

sqliteTest('public stats fallback is written to KV only at the 30-minute cron cadence', async () => {
  const db = createMemoryD1();
  await applyMigrations(db);
  const values = new Map();
  const kv = { async put(key, value) { values.set(key, value); } };
  assert.equal(await maybeWritePublicStatsSnapshot({ PUBLIC_STATS_DB: db, LIVE_JOBS_SNAPSHOT: kv }, Date.parse('2026-12-01T10:05:00Z')), false);
  assert.equal(await maybeWritePublicStatsSnapshot({ PUBLIC_STATS_DB: db, LIVE_JOBS_SNAPSHOT: kv }, Date.parse('2026-12-01T10:30:00Z')), true);
  assert.equal(values.has(PUBLIC_STATS_SNAPSHOT_KEY), true);
});

sqliteTest('public stats read the durable KV snapshot after D1 fails in a fresh isolate', async () => {
  const db = createMemoryD1();
  await applyMigrations(db);
  // Older than the fresh-serve window, so it is only used as the D1-failure fallback.
  const expected = await buildPublicStats(db, new Date(Date.now() - 2 * 3600 * 1000));
  const kv = { async get(key) { return key === PUBLIC_STATS_SNAPSHOT_KEY ? JSON.stringify(expected) : null; } };
  const failing = { prepare() { return { async all() { throw new Error('D1_ERROR: Daily row read limit exceeded'); }, async first() { throw new Error('D1_ERROR: Daily row read limit exceeded'); } }; } };
  const result = await publicStatsResponse(new Request('https://relay.example.com/api/public-stats?kv-fallback-test=1'), { PUBLIC_STATS_DB: failing, LIVE_JOBS_SNAPSHOT: kv });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('x-last-good'), '1');
  assert.deepEqual(await result.json(), expected);
});

sqliteTest('a fresh KV snapshot is served without any D1 query', async () => {
  const db = createMemoryD1();
  await applyMigrations(db);
  // Like the cron: built at the last :00/:30 slot, which is never before a week or month rollover.
  const slot = Math.floor(Date.now() / (30 * 60 * 1000)) * 30 * 60 * 1000;
  const expected = await buildPublicStats(db, new Date(slot));
  const kv = { async get(key) { return key === PUBLIC_STATS_SNAPSHOT_KEY ? JSON.stringify(expected) : null; } };
  let d1Calls = 0;
  const countingDb = { prepare() { d1Calls += 1; throw new Error('D1 must not be read when the snapshot is fresh'); } };
  const result = await publicStatsResponse(new Request('https://relay.example.com/api/public-stats?kv-fresh-test=1'), { PUBLIC_STATS_DB: countingDb, LIVE_JOBS_SNAPSHOT: kv });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('x-last-good'), null);
  assert.equal(result.headers.get('x-public-stats-source'), 'snapshot');
  const sMaxAge = Number(result.headers.get('cache-control').match(/s-maxage=(\d+)/)?.[1]);
  const left = 45 * 60 - (Date.now() - slot) / 1000;
  assert.ok(sMaxAge >= 1 && sMaxAge <= Math.ceil(left), `s-maxage ${sMaxAge} must not pass the 45-minute window (${left}s left)`);
  assert.deepEqual(await result.json(), expected);
  assert.equal(d1Calls, 0);
});

sqliteTest('a stale or unreadable KV snapshot falls through to D1', async () => {
  const db = createMemoryD1();
  await applyMigrations(db);
  const old = await buildPublicStats(db, new Date(Date.now() - 2 * 3600 * 1000));
  for (const [label, value] of [['stale', JSON.stringify(old)], ['garbage', 'not json'], ['missing', null]]) {
    const kv = { async get() { return value; } };
    const result = await publicStatsResponse(new Request(`https://relay.example.com/api/public-stats?kv-${label}-test=1`), { PUBLIC_STATS_DB: db, LIVE_JOBS_SNAPSHOT: kv });
    assert.equal(result.status, 200, label);
    const body = await result.json();
    assert.notEqual(body.generatedAt, old.generatedAt, label);
  }
});

test('snapshots are servable only when recent and from the current week and month', () => {
  const now = new Date('2026-12-16T12:00:00Z'); // a Wednesday
  assert.equal(isSnapshotServable('2026-12-16T11:30:00Z', now), true);
  assert.equal(isSnapshotServable('2026-12-16T11:16:00Z', now), true);
  assert.equal(isSnapshotServable('2026-12-16T11:14:00Z', now), false); // older than 45 minutes
  assert.equal(isSnapshotServable('2026-12-16T12:10:00Z', now), false); // from the future
  assert.equal(isSnapshotServable('not a date', now), false);
  // Built Sunday 23:30 UTC, read Monday 00:05 UTC: the week rolled over, so rebuild.
  assert.equal(isSnapshotServable('2026-12-20T23:30:00Z', new Date('2026-12-21T00:05:00Z')), false);
  // Built 31 Dec 23:40 UTC, read 1 Jan 00:10 UTC: the month rolled over.
  assert.equal(isSnapshotServable('2026-12-31T23:40:00Z', new Date('2027-01-01T00:10:00Z')), false);
  // Exact boundary: the last instant before the rollover is fine, the rollover itself is not.
  assert.equal(isSnapshotServable('2026-12-20T23:30:00Z', new Date('2026-12-20T23:59:59.999Z')), true);
  assert.equal(isSnapshotServable('2026-12-20T23:30:00Z', new Date('2026-12-21T00:00:00Z')), false);
  assert.equal(isSnapshotServable('2026-12-20T23:59:59.500Z', new Date('2026-12-21T00:00:00.200Z')), false);
});

sqliteTest('publication order is opt-in, stable across tied days, and isolated from legacy cursors and fallback', async () => {
  const db = createMemoryD1();
  await applyMigrations(db);
  const env = { SIGNING_SECRET: 'test-only-public-feed-key-445', PUBLIC_STATS_DB: db };
  const id = n => 'community-job-' + String(n).padStart(16, '0');
  const add = (n, published, status = 'published') => {
    const seen = '2026-09-0' + n + 'T00:00:00.000Z';
    db.database.prepare(`INSERT INTO community_jobs (
      job_id, canonical_url, company, role, application_channel, provider_url, publication_status,
      review_status, published_at, first_seen_at, last_seen_at, first_skill_version, last_skill_version, contribution_count
    ) VALUES (?, ?, 'Acme', 'Engineer', 'greenhouse', 'https://boards.greenhouse.io/acme', ?,
      'maintainer-reviewed', ?, ?, ?, '3.7.0', '3.7.0', 1)`).run(
      id(n), 'https://boards.greenhouse.io/acme/jobs/' + (1000 + n), status, published, seen, seen);
  };
  add(1, '2026-12-18T22:20:11.123Z');
  add(2, '2026-12-18T04:10:00.000Z');
  add(3, null);
  add(4, 'invalid');
  add(5, '2026-08-10T00:00:00.000Z');
  add(6, '2026-12-19T00:00:00.000Z', 'pending');
  const get = (publication, cursor = '') => worker.fetch(new Request(
    'https://publication.example.com/v1/jobs?limit=1' + (cursor ? '&cursor=' + cursor : ''),
    { headers: publication ? { 'x-job-order': 'publication' } : {} }), env);
  const legacy = await (await get(false)).json();
  assert.equal(legacy.jobs[0].jobId, id(5));
  assert.equal('publishedAt' in legacy.jobs[0], false);
  const first = await get(true);
  assert.equal(first.headers.get('x-job-order'), 'publication');
  let page = await first.json();
  assert.equal((await get(false, page.nextCursor)).status, 400);
  assert.equal((await get(true, legacy.nextCursor)).status, 400);
  const rows = [];
  for (let i = 0; i < 5; i++) {
    rows.push(...page.jobs);
    if (!page.nextCursor) break;
    page = await (await get(true, page.nextCursor)).json();
  }
  assert.equal(page.nextCursor, null);
  assert.deepEqual(rows.map(job => job.jobId), [2, 1, 5, 4, 3].map(id));
  assert.deepEqual(rows.map(job => job.publishedAt), [
    '2026-12-18T00:00:00.000Z', '2026-12-18T00:00:00.000Z', '2026-08-10T00:00:00.000Z', undefined, undefined]);
  delete env.PUBLIC_STATS_DB;
  assert.equal((await get(true)).status, 503);
  assert.deepEqual(await (await get(false)).json(), legacy);
});

test('the publication order uses only a snapshot from the last 45 minutes and the current UTC day', () => {
  const at = (built, now) => publicationSnapshotServable({ builtAtMs: Date.parse(built) }, Date.parse(now));
  assert.equal(at('2026-12-19T11:30:00Z', '2026-12-19T12:00:00Z'), true);
  assert.equal(at('2026-12-19T11:15:00Z', '2026-12-19T12:00:00Z'), true);
  assert.equal(at('2026-12-19T11:14:59Z', '2026-12-19T12:00:00Z'), false);
  assert.equal(at('2026-12-19T12:01:00Z', '2026-12-19T12:00:00Z'), false, 'from the future');
  // Built before midnight UTC, read after: a job published in between has yesterday's day and must not be missed.
  assert.equal(at('2026-12-31T23:50:00Z', '2027-01-01T00:05:00Z'), false);
  assert.equal(at('2026-12-31T23:50:00Z', '2026-12-31T23:59:59.999Z'), true);
  assert.equal(publicationSnapshotServable(null, Date.now()), false);
});

sqliteTest('publication pages come from a fresh snapshot without reading D1, match the D1 order, and never come from a stale one', async () => {
  resetSnapshotMemo();
  const db = createMemoryD1();
  await applyMigrations(db);
  const id = n => 'community-job-' + String(n).padStart(16, '0');
  const insert = db.database.prepare(`INSERT INTO community_jobs (
    job_id, canonical_url, company, role, application_channel, provider_url, publication_status,
    review_status, published_at, first_seen_at, last_seen_at, first_skill_version, last_skill_version, contribution_count
  ) VALUES (?, ?, 'Acme', 'Engineer', 'greenhouse', 'https://boards.greenhouse.io/acme', ?, 'maintainer-reviewed', ?, ?, ?, '3.7.0', '3.7.0', 1)`);
  const published = ['2026-12-18T22:20:11.123Z', '2026-12-18T04:10:00.000Z', null, 'invalid', '2026-08-10T00:00:00.000Z',
    '2026-02-30T00:00:00.000Z', '2026-12-17T24:00:00Z', '2026-12-17T08:00:00+05:30', '2026-12-17T08:00:00z'];
  for (let n = 1; n <= 40; n++) {
    const seen = '2026-09-' + String((n % 9) + 1).padStart(2, '0') + 'T00:00:00.000Z';
    insert.run(id(n), 'https://boards.greenhouse.io/acme/jobs/' + (1000 + n), n % 13 === 0 ? 'pending' : 'published',
      published[n % published.length], seen, '2026-10-' + String((n % 20) + 1).padStart(2, '0') + 'T00:00:00.000Z');
  }
  const store = new Map();
  const kv = {
    async get(key) { return store.get(key)?.value ?? null; },
    async put(key, value, { metadata } = {}) { store.set(key, { value, metadata }); },
    async list({ prefix }) { return { keys: [...store].filter(([key]) => key.startsWith(prefix)).map(([name, { metadata }]) => ({ name, metadata })) }; },
  };
  const base = { SIGNING_SECRET: 'test-only-public-feed-key-445' };
  await worker.scheduled({ scheduledTime: Date.now() }, { ...base, PUBLIC_STATS_DB: db, LIVE_JOBS_SNAPSHOT: kv, LIVENESS_FETCH: async () => new Response('', { status: 404 }) });
  assert.ok(store.has(SNAPSHOT_KEY));
  const walk = async (env, limit) => {
    const pages = [];
    let cursor = '';
    for (let guard = 0; guard < 50; guard++) {
      const response = await worker.fetch(new Request('https://publication.example.com/v1/jobs?limit=' + limit + (cursor ? '&cursor=' + cursor : ''),
        { headers: { 'x-job-order': 'publication' } }), env);
      assert.equal(response.status, 200);
      const body = await response.json();
      pages.push({ source: response.headers.get('x-jobs-source'), body });
      if (!body.nextCursor) return pages;
      cursor = body.nextCursor;
    }
    throw new Error('the walk did not end');
  };
  for (const limit of [1, 7, 100]) {
    resetSnapshotMemo();
    const fromD1 = await walk({ ...base, PUBLIC_STATS_DB: db }, limit);
    // No database binding at all: any D1 read would fail the request.
    const fromSnapshot = await walk({ ...base, LIVE_JOBS_SNAPSHOT: kv }, limit);
    assert.ok(fromD1.every(page => page.source === 'd1'));
    assert.ok(fromSnapshot.every(page => page.source === 'snapshot'));
    assert.equal(JSON.stringify(fromSnapshot.map(page => page.body)), JSON.stringify(fromD1.map(page => page.body)), 'limit=' + limit);
    const jobs = fromD1.flatMap(page => page.body.jobs);
    assert.equal(jobs.length, 37);
    assert.equal(new Set(jobs.map(job => job.jobId)).size, 37);
    assert.deepEqual([...new Set(jobs.map(job => job.publishedAt ?? null))].sort(),
      [null, '2026-08-10T00:00:00.000Z', '2026-12-18T00:00:00.000Z'].sort(), 'malformed dates give no publication day on either path');
  }
  // The legacy order and /v1/jobs/live never show the publication day.
  resetSnapshotMemo();
  const live = await (await worker.fetch(new Request('https://publication.example.com/v1/jobs/live?limit=100'), { ...base, LIVE_JOBS_SNAPSHOT: kv })).json();
  assert.equal(live.jobs.length, 37);
  assert.ok(live.jobs.every(job => !('publishedAt' in job) && !('published_day' in job)));

  // A snapshot older than 45 minutes is ignored: D1 serves the page, and without D1 the order fails rather than show an old list.
  const entry = store.get(SNAPSHOT_KEY);
  const old = JSON.parse(entry.value);
  old.builtAt = new Date(Date.now() - 50 * 60 * 1000).toISOString();
  store.set(SNAPSHOT_KEY, { value: JSON.stringify(old), metadata: { builtAt: old.builtAt } });
  resetSnapshotMemo();
  assert.ok((await walk({ ...base, PUBLIC_STATS_DB: db, LIVE_JOBS_SNAPSHOT: kv }, 100)).every(page => page.source === 'd1'));
  resetSnapshotMemo();
  const failed = await worker.fetch(new Request('https://publication.example.com/v1/jobs?limit=5', { headers: { 'x-job-order': 'publication' } }),
    { ...base, LIVE_JOBS_SNAPSHOT: kv });
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('x-last-good'), null);
  resetSnapshotMemo();
});
