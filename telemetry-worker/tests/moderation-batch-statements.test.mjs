import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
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
  const end = guide.indexOf('\n## ', start + 1);
  const section = guide.slice(start, end < 0 ? undefined : end);
  const statements = {};
  for (const match of section.matchAll(/^### (.+)\n(?:(?!^#)[\s\S])*?```sql\n([\s\S]*?)```/gm)) statements[match[1].trim()] = match[2];
  for (const name of ['Save the batch time', 'Build the saved list', 'Publish the approved jobs', 'Reject the jobs that failed a rule', 'Check which jobs changed', 'Undo a batch', 'Set a wrongly rejected job back to waiting']) {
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
      publication_status, review_status, published_at, reviewed_at, first_seen_at, last_seen_at,
      first_skill_version, last_skill_version, liveness_status, last_checked_at, closed_at
    ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'unreviewed', ?, ?, '2026-12-20T00:00:00.000Z', '2026-12-21T00:00:00.000Z',
      '3.8.26', '3.8.26', ?, ?, ?)
  `);
  for (const [id, url, provider, company, role, channel] of JOBS) {
    const row = { url, provider, company, role, status: 'pending', publishedAt: null, reviewedAt: null, liveness: 'unknown', checkedAt: null, closedAt: null, ...overrides[id] };
    insert.run(id, row.url, row.company, row.role, channel, row.provider, row.status, row.publishedAt, row.reviewedAt, row.liveness, row.checkedAt, row.closedAt);
  }
}

const state = (db) => Object.fromEntries(db.database.prepare(`
  SELECT job_id, publication_status, review_status, published_at, rejected_at, liveness_status, last_checked_at, closed_at
  FROM community_jobs ORDER BY job_id
`).all().map((row) => [row.job_id.slice(-1), row]));
const returned = (db, statement) => db.database.prepare(statement).all().map((row) => row.job_id.slice(-1)).sort();
const count = (db) => db.database.prepare('SELECT COUNT(*) AS n FROM community_jobs').get().n;
const job = (n) => `community-job-000000000000000${n}`;
const batchTime = (db, sql) => db.database.prepare(sql['Save the batch time']).get().batch_time;
const replaced = (text, from, to) => {
  assert.ok(text.includes(from), `statement contains ${from}`);
  return text.replace(from, to);
};
// The saved list, built with the guide's statement for all jobs approved for publishing and the batch's start time.
const savedPairs = (db, sql, started, ids = [1, 2]) => {
  let build = replaced(sql['Build the saved list'], "reviewed_at >= '1970-01-01T00:00:00.000Z'", `reviewed_at >= '${started}'`);
  build = replaced(build, `'${job(1)}', '${job(2)}'`, ids.map((n) => `'${job(n)}'`).join(', '));
  return db.database.prepare(build).all().map((row) => [row.job_id, row.reviewed_at]);
};
const publishPairs = (db, sql) => db.database.prepare(sql['Publish the approved jobs']).all().map((row) => [row.job_id, row.reviewed_at]);
const missingFrom = (saved, pairs) => pairs.filter(([id, at]) => !saved.some(([s, t]) => s === id && t === at));
// The guide's cross-check: the built list must equal the returned pairs both ways.
const crossCheck = (built, pairs) => ({ missing: missingFrom(built, pairs).map(([id]) => id.slice(-1)), extra: missingFrom(pairs, built).map(([id]) => id.slice(-1)) });
const EXAMPLE_PAIRS = `  ('${job(1)}', '1970-01-01T00:00:00.000Z'),\n  ('${job(2)}', '1970-01-01T00:00:00.000Z'))`;
const undoWith = (sql, pairs) => replaced(sql['Undo a batch'], EXAMPLE_PAIRS, `${pairs.map(([id, at]) => `  ('${id}', '${at}')`).join(',\n')})`);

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

  for (const [field, value] of [['url', 'https://jobs.lever.co/example/00000000-0000-4000-8000-0000000000ff'], ['provider', 'https://jobs.lever.co/other'], ['company', 'Renamed After Check'], ['role', 'Staff Engineer']]) {
    const changed = await freshDb();
    seed(changed, { [job(3)]: { [field]: value } });
    assert.deepEqual(returned(changed, sql['Reject the jobs that failed a rule']), [], `a job whose ${field} changed after the check is not rejected`);
    assert.equal(state(changed)[3].publication_status, 'pending');
  }
});

sqliteTest('undo sets only the saved published jobs back to rejected; recheck sets a rejected job waiting and clears its open-check', async () => {
  const sql = await batchStatements();
  const db = await freshDb();
  seed(db, { [job(4)]: { status: 'published', publishedAt: '2026-12-10T00:00:00.000Z', reviewedAt: '2026-12-10T00:00:00.000Z' } });
  const started = batchTime(db, sql);
  const published = publishPairs(db, sql);
  assert.deepEqual(published.map(([id]) => id.slice(-1)).sort(), ['1', '2'], 'publishing returns the jobs it changed');
  db.database.prepare(sql['Reject the jobs that failed a rule']).all();
  const saved = savedPairs(db, sql, started, [1, 2, 3, 4]);
  assert.deepEqual(saved.map(([id]) => id.slice(-1)), ['1', '2'], 'job 3 (rejected by this batch) and job 4 (published before it started) stay off the saved list');
  const checked = db.database.prepare(sql['Check which jobs changed']).all();
  assert.deepEqual(checked.map((row) => [row.job_id, row.publication_status, row.reviewed_at]), saved.map(([id, at]) => [id, 'published', at]), 'the check shows status and review time');
  assert.deepEqual(crossCheck(saved, published), { missing: [], extra: [] }, 'the built list equals the returned pairs');
  db.database.prepare(`UPDATE community_jobs SET liveness_status = 'closed', last_checked_at = '2026-12-31T00:00:00.000Z', closed_at = '2026-12-31T00:00:00.000Z', published_at = '2026-12-05T00:00:00.000Z' WHERE job_id IN ('${job(1)}', '${job(3)}')`).run();

  assert.deepEqual(returned(db, sql['Undo a batch']), [], 'the example pairs match no job');
  await sleep(3); // people take seconds between statements; keep the review times apart
  assert.deepEqual(returned(db, undoWith(sql, saved)), ['1', '2']);
  const reviewed = Object.fromEntries(db.database.prepare('SELECT job_id, reviewed_at FROM community_jobs').all().map((row) => [row.job_id, row.reviewed_at]));
  assert.ok(saved.every(([id, at]) => reviewed[id] > at), 'undo records a new review time');
  let rows = state(db);
  assert.equal(rows[1].publication_status, 'rejected');
  assert.equal(rows[2].publication_status, 'rejected');
  assert.equal(rows[1].published_at, '2026-12-05T00:00:00.000Z', 'history kept');
  assert.equal(rows[3].publication_status, 'rejected', 'the batch rejection stays rejected');
  assert.equal(rows[4].publication_status, 'published', 'a published job outside the saved list is not touched');
  assert.deepEqual(returned(db, undoWith(sql, saved)), [], 'running undo again changes nothing');

  assert.deepEqual(returned(db, sql['Set a wrongly rejected job back to waiting']), ['3']);
  rows = state(db);
  assert.equal(rows[3].publication_status, 'pending');
  assert.equal(rows[3].review_status, 'unreviewed');
  assert.equal(rows[3].liveness_status, 'unknown');
  assert.equal(rows[3].last_checked_at, null);
  assert.equal(rows[3].closed_at, null);
  assert.equal(rows[3].published_at, '2026-12-05T00:00:00.000Z', 'published_at kept as history');
  assert.ok(rows[3].rejected_at, 'rejected_at kept as history');
  assert.deepEqual(returned(db, sql['Set a wrongly rejected job back to waiting']), [], 'only a rejected job changes');
  assert.equal(count(db), 4, 'nothing deleted');
});

sqliteTest('undo and Reject 42 never reject a waiting job, and a link correction keeps the job undoable', async () => {
  const sql = await batchStatements();
  const db = await freshDb();
  seed(db);
  const started = batchTime(db, sql);
  db.database.prepare(sql['Publish the approved jobs']).all();
  const saved = savedPairs(db, sql, started);
  db.database.prepare(`UPDATE community_jobs SET publication_status = 'pending' WHERE job_id = '${job(2)}'`).run();
  db.database.prepare(`UPDATE community_jobs SET canonical_url = 'https://jobs.ashbyhq.com/example/00000000-0000-4000-8000-0000000000aa' WHERE job_id = '${job(1)}'`).run();
  assert.deepEqual(returned(db, undoWith(sql, saved.filter(([id]) => id === job(2)))), [], 'Reject 42 on a waiting job changes nothing');
  assert.deepEqual(returned(db, undoWith(sql, [[job(1), '2099-01-01T00:00:00.000Z']])), [], 'only the exact saved review time matches');
  assert.deepEqual(returned(db, undoWith(sql, saved)), ['1'], 'a job whose link was corrected is still taken back');
  assert.equal(state(db)[2].publication_status, 'pending');
});

sqliteTest('a statement that stopped answering but committed is still on the saved list', async () => {
  const sql = await batchStatements();
  const db = await freshDb();
  seed(db);
  const started = batchTime(db, sql);
  db.database.prepare(sql['Publish the approved jobs']).run(); // committed, but the operator never saw the returned rows
  assert.deepEqual(crossCheck(savedPairs(db, sql, started), []), { missing: [], extra: ['1', '2'] }, 'the build at the stop shows the lost output as extra pairs for that statement\'s jobs');
  assert.deepEqual(returned(db, sql['Publish the approved jobs']), [], 'Continue reruns only still-waiting jobs: nothing left');
});

sqliteTest('the saved list is built at the stop; a job published later stays off it and Undo leaves it alone', async () => {
  const sql = await batchStatements();
  const db = await freshDb();
  seed(db, { [job(2)]: { company: 'Stopped Before This Job' } });
  const started = batchTime(db, sql);
  const first = publishPairs(db, sql); // the database stops after job 1
  const atStop = savedPairs(db, sql, started);
  assert.deepEqual(crossCheck(atStop, first), { missing: [], extra: [] }, 'built at once, the list equals the returned pairs');
  db.database.prepare(`UPDATE community_jobs SET company = 'Example Co' WHERE job_id = '${job(2)}'`).run();
  await sleep(3);
  assert.deepEqual(returned(db, sql['Publish the approved jobs']), ['2'], 'a later batch or a maintainer publishes job 2 while the batch waits');
  assert.deepEqual(crossCheck(savedPairs(db, sql, started), first), { missing: [], extra: ['2'] }, 'a late build shows job 2 as an extra pair, so it is caught and left off');
  assert.deepEqual(returned(db, undoWith(sql, atStop)), ['1'], 'Undo batch N with the list recorded at the stop');
  assert.equal(state(db)[2].publication_status, 'published', 'the job published outside the batch is untouched');
});

sqliteTest('a stopped undo is run again only for the jobs it did not change', async () => {
  const sql = await batchStatements();
  const db = await freshDb();
  seed(db);
  const started = batchTime(db, sql);
  db.database.prepare(sql['Publish the approved jobs']).all();
  const saved = savedPairs(db, sql, started);
  await sleep(3);
  db.database.prepare(undoWith(sql, saved.slice(0, 1))).run(); // the undo for job 1 committed, but its output was lost
  const checked = db.database.prepare(sql['Check which jobs changed']).all();
  const notChanged = saved.filter(([id, at]) => checked.some((row) => row.job_id === id && row.reviewed_at === at && row.publication_status === 'published'));
  assert.deepEqual(notChanged.map(([id]) => id.slice(-1)), ['2'], 'the check shows which saved jobs undo has not changed');
  assert.deepEqual(returned(db, undoWith(sql, saved)), ['2'], 'running it again for all saved pairs changes only job 2: job 1 has a new review time');
  assert.equal(state(db)[1].publication_status, 'rejected');
});

sqliteTest('undoing an older batch leaves a job that a later batch published again', async () => {
  const sql = await batchStatements();
  const db = await freshDb();
  seed(db);
  const started = batchTime(db, sql);
  assert.deepEqual(returned(db, sql['Publish the approved jobs']), ['1', '2']);
  const batch1 = savedPairs(db, sql, started);
  await sleep(5);
  assert.deepEqual(returned(db, undoWith(sql, batch1.filter(([id]) => id === job(1)))), ['1'], 'Reject 42 takes job 1 back');
  const recheck = replaced(sql['Set a wrongly rejected job back to waiting'], job(3), job(1));
  assert.deepEqual(returned(db, recheck), ['1']);
  await sleep(5);
  assert.deepEqual(returned(db, sql['Publish the approved jobs']), ['1'], 'a later batch publishes job 1 again');

  assert.deepEqual(returned(db, undoWith(sql, batch1)), ['2'], 'undo batch 1 changes only its own still-published job');
  assert.equal(state(db)[1].publication_status, 'published');
  assert.equal(state(db)[2].publication_status, 'rejected');
});

sqliteTest('the saved list leaves out a job an earlier batch published a moment before the start', async () => {
  const sql = await batchStatements();
  const db = await freshDb();
  seed(db, { [job(2)]: { company: 'Not Yet Approved' } });
  assert.deepEqual(returned(db, sql['Publish the approved jobs']), ['1'], 'an earlier batch publishes job 1');
  db.database.prepare(`UPDATE community_jobs SET company = 'Example Co' WHERE job_id = '${job(2)}'`).run();
  await sleep(3);
  const started = batchTime(db, sql);
  const published = publishPairs(db, sql);
  assert.deepEqual(published.map(([id]) => id.slice(-1)), ['2']);
  const saved = savedPairs(db, sql, started);
  assert.deepEqual(saved.map(([id]) => id.slice(-1)), ['2'], 'job 1 belongs to the earlier batch');
  assert.deepEqual(crossCheck(saved, published), { missing: [], extra: [] });
});

sqliteTest('after a stop, Continue keeps the first start time; a new start time drops a returned pair and is caught', async () => {
  const sql = await batchStatements();
  const db = await freshDb();
  seed(db, { [job(2)]: { company: 'Stopped Before This Job' } });
  const started = batchTime(db, sql);
  const first = publishPairs(db, sql); // the database stops after job 1
  db.database.prepare(`UPDATE community_jobs SET company = 'Example Co' WHERE job_id = '${job(2)}'`).run();
  await sleep(3);
  const wrongStart = batchTime(db, sql); // must not be saved again at Continue
  const continued = publishPairs(db, sql);
  const returnedPairs = [...first, ...continued];
  assert.deepEqual(returnedPairs.map(([id]) => id.slice(-1)), ['1', '2']);

  assert.deepEqual(crossCheck(savedPairs(db, sql, wrongStart), returnedPairs).missing, ['1'], 'the cross-check stops a wrong start time');
  const saved = savedPairs(db, sql, started);
  assert.deepEqual(crossCheck(saved, returnedPairs), { missing: [], extra: [] }, 'with the first start time the lists are equal');
  assert.deepEqual(returned(db, undoWith(sql, saved)), ['1', '2']);
});

sqliteTest('Undo at a stop builds the saved list first; the rejections never started', async () => {
  const sql = await batchStatements();
  const db = await freshDb();
  seed(db, { [job(2)]: { company: 'Stopped Before This Job' } });
  const started = batchTime(db, sql);
  publishPairs(db, sql); // the database stops after job 1; the person replies Undo batch N
  const saved = savedPairs(db, sql, started);
  assert.deepEqual(saved.map(([id]) => id.slice(-1)), ['1']);
  assert.deepEqual(returned(db, undoWith(sql, saved)), ['1']);
  const rows = state(db);
  assert.equal(rows[1].publication_status, 'rejected');
  assert.equal(rows[2].publication_status, 'pending', 'never published, still waiting');
  assert.equal(rows[3].publication_status, 'pending', 'the rejections did not start');
});
