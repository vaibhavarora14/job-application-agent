import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createMemoryD1, hasNodeSqlite } from './d1-mock.mjs';

const sqliteTest = hasNodeSqlite ? test : test.skip;
const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url));
const guidePath = fileURLToPath(new URL('../COMMUNITY_SOURCE_MODERATION.md', import.meta.url));

// Runs the statements exactly as written in the moderation guide (#451), so the guide cannot drift
// from the schema or from the rules it states.
async function batchStatements() {
  const guide = (await readFile(guidePath, 'utf8')).replace(/\r\n/g, '\n'); // Windows checkouts use CRLF
  const start = guide.indexOf('## Review the backlog in batches (#451)');
  assert.ok(start >= 0, 'guide has the #451 batch section');
  const section = guide.slice(start);
  const statements = {};
  for (const match of section.matchAll(/^### (.+)\n(?:(?!^#)[\s\S])*?```sql\n([\s\S]*?)```/gm)) statements[match[1].trim()] = match[2];
  for (const name of ['Publish the approved jobs', 'Reject the jobs that failed a rule', 'Check which jobs changed', 'Undo a batch', 'Set a wrongly rejected job back to waiting']) {
    assert.ok(statements[name], `guide has a statement under "${name}"`);
  }
  return statements;
}

async function freshDb() {
  const db = createMemoryD1();
  for (const file of (await readdir(migrationsDir)).filter((name) => name.endsWith('.sql')).sort()) {
    await db.exec(await readFile(join(migrationsDir, file), 'utf8'));
  }
  return db;
}

const JOBS = [
  ['community-job-0000000000000001', 'https://jobs.ashbyhq.com/example/00000000-0000-4000-8000-000000000001', 'https://jobs.ashbyhq.com/example', 'Example Co', 'Software Engineer', 'ashby'],
  ['community-job-0000000000000002', 'https://job-boards.greenhouse.io/example/jobs/1000000002', 'https://job-boards.greenhouse.io/example', 'Example Co', 'Backend Engineer', 'greenhouse'],
  ['community-job-0000000000000003', 'https://jobs.lever.co/example/00000000-0000-4000-8000-000000000003', 'https://jobs.lever.co/example', 'Example Co', 'Data Engineer', 'lever'],
  ['community-job-0000000000000004', 'https://apply.workable.com/example/j/ABCDEF0004', 'https://apply.workable.com/example', 'Other Co', 'Designer', 'workable'],
];

function seed(db, overrides = {}) {
  const insert = db.database.prepare(`
    INSERT INTO community_jobs (
      job_id, canonical_url, company, role, application_channel, discovery_source, provider_url,
      publication_status, review_status, published_at, first_seen_at, last_seen_at,
      first_skill_version, last_skill_version, liveness_status, last_checked_at, closed_at
    ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'unreviewed', ?, '2026-12-20T00:00:00.000Z', '2026-12-21T00:00:00.000Z',
      '3.8.26', '3.8.26', ?, ?, ?)
  `);
  for (const [id, url, provider, company, role, channel] of JOBS) {
    const row = { url, provider, company, role, status: 'pending', publishedAt: null, liveness: 'unknown', checkedAt: null, closedAt: null, ...overrides[id] };
    insert.run(id, row.url, row.company, row.role, channel, row.provider, row.status, row.publishedAt, row.liveness, row.checkedAt, row.closedAt);
  }
}

const state = (db) => Object.fromEntries(db.database.prepare(`
  SELECT job_id, publication_status, review_status, published_at, rejected_at, liveness_status, last_checked_at, closed_at
  FROM community_jobs ORDER BY job_id
`).all().map((row) => [row.job_id.slice(-1), row]));
const returned = (db, statement) => db.database.prepare(statement).all().map((row) => row.job_id.slice(-1)).sort();
const count = (db) => db.database.prepare('SELECT COUNT(*) AS n FROM community_jobs').get().n;
const job = (n) => `community-job-000000000000000${n}`;

sqliteTest('batch publish changes only checked, still-waiting jobs, returns them and never backdates published_at', async () => {
  const sql = await batchStatements();
  const db = await freshDb();
  seed(db, { [job(2)]: { company: 'Renamed After Check' } });
  const before = new Date().toISOString();
  assert.deepEqual(returned(db, sql['Publish the approved jobs']), ['1'], 'job 2 changed after the check and is skipped, not overwritten');
  const rows = state(db);
  assert.equal(rows[1].publication_status, 'published');
  assert.equal(rows[1].review_status, 'maintainer-reviewed');
  assert.ok(rows[1].published_at >= before, 'published_at is the moment of publishing');
  assert.equal(rows[2].publication_status, 'pending');
  assert.equal(rows[3].publication_status, 'pending', 'not in the approved list');
  assert.equal(count(db), 4, 'nothing deleted');
  assert.deepEqual(returned(db, sql['Publish the approved jobs']), [], 'running it again changes nothing');

  for (const [field, value] of [['url', 'https://jobs.ashbyhq.com/example/00000000-0000-4000-8000-0000000000ff'], ['provider', 'https://jobs.ashbyhq.com/other'], ['role', 'Staff Engineer']]) {
    const changed = await freshDb();
    seed(changed, { [job(1)]: { [field]: value } });
    assert.deepEqual(returned(changed, sql['Publish the approved jobs']), ['2'], `a job whose ${field} changed after the check is skipped`);
    assert.equal(state(changed)[1].publication_status, 'pending');
  }
});

sqliteTest('a job published once before keeps its first publication day when published again', async () => {
  const sql = await batchStatements();
  const db = await freshDb();
  seed(db, { [job(1)]: { publishedAt: '2026-12-01T09:00:00.000Z' } });
  assert.deepEqual(returned(db, sql['Publish the approved jobs']), ['1', '2']);
  assert.equal(state(db)[1].published_at, '2026-12-01T09:00:00.000Z');
});

sqliteTest('batch reject changes only waiting jobs; a job published meanwhile stays published', async () => {
  const sql = await batchStatements();
  const db = await freshDb();
  seed(db);
  assert.deepEqual(returned(db, sql['Reject the jobs that failed a rule']), ['3']);
  assert.equal(state(db)[3].publication_status, 'rejected');

  const db2 = await freshDb();
  seed(db2, { [job(3)]: { status: 'published', publishedAt: '2026-12-22T10:00:00.000Z' } });
  assert.deepEqual(returned(db2, sql['Reject the jobs that failed a rule']), []);
  assert.equal(state(db2)[3].publication_status, 'published');
});

sqliteTest('undo sets only the saved published jobs back to rejected; recheck sets a rejected job waiting and clears its open-check', async () => {
  const sql = await batchStatements();
  const db = await freshDb();
  seed(db, { [job(4)]: { status: 'published', publishedAt: '2026-12-10T00:00:00.000Z' } });
  const published = returned(db, sql['Publish the approved jobs']);
  assert.deepEqual(published, ['1', '2'], 'the saved list is what the statement returned');
  db.database.prepare(sql['Reject the jobs that failed a rule']).all();
  assert.deepEqual(db.database.prepare(sql['Check which jobs changed']).all().map((row) => row.publication_status), ['published', 'published']);
  db.database.prepare(`UPDATE community_jobs SET liveness_status = 'closed', last_checked_at = '2026-12-31T00:00:00.000Z', closed_at = '2026-12-31T00:00:00.000Z' WHERE job_id IN ('${job(1)}', '${job(3)}')`).run();
  const publishedAt = state(db)[1].published_at;

  assert.deepEqual(returned(db, sql['Undo a batch']), ['1', '2']);
  let rows = state(db);
  assert.equal(rows[1].publication_status, 'rejected');
  assert.equal(rows[2].publication_status, 'rejected');
  assert.equal(rows[1].published_at, publishedAt, 'history kept');
  assert.equal(rows[3].publication_status, 'rejected', 'the batch rejection stays rejected');
  assert.equal(rows[4].publication_status, 'published', 'a published job outside the saved list is not touched');

  assert.equal(db.database.prepare(sql['Set a wrongly rejected job back to waiting']).run().changes, 1);
  rows = state(db);
  assert.equal(rows[3].publication_status, 'pending');
  assert.equal(rows[3].review_status, 'unreviewed');
  assert.equal(rows[3].liveness_status, 'unknown');
  assert.equal(rows[3].last_checked_at, null);
  assert.equal(rows[3].closed_at, null);
  assert.ok(rows[3].rejected_at, 'rejected_at kept as history');
  assert.equal(db.database.prepare(sql['Set a wrongly rejected job back to waiting']).run().changes, 0, 'only a rejected job changes');
  assert.equal(count(db), 4, 'nothing deleted');
});
