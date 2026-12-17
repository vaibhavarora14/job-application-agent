import { validateCommunityJobs } from './community-jobs.mjs';
export async function loadPublishedJobs(fetcher, signal) {
  const jobs = new Map();
  const cursors = new Set();
  let cursor = null;
  for (let page = 0; page < 200; page++) {
    const query = new URLSearchParams({ limit: '100' });
    if (cursor) query.set('cursor', cursor);
    const response = await fetcher(`/api/community-jobs?${query}`, { signal, headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error('Jobs unavailable');
    const validated = validateCommunityJobs(await response.json());
    if (!validated.ok) throw new Error('Invalid jobs response');
    for (const job of validated.data.jobs) jobs.set(job.jobId, job);
    cursor = validated.data.nextCursor;
    if (!cursor) return [...jobs.values()];
    if (cursors.has(cursor)) throw new Error('Repeated jobs cursor');
    cursors.add(cursor);
  }
  throw new Error('Jobs page limit exceeded');
}
