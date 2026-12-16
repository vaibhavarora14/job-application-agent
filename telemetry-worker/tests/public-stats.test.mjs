import assert from 'node:assert/strict';
import test from 'node:test';

import { buildPublicStats, periodStarts, publicStatsCacheControl, recordPublicAggregate, secondsUntilPeriodRollover } from '../src/public-stats.mjs';
import worker from '../src/worker.mjs';

function result(results = []) { return { results, success: true }; }

function readDb(overrides = {}) {
  const lifetime = {
    installations: 42,
    active_installations_30d: 18,
    jobs_assessed: 310,
    applications_submitted: 96,
    interviews: 12,
    offers: 2,
    refreshed_at: '2026-08-14T00:00:00.000Z',
  };
  const queued = [
    result([{ day: '2026-08-12', assessed: 14, submitted: 5 }, { day: '2026-08-13', assessed: 21, submitted: 8 }]),
    result([{ label: 'ashby', count: 30 }, { label: 'greenhouse', count: 20 }, { label: 'tiny-segment', count: 2 }]),
    result([{ label: 'senior', count: 50 }, { label: 'staff', count: 25 }, { label: 'principal', count: 1 }]),
    result([{ label: 'interview', count: 12 }, { label: 'offer', count: 2 }]),
    overrides.weekly ?? result([{ start: '2026-08-03', assessed: 40, submitted: 11 }, { start: '2026-08-10', assessed: 35, submitted: 13 }]),
    overrides.monthly ?? result([{ start: '2026-07-01', assessed: 120, submitted: 44 }, { start: '2026-08-01', assessed: 75, submitted: 24 }, { start: 'bad', assessed: 1, submitted: 1 }]),
  ];
  const queries = [];
  const binds = [];
  return {
    prepare(query) {
      queries.push(query);
      return {
        bind(...values) { binds.push({ query, values }); return this; },
        async first() {
          if (/public_stats_lifetime/i.test(query)) return { ...lifetime };
          return null;
        },
        async all() { return queued.shift(); },
        async run() { return { success: true, meta: { changes: 1 } }; },
      };
    },
    queries,
    binds,
  };
}

function writeDb() {
  const writes = [];
  return {
    prepare(query) {
      return {
        bind(...values) {
          return {
            run: async () => {
              writes.push({ query, values });
              return { success: true, meta: { changes: 1 } };
            },
            first: async () => null,
            all: async () => result(),
          };
        },
      };
    },
    writes,
  };
}

test('public stats returns aggregate metrics and suppresses small segments', async () => {
  const db = readDb();
  const data = await buildPublicStats(db, new Date('2026-08-14T00:00:00Z'));
  assert.equal(data.metrics.installations, 42);
  assert.equal(data.metrics.applicationsSubmitted, 96);
  assert.deepEqual(data.timeline[0], { day: '2026-08-12', assessed: 14, submitted: 5 });
  assert.deepEqual(data.breakdowns.ats, [
    { label: 'ashby', count: 30 },
    { label: 'greenhouse', count: 20 },
    { label: 'other', count: 2 },
  ]);
  assert.equal(data.privacy.minimumSegmentCount, 3);
  assert.equal(JSON.stringify(data).includes('installation_hash'), false);
  // Interviews are collected but never public: no metric, no outcome segment.
  assert.equal('interviews' in data.metrics, false);
  assert.doesNotMatch(JSON.stringify(data), /interview/i);
  for (const query of db.queries) {
    assert.doesNotMatch(query, /SELECT\s+\*/i);
    assert.doesNotMatch(query, /installation_hash\s+AS/i);
    assert.doesNotMatch(query, /COUNT\(\*\)\s+FROM\s+public_installations/i);
  }
  assert.ok(db.queries.some((query) => /public_stats_lifetime/i.test(query)));
});

test('event aggregation stores only an HMAC installation hash and bounded dimensions', async () => {
  const db = writeDb();
  await recordPublicAggregate(db, {
    installationId: '11111111-1111-4111-8111-111111111111',
    event: 'application_submitted',
    properties: { ats: 'ashby' },
  }, 'test-signing-secret-with-sufficient-length', new Date('2026-08-14T00:00:00Z'));
  const serialized = JSON.stringify(db.writes);
  assert.equal(serialized.includes('11111111-1111-4111-8111-111111111111'), false);
  assert.equal(serialized.includes('ashby'), true);
  assert.ok(db.writes.length >= 3);
  assert.ok(db.writes.some((write) => /public_stats_lifetime/i.test(write.query)));
});

test('logged-after-the-fact submissions still count as submitted applications', async () => {
  const db = writeDb();
  await recordPublicAggregate(db, {
    installationId: '11111111-1111-4111-8111-111111111111',
    event: 'application_submitted',
    properties: { ats: 'greenhouse', entryOrigin: 'logged', fillMetricsSource: 'answer_keys', telemetrySupplied: false },
  }, 'test-signing-secret-with-sufficient-length', new Date('2026-08-14T00:00:00Z'));
  const serialized = JSON.stringify(db.writes);
  assert.equal(serialized.includes('applications_submitted'), true);
  assert.equal(serialized.includes('greenhouse'), true);
});

test('public endpoint exposes only aggregate output and cache policy', async () => {
  const response = await worker.fetch(new Request('https://relay.example.com/api/public-stats'), { PUBLIC_STATS_DB: readDb() });
  assert.equal(response.status, 200);
  // 15 minutes, or less when a week or month rollover is closer (see the rollover test).
  const sMaxAge = Number(/s-maxage=(\d+)/.exec(response.headers.get('cache-control'))?.[1]);
  assert.ok(sMaxAge > 0 && sMaxAge <= 900);
  const body = await response.text();
  assert.equal(body.includes('installation_hash'), false);
  assert.equal(body.includes('distinct_id'), false);
});

test('public endpoint fails closed without the aggregate store', async () => {
  const response = await worker.fetch(new Request('https://relay.example.com/api/public-stats'), {});
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'stats_unavailable' });
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('public stats groups verified submissions by Monday week and calendar month', async () => {
  const db = readDb();
  const data = await buildPublicStats(db, new Date('2026-08-14T00:00:00Z'));
  assert.deepEqual(data.periods.weekly, [
    { start: '2026-08-03', assessed: 40, submitted: 11 },
    { start: '2026-08-10', assessed: 35, submitted: 13 },
  ]);
  assert.deepEqual(data.periods.monthly, [
    { start: '2026-07-01', assessed: 120, submitted: 44 },
    { start: '2026-08-01', assessed: 75, submitted: 24 },
  ]);
  // Lower bounds come from `now`, not SQL 'now': Monday 2026-05-25 (12 weeks) and 2025-09-01 (12 months).
  assert.deepEqual(db.binds.find(({ query }) => /weekday 0/.test(query)).values, ['2026-05-25']);
  assert.deepEqual(db.binds.find(({ query }) => /substr\(day, 1, 7\)/.test(query)).values, ['2025-09-01']);
  for (const { query } of db.binds) assert.doesNotMatch(query, /installation|outcome|interview/i);
});

test('period totals keep empty calendar periods and always end on the current one', async () => {
  const db = readDb({
    weekly: result([{ start: '2026-07-20', assessed: 9, submitted: 4 }, { start: '2026-08-03', assessed: 5, submitted: 2 }]),
    monthly: result([]),
  });
  // Monday 2026-08-10, 00:30 UTC: no data yet this week.
  const data = await buildPublicStats(db, new Date('2026-08-10T00:30:00Z'));
  assert.deepEqual(data.periods.weekly, [
    { start: '2026-07-20', assessed: 9, submitted: 4 },
    { start: '2026-07-27', assessed: 0, submitted: 0 },
    { start: '2026-08-03', assessed: 5, submitted: 2 },
    { start: '2026-08-10', assessed: 0, submitted: 0 },
  ]);
  // No data at all: an empty list, so the page shows its waiting state instead of a lone zero bar.
  assert.deepEqual(data.periods.monthly, []);
});

test('period starts are Monday weeks and calendar months across a year boundary', () => {
  const sunday = new Date('2026-01-04T23:59:00Z');
  const weeks = periodStarts(sunday, 'week');
  assert.equal(weeks.length, 12);
  assert.equal(weeks.at(-1), '2025-12-29');
  assert.equal(weeks[0], '2025-10-13');
  for (const start of weeks) assert.equal(new Date(`${start}T00:00:00Z`).getUTCDay(), 1);
  const months = periodStarts(sunday, 'month');
  assert.equal(months[0], '2025-02-01');
  assert.equal(months.at(-1), '2026-01-01');
});

test('cached stats never outlive a week or month rollover', () => {
  // Wednesday midday: the next boundary is Monday, far away, so the normal 15 minutes apply.
  assert.equal(publicStatsCacheControl(new Date('2026-12-16T12:00:00Z')), 'public, max-age=60, s-maxage=900, stale-while-revalidate=3600');
  // Sunday 23:50 UTC: ten minutes to the new week; fresh for 600 s, nothing stale after.
  assert.equal(secondsUntilPeriodRollover(new Date('2026-12-20T23:50:00Z')), 600);
  assert.equal(publicStatsCacheControl(new Date('2026-12-20T23:50:00Z')), 'public, max-age=60, s-maxage=600, stale-while-revalidate=0');
  // Sunday 23:00 UTC: fresh 900 s, stale only up to the boundary (3600 - 900).
  assert.equal(publicStatsCacheControl(new Date('2026-12-20T23:00:00Z')), 'public, max-age=60, s-maxage=900, stale-while-revalidate=2700');
  // A month that starts mid-week (Fri 2027-01-01) is a boundary too.
  assert.equal(secondsUntilPeriodRollover(new Date('2026-12-31T23:59:30Z')), 30);
  assert.equal(publicStatsCacheControl(new Date('2026-12-31T23:59:30Z')), 'public, max-age=30, s-maxage=30, stale-while-revalidate=0');
  // Right after a boundary the next one is a full week away.
  assert.equal(secondsUntilPeriodRollover(new Date('2026-12-21T00:00:00Z')), 7 * 86400);
});
