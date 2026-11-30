import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import locations from '../data/job-locations.json' with { type: 'json' };
import { jobPostingJsonLd, jobSlug, validateLiveJobs } from '../lib/live-jobs.mjs';
import { attachLocationToJob } from '../lib/job-locations.mjs';
import { JOB_NOT_FOUND_FILE, PLACEHOLDER_CHECKED_AT, PLACEHOLDER_SLUG, jobPageFile } from '../lib/prerendered-pages.mjs';
import { publicSecurityHeaders } from '../lib/public-boundary.mjs';
import { renderPrerenderedFiles } from '../scripts/prerender-pages.mjs';
import { setCloudflareTestEnv } from './support/cloudflare-test-env.mjs';

// Issue #288, against the built Worker: what it serves from build-time files must be what
// SSR would have sent, and must follow the live feed.
const ORIGIN = 'https://job-application-agent-site.example.workers.dev';
const DIST = new URL('../dist/', import.meta.url);
const BOT = 'Bingbot';
const BROWSER = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36';
const ctx = { waitUntil() {}, passThroughOnException() {} };
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const CHANNELS = [[/ashbyhq/, 'ashby'], [/greenhouse/, 'greenhouse'], [/lever\.co/, 'lever'], [/workable/, 'workable']];

const wire = (record, overrides = {}) => ({
  jobId: record.jobId,
  url: record.url,
  company: record.company,
  role: record.role,
  applicationChannel: CHANNELS.find(([host]) => host.test(record.url))?.[1] ?? 'company',
  providerUrl: record.url,
  firstSeenAt: iso(now - 20 * 86400000),
  lastSeenAt: iso(now - 2 * 86400000),
  contributionCount: 3,
  livenessStatus: 'open',
  lastCheckedAt: iso(now - 5 * 3600000),
  closedAt: null,
  ...overrides,
});

/** Roles that cover the page's variants: pay (none/single/bands), place, workplace, type, dates. */
function sampleRecords() {
  const picks = new Map();
  for (const record of locations.records) {
    const ranges = record.salary?.ranges?.length ?? 0;
    const key = [
      ranges === 0 ? 'nopay' : ranges === 1 ? 'pay' : ranges > 4 ? 'bands+' : 'bands',
      record.workplace,
      (record.label ?? '').length > 48 ? 'long' : record.label ? 'short' : 'noplace',
      record.employmentType ? 'type' : 'notype',
      record.postedAt ? 'posted' : 'noposted',
      /[^ -~]/.test(record.company + record.role) ? 'unicode' : 'ascii',
    ].join('|');
    if (!picks.has(key)) picks.set(key, record);
  }
  return [...picks.values()];
}

const records = sampleRecords();
const board = [
  ...records.map((record) => wire(record)),
  // No location record; a role text that would break naive templating.
  wire({ jobId: 'community-job-00000000000000a1', url: 'https://careers.example.com/1', company: 'R&D "Quoted" <Co>', role: 'Engineer $& $1 <b> · Ops' }),
];
const jobs = board.map((record) => validateLiveJobs({ version: 1, jobs: [record], nextCursor: null }).data.jobs[0]);
const added = wire({ jobId: 'community-job-00000000000000a2', url: 'https://careers.example.com/2', company: 'Late Co', role: 'Added after the build' });

function feedEnv(feed, files) {
  return {
    SENTRY_RELEASE: 'prerender-spec',
    COMMUNITY_JOBS_LIVE_UPSTREAM: 'https://relay.example.com/v1/jobs/live',
    TELEMETRY: {
      async fetch(request) {
        const start = Number(new URL(request.url).searchParams.get('cursor') ?? 0);
        return Response.json({ version: 1, jobs: feed.slice(start, start + 100), nextCursor: start + 100 < feed.length ? String(start + 100) : null, meta: { newestLastCheckedAt: null } });
      },
    },
    ASSETS: {
      async fetch(request) {
        const { pathname } = new URL(request.url ?? request);
        return files?.has(pathname) ? new Response(files.get(pathname)) : new Response('Not found', { status: 404 });
      },
    },
  };
}

function memoryCaches() {
  const store = new Map();
  return {
    default: {
      async match(request) {
        const hit = store.get(request.url);
        return hit ? new Response(hit.body, { status: hit.status, headers: hit.headers }) : undefined;
      },
      async put(request, response) {
        store.set(request.url, { body: await response.arrayBuffer(), status: response.status, headers: [...response.headers] });
      },
    },
  };
}

/** A copy of the built Worker: its own module state, i.e. a separate isolate. */
async function isolate(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'jaa-isolate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(new URL('server/', DIST), dir, { recursive: true });
  const { default: worker } = await import(pathToFileURL(path.join(dir, 'index.js')).href);
  return worker;
}

/** Send a request with the given bindings and an empty edge cache. */
async function send(worker, env, pathname, { headers = {}, method = 'GET', caches = memoryCaches() } = {}) {
  const restore = setCloudflareTestEnv(env);
  const previous = globalThis.caches;
  globalThis.caches = caches;
  try {
    const response = await worker.fetch(
      new Request(`${ORIGIN}${pathname}`, { method, headers: { accept: 'text/html', 'x-forwarded-host': 'jobappagent.com', 'user-agent': BROWSER, ...headers } }),
      env,
      ctx,
    );
    return { response, body: await response.text() };
  } finally {
    if (previous === undefined) delete globalThis.caches; else globalThis.caches = previous;
    restore();
  }
}

const jobLd = (body) => [...body.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)]
  .map(([, text]) => text)
  .filter((text) => text.includes('"@type":"JobPosting"'))
  .map((text) => JSON.parse(text));
const RSC_CHUNK = /\(\(self\[Symbol\.for\("vinext\.navigationRuntime"\)\]\?\?=\{bootstrap:\{routeManifest:null\},functions:\{\}\}\)\.bootstrap\.rsc\?\?=\{rsc:\[\]\}\)\.rsc\.push\(("(?:[^"\\]|\\.)*")\)/g;

/**
 * Rows of the RSC payload embedded in a document, sorted: React emits them in resolution
 * order, which depends on timing, and the client reads them by id. Text rows (`id:T<hex>,`)
 * are delimited by their byte length, so a wrong length shows up here as a broken row.
 */
function rscRows(body) {
  const payload = Buffer.from([...body.matchAll(RSC_CHUNK)].map(([, chunk]) => JSON.parse(chunk)).join(''), 'utf8');
  const rows = [];
  for (let at = 0; at < payload.length;) {
    const colon = payload.indexOf(':', at);
    const id = payload.toString('utf8', at, colon);
    assert.match(id, /^[0-9a-f]*$/, `RSC row id at ${at}`);
    let end;
    if (payload[colon + 1] === 0x54 /* T */) {
      const comma = payload.indexOf(',', colon);
      end = comma + 1 + Number.parseInt(payload.toString('utf8', colon + 2, comma), 16);
    } else {
      end = payload.indexOf('\n', colon) + 1;
      assert.ok(end > 0, `RSC row ${id} is terminated`);
    }
    rows.push(payload.toString('utf8', at, end));
    at = end;
  }
  return rows.sort();
}

/** Same HTML byte for byte, and the same RSC rows; reports the first difference. */
function sameDocument(actual, expected, label) {
  assert.deepEqual(rscRows(actual), rscRows(expected), `${label} RSC payload`);
  sameText(withoutRsc(actual), withoutRsc(expected), label);
}

/** The document without its embedded RSC payload (error documents carry a second copy). */
const withoutRsc = (body) => body.replace(RSC_CHUNK, '').replace(/self\.__next_f\.push\(\[1,"(?:[^"\\]|\\.)*"\]\)/g, '');

function sameText(actual, expected, label) {
  if (actual === expected) return;
  let at = 0;
  while (at < actual.length && actual[at] === expected[at]) at += 1;
  const around = (body) => JSON.stringify(body.slice(Math.max(0, at - 120), at + 160));
  assert.fail(`${label}: documents differ at ${at} (${actual.length} vs ${expected.length})\n  actual   ${around(actual)}\n  expected ${around(expected)}`);
}
/** Visible page: from the first chrome element to the end of the footer. */
const visible = (body) => body.slice(body.indexOf('<nav class="site-nav'), body.lastIndexOf('</footer>'));
const text = (body) => body.match(/<title>(.*?)<\/title>/s)?.[1];

test('prerendered job pages equal SSR, and JobPosting follows the live feed', async (t) => {
  const { default: builder } = await import(new URL('server/index.js', DIST).href);
  const warnings = [];
  const files = await renderPrerenderedFiles({ worker: builder, platformIds: ['grok'], jobs, warn: (message) => warnings.push(message) });
  assert.deepEqual(warnings, [], 'every sample role is storable');
  assert.ok(records.length >= 10, `${records.length} page variants covered`);

  const fast = await isolate(t);
  const ssr = await isolate(t);
  for (const job of jobs) {
    assert.ok(files.has(jobPageFile(job)), job.role);
    const url = `/jobs/${jobSlug(job)}`;
    const served = await send(fast, feedEnv(board, files), url);
    assert.equal(served.response.headers.get('x-cache'), 'PRERENDER', url);
    assert.equal(served.response.status, 200);
    assert.ok(!served.body.includes(PLACEHOLDER_CHECKED_AT.slice(0, 5)), `${url}: no placeholder date left`);

    // What SSR sends a crawler, dates included.
    const crawler = await send(ssr, feedEnv(board), url, { headers: { 'user-agent': BOT } });
    assert.equal(crawler.response.headers.get('x-cache'), 'MISS', url);
    sameDocument(served.body, crawler.body, url);
    // And the same visible page and title SSR sends a browser.
    const browser = await send(ssr, feedEnv(board), url);
    sameText(visible(served.body), visible(browser.body), `${url} visible page`);
    assert.equal(text(served.body), text(browser.body), url);
    assert.ok(served.body.indexOf('<title>') < served.body.indexOf('<body'), 'metadata is in <head>');

    // Same JSON-LD as the renderer's own function gives for the live record.
    // A role without a valid location has no JobPosting at all.
    const ld = jobPostingJsonLd(attachLocationToJob(job, locations, now));
    assert.deepEqual(jobLd(served.body), ld ? [JSON.parse(JSON.stringify(ld))] : [], url);
    for (const name of ['content-type', 'link', 'vary', 'cache-control', 'vercel-cdn-cache-control', ...Object.keys(publicSecurityHeaders())]) {
      assert.equal(served.response.headers.get(name), crawler.response.headers.get(name), `${url} ${name}`);
    }
  }

  // Closed, unchecked or unknown roles answer 404 without JobPosting, like SSR.
  const [closing, stale, rechecked] = jobs;
  const later = [
    { ...board[1], lastCheckedAt: iso(now - 4 * 86400000) },
    { ...board[2], lastCheckedAt: iso(now - 60_000) },
    ...board.slice(3),
    added,
  ];
  const laterFast = await isolate(t);
  const laterSsr = await isolate(t);
  const sameLength = `/jobs/${'x'.repeat(PLACEHOLDER_SLUG.length - 17)}-0123456789abcdef`;
  for (const url of [`/jobs/${jobSlug(closing)}`, `/jobs/${jobSlug(stale)}`, '/jobs/x-ffffffffffffff00', `/jobs/${'long-name-'.repeat(12)}0123456789abcdef`, sameLength]) {
    const served = await send(laterFast, feedEnv(later, files), url);
    const rendered = await send(laterSsr, feedEnv(later), url, { headers: { 'user-agent': BOT } });
    assert.equal(served.response.headers.get('x-cache'), 'PRERENDER', url);
    assert.equal(served.response.status, 404, url);
    assert.equal(rendered.response.status, 404, url);
    // React splits rows by size, so only a slug of the placeholder's length gives the same rows.
    if (url === sameLength) sameDocument(served.body, rendered.body, url);
    else sameText(withoutRsc(served.body), withoutRsc(rendered.body), url);
    assert.ok(rscRows(served.body).some((row) => row.includes(url)), `${url}: readable RSC payload with this slug`);
    assert.deepEqual(jobLd(served.body), [], url);
    assert.ok(!served.body.includes(PLACEHOLDER_SLUG), url);
    assert.match(served.body, /<meta name="robots" content="noindex/);
    assert.equal(served.response.headers.get('cache-control'), rendered.response.headers.get('cache-control'), url);
  }

  // A new liveness check moves the dates without a new build.
  const moved = await send(laterFast, feedEnv(later, files), `/jobs/${jobSlug(rechecked)}`);
  assert.equal(moved.response.headers.get('x-cache'), 'PRERENDER');
  assert.equal(jobLd(moved.body)[0].dateModified, iso(now - 60_000).slice(0, 10));
  assert.equal(jobLd(moved.body)[0].validThrough, iso(now - 60_000 + 30 * 86400000).slice(0, 10));

  // Added after the build: SSR, then the edge cache, as before.
  const caches = memoryCaches();
  const fresh = await send(laterFast, feedEnv(later, files), `/jobs/${jobSlug(added)}`, { caches });
  assert.equal(fresh.response.status, 200);
  assert.equal(fresh.response.headers.get('x-cache'), 'MISS');
  // No location record, so no JobPosting; the page itself still renders.
  assert.deepEqual(jobLd(fresh.body), []);
  assert.match(text(fresh.body), new RegExp(added.role));

  // Client navigations still get the RSC payload.
  const navigation = await send(laterFast, feedEnv(later, files), `/jobs/${jobSlug(rechecked)}?_rsc`, { headers: { rsc: '1', accept: 'text/x-component' } });
  assert.match(navigation.response.headers.get('content-type'), /text\/x-component/);

  // Fixture mode ignores the files.
  const fixtures = await send(laterFast, { ...feedEnv(later, files), USE_JOBS_BOARD_FIXTURES: '1' }, `/jobs/${jobSlug(rechecked)}`);
  assert.notEqual(fixtures.response.headers.get('x-cache'), 'PRERENDER');
});

test('the build wrote the static pages, equal to SSR on every host that serves them', async (t) => {
  const client = new URL('client/', DIST);
  const files = new Map();
  for (const entry of await readdir(new URL('__prerendered/', client), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files.set(`/${path.relative(new URL(client).pathname, file).split(path.sep).join('/')}`, await readFile(file, 'utf8'));
  }
  assert.ok(files.has(JOB_NOT_FOUND_FILE));

  const worker = await isolate(t);
  const cases = [
    ...['/', '/privacy', '/terms', '/open-source', '/compare', '/platforms', '/platforms/grok', '/platforms/hermes', '/platforms/openclaw', '/robots.txt', '/manifest.webmanifest']
      .map((url) => ({ url, host: 'jobappagent.com' })),
    { url: '/', host: 'www.jobappagent.com' },
    { url: '/', host: 'stats.jobappagent.com' },
    { url: '/privacy', host: 'stats.jobappagent.com' },
  ];
  for (const { url, host } of cases) {
    const name = `${host}${url}`;
    const headers = { 'x-forwarded-host': host };
    const served = await send(worker, feedEnv([], files), url, { headers });
    const rendered = await send(worker, feedEnv([]), url, { headers: { ...headers, 'user-agent': BOT } });
    assert.equal(served.response.headers.get('x-cache'), 'PRERENDER', name);
    assert.equal(rendered.response.headers.get('x-cache'), 'MISS', name);
    sameDocument(served.body, rendered.body, name);
    for (const header of ['content-type', 'link', 'vary', 'cache-control', 'vercel-cdn-cache-control', ...Object.keys(publicSecurityHeaders())]) {
      assert.equal(served.response.headers.get(header), rendered.response.headers.get(header), `${name} ${header}`);
    }
  }

  // Host and method rules stay with the app.
  const env = feedEnv([], files);
  const redirect = await send(worker, env, '/community-view');
  assert.equal(redirect.response.status, 308);
  const statsRobots = await send(worker, env, '/robots.txt', { headers: { 'x-forwarded-host': 'stats.jobappagent.com' } });
  assert.notEqual(statsRobots.response.headers.get('x-cache'), 'PRERENDER');
  const unknown = await send(worker, env, '/platforms/unknown-agent');
  assert.equal(unknown.response.status, 404);

  // The files themselves are not pages.
  const direct = await send(worker, env, JOB_NOT_FOUND_FILE);
  assert.equal(direct.response.status, 404);
  assert.equal(direct.body, 'Not found');
  assert.equal(direct.response.headers.get('vercel-cdn-cache-control'), 'private, no-store');

  // Answered in the Worker entry, with the same headers as any other response.
  const config = await send(worker, { ...env, PUBLIC_POSTHOG_KEY: 'phc_spec' }, '/api/analytics-config');
  assert.deepEqual(JSON.parse(config.body), { apiKey: 'phc_spec', host: '/ingest' });
  assert.equal(config.response.headers.get('vercel-cdn-cache-control'), 'private, no-store');
  for (const [name, value] of Object.entries(publicSecurityHeaders())) assert.equal(config.response.headers.get(name), value, name);
});
