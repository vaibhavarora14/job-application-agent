import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import worker, { handleRequest } from '../src/worker.mjs';
import {
  SNAPSHOT_KEY,
  maybeWriteSnapshot,
  resetSnapshotMemo,
  serializeSnapshot,
  snapshotDue,
} from '../src/live-jobs-snapshot.mjs';
import { createMemoryD1, hasNodeSqlite } from './d1-mock.mjs';
import { validateCommunityJobList } from '../../job-application-agent/scripts/source-community-schema.mjs';

const sqliteTest = hasNodeSqlite ? test : test.skip;
const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url));
const SECRET = 'test-signing-secret-at-least-24-chars';
const STATUSES = ['open', 'closed', 'unknown'];

async function seededDb(count = 260) {
  const db = createMemoryD1();
  for (const file of (await readdir(migrationsDir)).filter((name) => name.endsWith('.sql')).sort()) {
    await db.exec(await readFile(join(migrationsDir, file), 'utf8'));
  }
  const insert = db.database.prepare(`
    INSERT INTO community_jobs (
      job_id, canonical_url, company, role, application_channel, discovery_source, provider_url,
      publication_status, review_status, published_at, reviewed_at, first_seen_at, last_seen_at,
      first_skill_version, last_skill_version, liveness_status, last_checked_at, closed_at, contribution_count
    ) VALUES (?, ?, 'Co', ?, 'greenhouse', ?, ?, ?, ?, ?, ?, ?, ?, '3.7.0', '3.7.0', ?, ?, ?, ?)
  `);
  for (let index = 0; index < count; index++) {
    const jobId = `community-job-${index.toString(16).padStart(16, '0')}`;
    // Few distinct days so many rows tie on last_seen_at and the job_id tiebreak matters.
    const seen = `2026-09-${String((index % 7) + 1).padStart(2, '0')}T00:00:00.000Z`;
    const status = STATUSES[index % 3];
    const published = index % 11 === 0 ? 'pending' : 'published';
    insert.run(
      jobId, `https://example.com/${jobId}`, `Role ${index}`, index % 4 === 0 ? null : 'job-board',
      `https://example.com/p/${jobId}`, published, 'maintainer-reviewed', seen, seen, seen, seen,
      status, index % 5 === 0 ? null : '2026-10-20T00:00:00.000Z', status === 'closed' ? '2026-10-20T00:00:00.000Z' : null,
      1 + (index % 3),
    );
  }
  db.database.prepare(`INSERT OR REPLACE INTO public_liveness_meta (id, newest_last_checked_at) VALUES (1, '2026-10-28T10:00:00.000Z')`).run();
  return db;
}

function memoryKv() {
  const map = new Map();
  const meta = new Map();
  return {
    map,
    meta,
    gets: 0,
    puts: 0,
    lists: 0,
    async get(key) { this.gets++; return map.has(key) ? map.get(key) : null; },
    async put(key, value, options = {}) { this.puts++; map.set(key, value); meta.set(key, options.metadata); },
    async list({ prefix = '' } = {}) {
      this.lists++;
      return { keys: [...map.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name, metadata: meta.get(name) })) };
    },
  };
}

function bindings(db, kv) {
  return { PUBLIC_STATS_DB: db, SIGNING_SECRET: SECRET, ...(kv ? { LIVE_JOBS_SNAPSHOT: kv } : {}) };
}

async function getJson(env, path) {
  const response = await handleRequest(new Request(`https://relay.example.com${path}`), env);
  return { response, body: await response.json() };
}

async function walk(env, { status = null, limit = 100 } = {}) {
  const pages = [];
  let cursor = null;
  for (let guard = 0; guard < 500; guard++) {
    const params = new URLSearchParams({ limit: String(limit) });
    if (status) params.set('status', status);
    if (cursor) params.set('cursor', cursor);
    const { response, body } = await getJson(env, `/v1/jobs/live?${params}`);
    assert.equal(response.status, 200);
    pages.push({ body, source: response.headers.get('x-live-jobs-source') });
    cursor = body.nextCursor;
    if (!cursor) return pages;
  }
  throw new Error('cursor loop');
}

sqliteTest('cursor and status pages seek the index (no full scan, no temp sort)', async () => {
  const db = await seededDb();
  const sql = `
    SELECT jobs.job_id FROM community_jobs AS jobs
    WHERE jobs.publication_status = 'published' AND jobs.review_status = 'maintainer-reviewed'
      AND jobs.liveness_status = ? AND (jobs.last_seen_at, jobs.job_id) < (?, ?)
    ORDER BY jobs.last_seen_at DESC, jobs.job_id DESC LIMIT ?`;
  const plan = JSON.stringify(db.database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('open', '2026-09-04T00:00:00.000Z', 'community-job-0000000000000050', 101));
  assert.match(plan, /idx_community_jobs_live \(publication_status=\? AND review_status=\? AND liveness_status=\? AND \(last_seen_at,job_id\)<\(\?,\?\)\)/);
  assert.doesNotMatch(plan, /TEMP B-TREE/);
});

sqliteTest('snapshot pages are byte-identical to D1 pages for every status, limit and cursor', async () => {
  const db = await seededDb();
  const kv = memoryKv();
  resetSnapshotMemo();
  assert.equal(await maybeWriteSnapshot(bindings(db, kv), {
    listLiveSnapshotRows: async () => db.database.prepare(`
      SELECT job_id, canonical_url, company, role, application_channel, discovery_source, provider_url,
             first_seen_at, last_seen_at, liveness_status, last_checked_at, closed_at, contribution_count
      FROM community_jobs WHERE publication_status = 'published' AND review_status = 'maintainer-reviewed'
      ORDER BY last_seen_at DESC, job_id DESC`).all(),
    newestLastCheckedAt: async () => db.database.prepare('SELECT newest_last_checked_at AS newest FROM public_liveness_meta WHERE id = 1').get()?.newest ?? null,
  }, { scheduledTime: Date.parse('2026-10-29T00:00:00Z'), now: Date.now() }), true);
  for (const status of [null, ...STATUSES]) {
    for (const limit of [1, 7, 50, 100]) {
      resetSnapshotMemo();
      const fromD1 = await walk(bindings(db), { status, limit });
      const fromSnapshot = await walk(bindings(db, kv), { status, limit });
      assert.ok(fromD1.every((page) => page.source === 'd1'));
      assert.ok(fromSnapshot.every((page) => page.source === 'snapshot'));
      assert.equal(JSON.stringify(fromSnapshot.map((page) => page.body)), JSON.stringify(fromD1.map((page) => page.body)), `status=${status} limit=${limit}`);
      // The pre-change query (OR-form cursor, `? IS NULL OR` status) walked the same rows in the same order.
      const legacyIds = db.database.prepare(`
        SELECT job_id FROM community_jobs AS jobs
        WHERE jobs.publication_status = 'published' AND jobs.review_status = 'maintainer-reviewed'
          AND (? IS NULL OR jobs.liveness_status = ?)
        ORDER BY jobs.last_seen_at DESC, jobs.job_id DESC`).all(status, status).map((row) => row.job_id);
      assert.deepEqual(fromD1.flatMap((page) => page.body.jobs.map((job) => job.jobId)), legacyIds);
    }
  }
});

sqliteTest('cron writes the snapshot via the real store; missing or stale snapshots fall back to D1', async () => {
  const db = await seededDb(40);
  const kv = memoryKv();
  resetSnapshotMemo();
  const env = bindings(db, kv);
  await worker.scheduled({ scheduledTime: Date.parse('2026-10-29T01:05:00Z') }, { ...env, LIVENESS_FETCH: async () => new Response('', { status: 404 }) });
  assert.ok(kv.map.has(SNAPSHOT_KEY), 'missing snapshot is written on the next tick');
  assert.equal(kv.puts, 1, 'one KV write per snapshot');
  assert.match(kv.meta.get(SNAPSHOT_KEY).builtAt, /^\d{4}-\d{2}-\d{2}T/);
  const parsed = JSON.parse(kv.map.get(SNAPSHOT_KEY));
  assert.equal(parsed.v, 1);
  assert.equal(parsed.rows.length, db.database.prepare(`SELECT COUNT(*) AS n FROM community_jobs WHERE publication_status = 'published'`).get().n);

  const live = await getJson(env, '/v1/jobs/live?limit=5');
  assert.equal(live.response.headers.get('x-live-jobs-source'), 'snapshot');
  assert.deepEqual(live.body.meta, { newestLastCheckedAt: '2026-10-28T10:00:00.000Z' });
  assert.match(live.response.headers.get('cache-control'), /s-maxage=300/);

  resetSnapshotMemo();
  kv.map.set(SNAPSHOT_KEY, serializeSnapshot([], '2026-01-01T00:00:00.000Z'));
  const stale = await getJson(env, '/v1/jobs/live?limit=5');
  assert.equal(stale.response.headers.get('x-live-jobs-source'), 'd1');
  assert.equal(stale.body.jobs.length, 5);

  resetSnapshotMemo();
  kv.map.set(SNAPSHOT_KEY, '{"v":2}');
  assert.equal((await getJson(env, '/v1/jobs/live?limit=5')).response.headers.get('x-live-jobs-source'), 'd1');
});

test('live jobs degrade to the page-derived timestamp when liveness metadata D1 read fails', async () => {
  const job = {
    jobId: 'last-good-meta-job', url: 'https://example.com/jobs/last-good-meta-job', company: 'Example', role: 'Engineer',
    applicationChannel: 'url', providerUrl: 'https://example.com/jobs/last-good-meta-job', firstSeenAt: '2026-12-01T00:00:00.000Z',
    lastSeenAt: '2026-12-01T00:00:00.000Z', contributionCount: 1, livenessStatus: 'open', lastCheckedAt: null, closedAt: null,
  };
  const env = bindings(null);
  env.JOB_STORE = {
    async listLive() { return { jobs: [job], hasMore: false }; },
    async newestLastCheckedAt() { return '2026-12-01T00:00:00.000Z'; },
  };
  const path = '/v1/jobs/live?limit=99&status=open';
  const first = await getJson(env, path);
  assert.equal(first.response.status, 200);
  assert.equal(first.body.jobs[0].jobId, job.jobId);
  env.JOB_STORE.newestLastCheckedAt = async () => { throw new Error('D1_ERROR: Daily row read limit exceeded'); };
  const fallback = await getJson(env, path);
  assert.equal(fallback.response.status, 200);
  assert.equal(fallback.response.headers.get('x-last-good'), null);
  assert.deepEqual(fallback.body, first.body);
});

test('KV-backed live page obtains newest timestamp from the snapshot without any D1 read', async () => {
  resetSnapshotMemo();
  const kv = memoryKv();
  kv.map.set(SNAPSHOT_KEY, serializeSnapshot([{
    job_id: 'snapshot-meta-job', canonical_url: 'https://example.com/snapshot-meta-job', company: 'Example', role: 'Engineer',
    application_channel: 'url', discovery_source: null, provider_url: 'https://example.com/snapshot-meta-job',
    first_seen_at: '2026-12-01T00:00:00.000Z', last_seen_at: '2026-12-01T00:00:00.000Z', liveness_status: 'open',
    last_checked_at: '2026-12-03T00:00:00.000Z', closed_at: null, contribution_count: 1,
  }], new Date().toISOString()));
  const env = bindings(null, kv);
  env.JOB_STORE = {
    async listLive() { throw new Error('D1 must not be read when snapshot is present'); },
    async newestLastCheckedAt() { throw new Error('D1 must not be read when snapshot is present'); },
  };
  const result = await getJson(env, '/v1/jobs/live?limit=5');
  assert.equal(result.response.status, 200);
  assert.equal(result.response.headers.get('x-live-jobs-source'), 'snapshot');
  assert.equal(result.body.meta.newestLastCheckedAt, '2026-12-03T00:00:00.000Z');
});

test('community jobs serve the last-good page when D1 reads fail', async () => {
  const env = bindings(null);
  env.JOB_STORE = { async list() { return { jobs: [clientJob('1a57600d00000001', 'https://jobs.lever.co/acme/last-good')], hasMore: false }; } };
  const path = '/v1/jobs?limit=99';
  const first = await getJson(env, path);
  assert.equal(first.response.status, 200);
  assert.deepEqual(first.body.jobs.map((job) => job.jobId), ['community-job-1a57600d00000001']);
  env.JOB_STORE.list = async () => { throw new Error('D1_ERROR: Daily row read limit exceeded'); };
  const fallback = await getJson(env, path);
  assert.equal(fallback.response.status, 200);
  assert.equal(fallback.response.headers.get('x-last-good'), '1');
  assert.deepEqual(fallback.body, first.body);
});

test('snapshot cadence is every 30 min on the UTC clock; other ticks only rebuild a missing/old snapshot', async () => {
  assert.equal(snapshotDue(Date.parse('2026-10-29T00:00:00Z')), true);
  assert.equal(snapshotDue(Date.parse('2026-10-29T00:30:00Z')), true);
  assert.equal(snapshotDue(Date.parse('2026-10-29T01:00:00Z')), true);
  assert.equal(snapshotDue(Date.parse('2026-10-29T00:05:00Z')), false);
  assert.equal(snapshotDue(Date.parse('2026-10-29T00:25:00Z')), false);
  let built = 0;
  const store = { async listLiveSnapshotRows() { built++; return []; } };
  const kv = memoryKv();
  // Fresh snapshot (built at :30, now :35): no rebuild, no write.
  kv.map.set(SNAPSHOT_KEY, '{}');
  kv.meta.set(SNAPSHOT_KEY, { builtAt: '2026-10-29T02:30:00.000Z' });
  const now = Date.parse('2026-10-29T02:35:00Z');
  assert.equal(await maybeWriteSnapshot({ LIVE_JOBS_SNAPSHOT: kv }, store, { scheduledTime: now, now }), false);
  assert.equal(built, 0);
  assert.equal(kv.puts, 0);
  // 48 interval ticks a day.
  let ticks = 0;
  for (let minute = 0; minute < 24 * 60; minute += 5) if (snapshotDue(Date.parse('2026-10-29T00:00:00Z') + minute * 60000)) ticks++;
  assert.equal(ticks, 48);
  // Old snapshot (built 50 min ago) on an off tick: rebuilt.
  const later = Date.parse('2026-10-29T03:20:00Z');
  assert.equal(await maybeWriteSnapshot({ LIVE_JOBS_SNAPSHOT: kv }, store, { scheduledTime: later, now: later }), true);
  assert.equal(kv.puts, 1);
});

// /v1/jobs serves only rows that installed clients accept (#449), so its fixtures are client-valid.
const STALE_JOB_ID = 'community-job-57a1e00000000001';
function clientJob(suffix, url, overrides = {}) {
  return {
    jobId: `community-job-${suffix}`, url, company: 'Acme', role: 'Engineer', applicationChannel: 'lever',
    providerUrl: 'https://jobs.lever.co/acme', firstSeenAt: '2026-12-01T00:00:00.000Z', lastSeenAt: '2026-12-01T00:00:00.000Z',
    contributionCount: 1, ...overrides,
  };
}

// hosted#73: when D1 fails in a fresh isolate, an older KV snapshot keeps /jobs populated.
function staleSnapshotKv() {
  resetSnapshotMemo();
  const kv = memoryKv();
  const sevenHoursAgo = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
  kv.map.set(SNAPSHOT_KEY, serializeSnapshot([{
    job_id: STALE_JOB_ID, canonical_url: 'https://jobs.lever.co/acme/stale-snapshot-job', company: 'Acme', role: 'Engineer',
    // A stale stored provider URL, as left behind by a URL corrected during review (#449).
    application_channel: 'lever', discovery_source: null, provider_url: 'https://remoteok.com',
    first_seen_at: '2026-12-01T00:00:00.000Z', last_seen_at: '2026-12-01T00:00:00.000Z', liveness_status: 'open',
    last_checked_at: '2026-12-03T00:00:00.000Z', closed_at: null, contribution_count: 1,
  }], sevenHoursAgo, '2026-12-03T00:00:00.000Z'));
  return kv;
}
const d1LimitError = () => { throw new Error('D1_ERROR: Your account has exceeded D1\'s free tier daily row read limit'); };

test('live jobs serve a stale KV snapshot (no-store) instead of 503 when D1 fails', async () => {
  const env = bindings(null, staleSnapshotKv());
  env.JOB_STORE = { listLive: d1LimitError, newestLastCheckedAt: d1LimitError };
  const { response, body } = await getJson(env, '/v1/jobs/live?limit=7&status=open');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-last-good'), '1');
  assert.equal(response.headers.get('x-live-jobs-source'), 'snapshot-stale');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(body.jobs.map((job) => job.jobId), [STALE_JOB_ID]);
  assert.equal(body.meta.newestLastCheckedAt, '2026-12-03T00:00:00.000Z');
});

test('a stale snapshot is still not used while D1 is healthy, even right after a stale fallback', async () => {
  const env = bindings(null, staleSnapshotKv());
  env.JOB_STORE = { listLive: d1LimitError, newestLastCheckedAt: d1LimitError };
  assert.equal((await getJson(env, '/v1/jobs/live?limit=8&status=open')).response.headers.get('x-live-jobs-source'), 'snapshot-stale');
  // Same isolate, snapshot memo still warm: once D1 recovers, D1 serves again.
  env.JOB_STORE = { async listLive() { return { jobs: [], hasMore: false }; }, async newestLastCheckedAt() { return null; } };
  const { response, body } = await getJson(env, '/v1/jobs/live?limit=8&status=open');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-live-jobs-source'), 'd1');
  assert.deepEqual(body.jobs, []);
});

test('community jobs fall back to a stale snapshot, and fail closed only with no snapshot at all', async () => {
  const env = bindings(null, staleSnapshotKv());
  env.JOB_STORE = { list: d1LimitError };
  const { response, body } = await getJson(env, '/v1/jobs?limit=9');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-last-good'), '1');
  assert.deepEqual(body.jobs.map((job) => job.jobId), [STALE_JOB_ID]);
  // #449: the snapshot path also serves the provider URL derived from the job URL, not the stored one.
  assert.equal(body.jobs[0].providerUrl, 'https://jobs.lever.co/acme');
  assert.doesNotThrow(() => validateCommunityJobList(body));
  resetSnapshotMemo();
  const bare = bindings(null, memoryKv());
  bare.JOB_STORE = { listLive: d1LimitError, newestLastCheckedAt: d1LimitError };
  assert.equal((await getJson(bare, '/v1/jobs/live?limit=11&status=open')).response.status, 503);
});

// #436: the Cache API write sits outside the D1 try, so a cache failure on a healthy
// request returns the fresh page instead of a last-good or stale fallback.
test('a failing Cache API write never turns a healthy live jobs page into a fallback', async () => {
  const previous = globalThis.caches;
  let puts = 0;
  globalThis.caches = { default: { async match() { return null; }, async put() { puts++; throw new Error('cache write failed'); } } };
  try {
    const env = bindings(null, staleSnapshotKv());
    env.JOB_STORE = {
      async listLive() { return { jobs: [], hasMore: false }; },
      async newestLastCheckedAt() { return '2026-12-18T00:00:00.000Z'; },
    };
    const { response, body } = await getJson(env, '/v1/jobs/live?limit=12&status=open');
    assert.equal(puts, 1);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-live-jobs-source'), 'd1');
    assert.equal(response.headers.get('x-last-good'), null);
    assert.deepEqual(body.jobs, []);
    assert.equal(body.meta.newestLastCheckedAt, '2026-12-18T00:00:00.000Z');
  } finally {
    if (previous === undefined) delete globalThis.caches; else globalThis.caches = previous;
  }
});
