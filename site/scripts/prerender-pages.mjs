// Post-build step: render public documents once with the built Worker and write them to
// dist/client/__prerendered/, where the Worker serves them without SSR
// (lib/prerendered-pages.mjs; issue #288, Workers Free = 10 ms CPU per request).
//
//   node scripts/prerender-pages.mjs                      static pages + the job 404
//   JOBS_PRERENDER_FEED=<https url of /v1/jobs/live> …    plus every open role in the feed
//
// deploy-site.yml sets JOBS_PRERENDER_FEED for the build it deploys; tests and local
// builds stay offline. A feed failure only skips the job pages (they fall back to SSR);
// a failed static page fails the build, because its SSR would fail the same way.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
// The stand-ins for `cloudflare:workers` that let Node import the built Worker.
import '../tests/support/cloudflare-workers-loader.mjs';
import { setCloudflareTestEnv } from '../tests/support/cloudflare-test-env.mjs';
import { locationRecordFor } from '../lib/job-location-lookup.mjs';
import { LOCATION_RECORD_MAX_AGE_MS, attachLocationRecord } from '../lib/job-locations.mjs';
import { jobSlug, liveJobWireRecord, validateLiveJobs } from '../lib/live-jobs.mjs';
import {
  JOB_NOT_FOUND_FILE,
  PLACEHOLDER_CHECKED_AT,
  PLACEHOLDER_DATES,
  PLACEHOLDER_SLUG,
  encodePrerendered,
  jobPageFile,
  staticPageTargets,
} from '../lib/prerendered-pages.mjs';

/** Workers Free allows 20,000 static assets per version; leave room for the rest. */
const MAX_JOB_PAGES = 10_000;
const PAGE_SIZE = 100;
const ORIGIN = 'https://prerender.invalid';
const FEED_PATH = '/v1/jobs/live';
// vinext streams metadata into <body> for browsers and puts it in <head> for crawlers that
// do not run scripts. The stored copy serves both, so it uses the <head> form.
const USER_AGENT = 'Bingbot (jobappagent build prerender)';

/**
 * Every open role in the live feed, validated with the rules the site applies to it.
 * @param {string} feedUrl
 * @param {{ fetcher?: typeof fetch }} [options]
 */
export async function fetchOpenJobs(feedUrl, { fetcher = fetch } = {}) {
  if (new URL(feedUrl).protocol !== 'https:') throw new Error('JOBS_PRERENDER_FEED must be an https URL');
  const jobs = new Map();
  const cursors = new Set();
  let cursor = null;
  do {
    const url = new URL(feedUrl);
    url.searchParams.set('limit', String(PAGE_SIZE));
    url.searchParams.set('status', 'open');
    if (cursor) url.searchParams.set('cursor', cursor);
    const response = await fetcher(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`jobs feed answered ${response.status}`);
    const page = validateLiveJobs(await response.json());
    if (!page.ok) throw new Error('jobs feed returned an invalid page');
    for (const job of page.data.jobs) jobs.set(job.jobId, job);
    cursor = page.data.nextCursor;
    if (cursor && cursors.has(cursor)) throw new Error('jobs feed repeated a cursor');
    cursors.add(cursor);
  } while (cursor);
  return [...jobs.values()];
}

/** Bindings for the build-time renders: the feed, and no assets (so SSR always runs). */
function renderBindings(jobs) {
  const records = jobs.map((job) => ({
    ...liveJobWireRecord(job),
    livenessStatus: 'open',
    lastCheckedAt: PLACEHOLDER_CHECKED_AT,
    closedAt: null,
  }));
  return {
    COMMUNITY_JOBS_LIVE_UPSTREAM: `${ORIGIN}${FEED_PATH}`,
    ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) },
    TELEMETRY: {
      async fetch(request) {
        const start = Number(new URL(request.url).searchParams.get('cursor') ?? 0);
        const next = start + PAGE_SIZE < records.length ? String(start + PAGE_SIZE) : null;
        return Response.json({ version: 1, jobs: records.slice(start, start + PAGE_SIZE), nextCursor: next, meta: { newestLastCheckedAt: null } });
      },
    },
  };
}

const count = (text, part) => text.split(part).length - 1;

/** Why a rendered job page cannot be served from a file, or null when it can. */
export function jobPageProblem(status, body) {
  if (status !== 200) return `status ${status}`;
  // A role without a valid location renders no JobPosting (live-jobs.mjs); its page then
  // carries no live dates, so it is stored as is.
  if (!body.includes('"@type":"JobPosting"')) {
    return count(body, PLACEHOLDER_CHECKED_AT.slice(0, 5)) === 0 ? null : 'unexpected placeholder date';
  }
  const modified = count(body, PLACEHOLDER_DATES.dateModified);
  const through = count(body, PLACEHOLDER_DATES.validThrough);
  if (modified === 0 || through === 0) return 'placeholder dates missing';
  if (count(body, PLACEHOLDER_CHECKED_AT.slice(0, 5)) !== modified + through) return 'unexpected placeholder date';
  return null;
}

/**
 * When the page's content stops being what SSR would render, or undefined when it already
 * depends on the clock (an employer publish date in the future) and must not be stored.
 * @returns {Promise<number | null | undefined>}
 */
async function jobPageExpiry(job, now) {
  const record = await locationRecordFor(job.jobId);
  const { location } = attachLocationRecord(job, record, now);
  if (!location) return null;
  if (location.postedAt && Date.parse(location.postedAt) > now) return undefined;
  return Date.parse(record.checkedAt) + LOCATION_RECORD_MAX_AGE_MS;
}

/**
 * Render everything; returns file path → file content.
 * @param {{
 *   worker: { fetch: (request: Request, env: object, ctx: object) => Promise<Response> },
 *   platformIds: string[],
 *   jobs?: object[],
 *   now?: number,
 *   warn?: (message: string) => void,
 * }} input
 */
export async function renderPrerenderedFiles({ worker, platformIds, jobs = [], now = Date.now(), warn = console.warn }) {
  const env = renderBindings(jobs);
  const restore = setCloudflareTestEnv(env);
  const render = async (path, host = 'jobappagent.com') => {
    const response = await worker.fetch(
      new Request(`${ORIGIN}${path}`, { headers: { accept: 'text/html', 'x-forwarded-host': host, 'user-agent': USER_AGENT } }),
      env,
      { waitUntil() {}, passThroughOnException() {} },
    );
    return { response, body: await response.text() };
  };
  const files = new Map();
  try {
    for (const { path, host, file } of staticPageTargets(platformIds)) {
      const { response, body } = await render(path, host);
      if (response.status !== 200) throw new Error(`prerender ${host}${path}: status ${response.status}`);
      files.set(file, encodePrerendered(response, body));
    }
    const missing = await render(`/jobs/${PLACEHOLDER_SLUG}`);
    if (missing.response.status !== 404 || !missing.body.includes(PLACEHOLDER_SLUG)) {
      throw new Error(`prerender job 404: status ${missing.response.status}`);
    }
    files.set(JOB_NOT_FOUND_FILE, encodePrerendered(missing.response, missing.body));

    if (jobs.length > MAX_JOB_PAGES) warn(`prerender: ${jobs.length} open roles, storing the first ${MAX_JOB_PAGES}`);
    for (const job of jobs.slice(0, MAX_JOB_PAGES)) {
      const expires = await jobPageExpiry(job, now);
      if (expires === undefined) continue;
      const { response, body } = await render(`/jobs/${jobSlug(job)}`);
      const problem = jobPageProblem(response.status, body);
      if (problem) warn(`prerender: skipped ${job.jobId} (${problem})`);
      else files.set(jobPageFile(job), encodePrerendered(response, body, { expires }));
    }
  } finally {
    restore();
  }
  return files;
}

async function main() {
  const dist = new URL('../dist/', import.meta.url);
  const catalog = JSON.parse(await readFile(new URL('../../job-application-agent/platforms.json', import.meta.url), 'utf8'));
  const { default: worker } = await import(new URL('server/index.js', dist).href);

  let jobs = [];
  const feed = process.env.JOBS_PRERENDER_FEED?.trim();
  if (feed) {
    try {
      jobs = await fetchOpenJobs(feed);
    } catch (error) {
      // GitHub Actions shows ::warning:: on the run; the deploy goes ahead with SSR.
      console.log(`::warning::Job pages not prerendered: ${error instanceof Error ? error.message : error}`);
    }
  }

  const started = performance.now();
  const files = await renderPrerenderedFiles({ worker, jobs, platformIds: catalog.platforms.map((platform) => platform.id) });
  const client = new URL('client/', dist);
  await rm(new URL('__prerendered/', client), { recursive: true, force: true });
  let bytes = 0;
  for (const [file, text] of files) {
    const target = fileURLToPath(new URL(`.${file}`, client));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
    bytes += text.length;
  }
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  console.log(`  Prerendered ${files.size} documents (${jobs.length} open roles in feed, ${(bytes / 1e6).toFixed(1)} MB) in ${seconds}s.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
