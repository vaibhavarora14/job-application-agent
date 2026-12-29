import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { nowIso, openDb } from '../db.mjs';
import { enqueue } from '../queue.mjs';
import { CLOUD_ROOT } from '../paths.mjs';
import { assessEnqueueCap } from '../round.mjs';
import { getProfile } from '../skill.mjs';
import { fetchAshbyBoard } from './ashby.mjs';
import { fetchGreenhouseBoard } from './greenhouse.mjs';
import { fetchLeverBoard } from './lever.mjs';
import { rankJobs } from './rank.mjs';

export async function loadBoards(env = process.env) {
  const file = env.CLOUD_BOARDS_PATH || join(CLOUD_ROOT, 'boards.json');
  const boards = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(boards)) throw new Error('boards.json must be an array.');
  return boards;
}

export async function discoverBoards({ fetchImpl = fetch, env = process.env, roundId = null, count = null } = {}) {
  const db = openDb(env);
  const insert = db.prepare(`INSERT INTO jobs (id, company, role, title, description, url, employer_job_id, application_channel, discovery_source, locations, salary_maximum, salary_currency, work_mode, questions_json, raw_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(url) DO UPDATE SET
      description = excluded.description,
      questions_json = excluded.questions_json`);
  const boards = await loadBoards(env);
  // Fetch every board, rank against stored targeting, then enqueue at most 5× remaining slots.
  const assessCap = assessEnqueueCap(roundId, count, env);
  const stored = getProfile(env);
  const profile = stored.configured ? stored.profile : null;
  let found = 0;
  let inserted = 0;
  let assessEnqueued = 0;
  const errors = [];
  const pool = [];
  for (const board of boards) {
    try {
      const jobs = await fetchBoard(board, fetchImpl);
      found += jobs.length;
      pool.push(...jobs);
    } catch (error) {
      errors.push({ slug: board.slug, error: error.message });
    }
  }
  for (const job of rankJobs(pool, profile)) {
    if (assessEnqueued >= assessCap) break;
    const existed = db.prepare('SELECT id FROM jobs WHERE url = ?').get(job.url);
    if (existed) continue;
    insert.run(
      job.id, job.company, job.role, job.title, job.description, job.url, job.employerJobId,
      job.applicationChannel, job.discoverySource, JSON.stringify(job.locations),
      job.salaryMaximum, job.salaryCurrency, job.workMode,
      job.questions ? JSON.stringify(job.questions) : null,
      job.raw ? JSON.stringify(job.raw) : null,
      nowIso(),
    );
    inserted += 1;
    enqueue('assess', { jobId: job.id, roundId }, env);
    assessEnqueued += 1;
  }
  return { boards: boards.length, found, inserted, assessEnqueued, errors };
}

async function fetchBoard(board, fetchImpl) {
  if (board.channel === 'greenhouse') return fetchGreenhouseBoard(board.slug, board.company, fetchImpl);
  if (board.channel === 'lever') return fetchLeverBoard(board.slug, board.company, fetchImpl);
  if (board.channel === 'ashby') return fetchAshbyBoard(board.slug, board.company, fetchImpl);
  throw new Error(`Unsupported board channel: ${board.channel}`);
}
