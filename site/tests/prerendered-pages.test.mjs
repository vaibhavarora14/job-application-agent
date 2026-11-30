import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { jobSlug, openPostingDates } from '../lib/live-jobs.mjs';
import { analyticsConfigResponse } from '../lib/analytics-config.mjs';
import { publicSecurityHeaders } from '../lib/public-boundary.mjs';
import {
  JOB_NOT_FOUND_FILE,
  PLACEHOLDER_CHECKED_AT,
  PLACEHOLDER_DATES,
  PLACEHOLDER_SLUG,
  decodePrerendered,
  encodePrerendered,
  fillJobDates,
  isPrerenderFilePath,
  jobPageFile,
  servePrerendered,
  staticPageFile,
  staticPageTargets,
} from '../lib/prerendered-pages.mjs';
import { fetchOpenJobs, jobPageProblem } from '../scripts/prerender-pages.mjs';

// Issue #288: documents rendered at build time are served before SSR. These tests cover
// which requests qualify and that a job page always follows the live feed.
const ORIGIN = 'https://job-application-agent-site.example.workers.dev';
const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const job = {
  jobId: 'community-job-00112233445566aa',
  url: 'https://jobs.ashbyhq.com/example/1',
  company: 'Example Ünïcode Co',
  role: 'Senior Engineer $& $1',
  applicationChannel: 'ashby',
  discoverySource: 'job-board',
  providerUrl: 'https://jobs.ashbyhq.com/example/1',
  firstSeenAt: '2026-10-01T00:00:00.000Z',
  lastSeenAt: '2026-10-02T00:00:00.000Z',
  contributionCount: 1,
  livenessStatus: 'open',
  lastCheckedAt: '2026-11-29T23:59:00.000Z',
  closedAt: null,
};
const slug = jobSlug(job);
const html = (body, status = 200) => [new Response(null, {
  status,
  headers: { 'content-type': 'text/html; charset=utf-8', link: '</a.css>; rel=preload', vary: 'RSC', 'cache-control': 'no-store', 'x-vinext-cache': 'MISS' },
}), body];
const jobBody = `<html>${PLACEHOLDER_DATES.dateModified} ${PLACEHOLDER_DATES.validThrough}|${PLACEHOLDER_DATES.dateModified} ${PLACEHOLDER_DATES.validThrough}</html>`;

function setup({ files, live = job, lookup } = {}) {
  const stored = new Map(files ?? [
    [jobPageFile(job), encodePrerendered(...html(jobBody))],
    [JOB_NOT_FOUND_FILE, encodePrerendered(...html(`<html>missing ${PLACEHOLDER_SLUG}</html>`, 404))],
    ['/__prerendered/pages/privacy.txt', encodePrerendered(...html('<html>privacy</html>'))],
    ['/__prerendered/pages/home.txt', encodePrerendered(...html('<html>home</html>'))],
    ['/__prerendered/pages/stats-home.txt', encodePrerendered(...html('<html>stats</html>'))],
  ]);
  const lookups = [];
  const reads = [];
  return {
    lookups,
    reads,
    options: {
      now: () => NOW,
      lookupOpenJob: lookup ?? (async (jobId) => { lookups.push(jobId); return { job: jobId === live?.jobId ? live : null }; }),
      assets: {
        async fetch(request) {
          const { pathname } = new URL(request.url);
          reads.push(pathname);
          return stored.has(pathname) ? new Response(stored.get(pathname)) : new Response('Not found', { status: 404 });
        },
      },
    },
  };
}
const get = (path, { method = 'GET', headers = {} } = {}) =>
  new Request(`${ORIGIN}${path}`, { method, headers: { 'x-forwarded-host': 'jobappagent.com', ...headers } });

test('an open job is served from its file with the live record\'s JobPosting dates', async () => {
  const { options } = setup();
  const response = await servePrerendered(get(`/jobs/${slug}?utm_source=x`), options);
  assert.equal(response.status, 200);
  const dates = openPostingDates(job);
  assert.deepEqual(dates, { dateModified: '2026-11-29', validThrough: '2026-12-29' });
  assert.equal(await response.text(), `<html>2026-11-29 2026-12-29|2026-11-29 2026-12-29</html>`);
  assert.equal(response.headers.get('x-cache'), 'PRERENDER');
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('link'), '</a.css>; rel=preload');
  assert.equal(response.headers.get('vary'), 'RSC');
  assert.equal(response.headers.get('cache-control'), 'public, max-age=0, s-maxage=3600, stale-while-revalidate=3600');
  assert.equal(response.headers.get('x-vinext-cache'), null);
  for (const [name, value] of Object.entries(publicSecurityHeaders())) assert.equal(response.headers.get(name), value, name);
});

test('placeholder dates are what the renderer derives and keep the byte length of real ones', () => {
  assert.deepEqual(PLACEHOLDER_DATES, openPostingDates({ lastCheckedAt: PLACEHOLDER_CHECKED_AT }));
  const real = openPostingDates(job);
  for (const name of ['dateModified', 'validThrough']) assert.equal(PLACEHOLDER_DATES[name].length, real[name].length);
  assert.notEqual(PLACEHOLDER_DATES.dateModified, PLACEHOLDER_DATES.validThrough);
  assert.equal(fillJobDates(`a${PLACEHOLDER_DATES.validThrough}b`, real), 'a2026-12-29b');
});

test('a job that is not listed open any more gets the 404 document, never the open page', async () => {
  const cases = {
    'left the open board': null,
    'unchecked for more than 3 days': { ...job, lastCheckedAt: '2026-11-27T11:00:00.000Z' },
    'never checked': { ...job, lastCheckedAt: null },
    'liveness unknown': { ...job, livenessStatus: 'unknown' },
  };
  for (const [name, live] of Object.entries(cases)) {
    const { options, reads } = setup({ lookup: async () => ({ job: live }) });
    const response = await servePrerendered(get(`/jobs/${slug}`), options);
    assert.equal(response.status, 404, name);
    assert.equal(await response.text(), `<html>missing ${slug}</html>`, name);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=0, s-maxage=60', name);
    assert.deepEqual(reads, [JOB_NOT_FOUND_FILE], name);
  }
});

test('anything the file cannot answer falls back to SSR', async () => {
  const path = `/jobs/${slug}`;
  const ssr = async (name, request, extra) => {
    const { options } = setup(extra);
    assert.equal(await servePrerendered(request, options), null, name);
  };
  await ssr('liveness unknown to us', get(path), { lookup: async () => null });
  await ssr('lookup throws', get(path), { lookup: async () => { throw new Error('relay down'); } });
  await ssr('closed record', get(path), { live: { ...job, livenessStatus: 'closed', closedAt: '2026-11-30T00:00:00.000Z' } });
  await ssr('added after the build', get(path), { files: [] });
  for (const field of ['url', 'company', 'role', 'applicationChannel', 'providerUrl', 'discoverySource', 'firstSeenAt']) {
    const live = { ...job, [field]: field === 'firstSeenAt' ? '2026-10-03T00:00:00.000Z' : `${job[field]}x` };
    await ssr(`${field} changed since the build`, get(`/jobs/${jobSlug(live)}`), { live });
  }
  await ssr('old slug of the same job', get(`/jobs/old-name-00112233445566aa`));
  await ssr('slug without an id', get('/jobs/some-page'));
  await ssr('slug with other characters', get('/jobs/Example-00112233445566aa'));
  await ssr('encoded slug', get('/jobs/%3Cscript%3E-00112233445566aa'));
  await ssr('location data expired', get(path), {
    files: [[jobPageFile(job), encodePrerendered(...html(jobBody), { expires: NOW - 1 })]],
  });
  await ssr('file of another format', get(path), { files: [[jobPageFile(job), `${JSON.stringify({ v: 2, status: 200, headers: {} })}\nx`]] });
  await ssr('truncated file', get(path), { files: [[jobPageFile(job), '{"v":1']] });
  await ssr('file with another status', get(path), { files: [[jobPageFile(job), encodePrerendered(...html('x', 500))]] });
  assert.equal(await servePrerendered(get(path), { ...setup().options, assets: undefined }), null);
  assert.equal(await servePrerendered(get(path), { ...setup().options, assets: { fetch: async () => { throw new Error('x'); } } }), null);

  // Same request rules as the edge cache.
  await ssr('client navigation (RSC)', get(path, { headers: { rsc: '1' } }));
  await ssr('prefetch', get('/privacy', { headers: { 'next-router-prefetch': '1' } }));
  await ssr('POST', get('/privacy', { method: 'POST' }));
  await ssr('unknown query', get(`${path}?design=1`));
  await ssr('authorization', get(path, { headers: { authorization: 'Bearer x' } }));
  await ssr('purchase cookie', get('/privacy', { headers: { cookie: 'founding_purchase=1' } }));
  await ssr('not a prerendered path', get('/jobs'));
  await ssr('checkout', get('/checkout/return'));
});

test('a file within its expiry is served, and volatile fields do not change its key', async () => {
  const files = [[jobPageFile(job), encodePrerendered(...html(jobBody), { expires: NOW + 1 })]];
  assert.equal((await servePrerendered(get(`/jobs/${slug}`), setup({ files }).options)).status, 200);
  const rechecked = { ...job, lastSeenAt: '2026-11-30T00:00:00.000Z', contributionCount: 9, lastCheckedAt: '2026-11-30T01:00:00.000Z' };
  assert.equal(jobPageFile(rechecked), jobPageFile(job));
  const response = await servePrerendered(get(`/jobs/${slug}`), setup({ live: rechecked }).options);
  assert.match(await response.text(), /2026-11-30 2026-12-30/);
});

test('HEAD answers without a body', async () => {
  const response = await servePrerendered(get(`/jobs/${slug}`, { method: 'HEAD' }), setup().options);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');
  assert.equal(response.headers.get('x-cache'), 'PRERENDER');
});

test('static pages follow the host rules in proxy.ts and never look a job up', async () => {
  const { options, lookups } = setup();
  const body = async (path, host) => (await servePrerendered(get(path, { headers: { 'x-forwarded-host': host } }), options))?.text() ?? null;
  assert.equal(await body('/', 'jobappagent.com'), '<html>home</html>');
  assert.equal(await body('/', 'www.jobappagent.com:443'), '<html>home</html>');
  assert.equal(await body('/', 'stats.jobappagent.com'), '<html>stats</html>');
  assert.equal(await body('/', 'stats.jobappagent.com, jobappagent.com'), null, 'a list of hosts is left to proxy.ts');
  assert.equal(await body('/privacy', 'jobappagent.com'), '<html>privacy</html>');
  assert.deepEqual(lookups, []);

  assert.equal(staticPageFile('/robots.txt', 'stats.jobappagent.com'), null);
  assert.equal(staticPageFile('/robots.txt', 'jobappagent.com'), '/__prerendered/pages/robots.txt.txt');
  assert.equal(staticPageFile('/community-view', 'jobappagent.com'), null, 'redirects on product hosts');
  assert.equal(staticPageFile('/sitemap.xml', 'jobappagent.com'), null, 'depends on the feed');
  assert.equal(staticPageFile('/platforms/grok', 'jobappagent.com'), '/__prerendered/pages/platforms/grok.txt');
  assert.equal(staticPageFile('/platforms/../x', 'jobappagent.com'), null);
  assert.equal(staticPageFile('/privacy/', 'jobappagent.com'), null);

  const targets = staticPageTargets(['grok']);
  assert.equal(new Set(targets.map((target) => target.file)).size, targets.length, 'one file per target');
  for (const path of ['/', '/privacy', '/terms', '/open-source', '/compare', '/platforms', '/platforms/grok']) {
    assert.ok(targets.some((target) => target.path === path), path);
  }
});

test('file bodies survive the round trip and only files live under the prefix', () => {
  const file = encodePrerendered(...html('line one\nline two {"v":9}\n'), { expires: 5 });
  assert.deepEqual(decodePrerendered(file), {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', link: '</a.css>; rel=preload', vary: 'RSC' },
    expires: 5,
    body: 'line one\nline two {"v":9}\n',
  });
  assert.equal(decodePrerendered('no meta line'), null);
  assert.ok(isPrerenderFilePath(jobPageFile(job)));
  assert.ok(isPrerenderFilePath(JOB_NOT_FOUND_FILE));
  assert.ok(!isPrerenderFilePath('/jobs/x'));
  assert.match(jobPageFile(job), /^\/__prerendered\/jobs\/00112233445566aa-[0-9a-f]{14}\.txt$/);
});

test('wrangler keeps prerendered files behind the Worker', async () => {
  const config = await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  assert.match(config, /"run_worker_first":\s*\["\/__prerendered\/\*"\]/);
});

test('a page is stored only when every placeholder is a JobPosting date', () => {
  const body = `"@type":"JobPosting" ${PLACEHOLDER_DATES.dateModified} ${PLACEHOLDER_DATES.validThrough}`;
  assert.equal(jobPageProblem(200, body), null);
  assert.equal(jobPageProblem(404, body), 'status 404');
  // No valid location → no JobPosting and no live dates: stored as is, unless a date leaks.
  assert.equal(jobPageProblem(200, '"@type":"WebPage"'), null);
  assert.equal(jobPageProblem(200, body.replace('JobPosting', 'WebPage')), 'unexpected placeholder date');
  assert.equal(jobPageProblem(200, `"@type":"JobPosting" ${PLACEHOLDER_DATES.dateModified}`), 'placeholder dates missing');
  assert.equal(jobPageProblem(200, `${body} ${PLACEHOLDER_CHECKED_AT.slice(0, 5)}12-31`), 'unexpected placeholder date');
});

test('the build reads every page of the feed and refuses a bad one', async () => {
  const page = (n, next) => ({
    version: 1,
    jobs: [{ ...job, jobId: `community-job-${String(n).padStart(16, '0')}` }],
    nextCursor: next,
    meta: { newestLastCheckedAt: null },
  });
  const urls = [];
  const jobs = await fetchOpenJobs('https://relay.example.com/v1/jobs/live', {
    fetcher: async (url) => {
      urls.push(String(url));
      return Response.json(url.searchParams.get('cursor') ? page(2, null) : page(1, 'c1'));
    },
  });
  assert.deepEqual(jobs.map((entry) => entry.jobId), ['community-job-0000000000000001', 'community-job-0000000000000002']);
  assert.deepEqual(urls, [
    'https://relay.example.com/v1/jobs/live?limit=100&status=open',
    'https://relay.example.com/v1/jobs/live?limit=100&status=open&cursor=c1',
  ]);
  const reject = (fetcher, pattern) => assert.rejects(fetchOpenJobs('https://relay.example.com/v1/jobs/live', { fetcher }), pattern);
  await reject(async () => new Response('', { status: 503 }), /503/);
  await reject(async () => Response.json({ version: 1, jobs: [{}], nextCursor: null }), /invalid page/);
  await reject(async () => Response.json(page(1, 'loop')), /repeated/);
  await assert.rejects(fetchOpenJobs('http://relay.example.com/v1/jobs/live'), /https/);
});

test('analytics config: 204 without a key, else the key and the same-origin host', async () => {
  assert.equal(analyticsConfigResponse({}).status, 204);
  assert.equal(analyticsConfigResponse({ PUBLIC_POSTHOG_KEY: '  ' }).status, 204);
  const response = analyticsConfigResponse({ PUBLIC_POSTHOG_KEY: ' phc_test ', PUBLIC_POSTHOG_HOST: 'https://us.i.posthog.com' });
  assert.deepEqual(await response.json(), { apiKey: 'phc_test', host: '/ingest' });
  assert.equal(response.headers.get('cache-control'), 'public, max-age=300');
});

test('links do not prefetch: next/link is imported only by SiteLink', async () => {
  const app = new URL('../app/', import.meta.url);
  const importers = [];
  for (const name of await readdir(app, { recursive: true })) {
    if (!/\.tsx?$/.test(name)) continue;
    const source = await readFile(new URL(name.split('\\').join('/').split('/').map(encodeURIComponent).join('/'), app), 'utf8');
    if (/["']next\/link["']/.test(source)) importers.push(name.split('\\').join('/'));
  }
  assert.deepEqual(importers, ['components/SiteLink.tsx']);
  assert.match(await readFile(new URL('components/SiteLink.tsx', app), 'utf8'), /prefetch=\{false\}/);
});
