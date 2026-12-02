// Weekly read-only smoke test of the LIVE public site (live-smoke.yml).
//
// Hard rules, enforced in code below:
// - Only GET (and HEAD) requests, through one function that refuses anything else.
// - Never a checkout, payment, webhook, attention or internal path: those are refused before
//   any request is made, so Reserve is never pressed and /api/checkout is never called.
// - No credentials, cookies or secrets; a fixed identifying User-Agent so the traffic can be
//   filtered out of analytics; JS is never executed (no PostHog events).
//
// Usage: node scripts/ci/live-smoke.mjs [origin]   (default https://jobappagent.com)
import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';

const ORIGIN = new URL(process.argv[2] ?? process.env.LIVE_SMOKE_ORIGIN ?? 'https://jobappagent.com').origin;
const UA = 'JobAppAgent-CI-live-smoke/1 (+https://github.com/vaibhavarora14/job-application-agent; read-only)';
const FORBIDDEN_PATH = /^\/(api\/(checkout|founding|webhooks|attention|internal|jobs\/alerts)|checkout|attention|__)/i;
const results = [];
// Total request budget, kept below the workflow's 5-minute timeout-minutes so the summary always prints.
const DEADLINE = Date.now() + 210_000;
const remaining = () => DEADLINE - Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Math.min(ms, remaining()))));

async function get(path, { method = 'GET', redirect = 'manual', accept = 'text/html' } = {}) {
  if (method !== 'GET' && method !== 'HEAD') throw new Error(`live smoke is read-only; refused ${method}`);
  const url = new URL(path, ORIGIN);
  if (url.origin !== ORIGIN) throw new Error(`refused off-site URL ${url}`);
  if (FORBIDDEN_PATH.test(url.pathname)) throw new Error(`refused forbidden path ${url.pathname}`);
  const started = Date.now();
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (remaining() <= 0) throw new Error(`GET ${url.pathname}: smoke time budget exhausted${lastError ? ` (${lastError.message})` : ''}`);
    try {
      const response = await fetch(url, { method, redirect, headers: { 'user-agent': UA, accept }, signal: AbortSignal.timeout(Math.min(20_000, remaining())) });
      const body = method === 'GET' ? await response.text() : '';
      if (response.status >= 500 && attempt < 3) { lastError = new Error(`${response.status}`); await sleep(2000 * attempt); continue; }
      return { status: response.status, headers: response.headers, body, ms: Date.now() - started };
    } catch (error) {
      lastError = error;
      await sleep(2000 * attempt);
    }
  }
  throw new Error(`GET ${url.pathname} failed after 3 attempts: ${lastError?.message}`);
}

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
  } catch (error) {
    results.push({ name, ok: false, detail: error.message.split('\n')[0] });
  }
}

const jsonLdBlocks = (html) => [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map((m, i) => {
  try { return JSON.parse(m[1]); } catch (error) { throw new Error(`ld+json block ${i} is not valid JSON: ${error.message}`); }
});
const nodes = (docs) => docs.flatMap((d) => (Array.isArray(d) ? d : d['@graph'] ?? [d]));
let jobLinks = [];

await check('home: 200, Cloud COMING SOON + $49 founding reservation, security headers', async () => {
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.match(res.body, /COMING SOON/i);
  assert.match(res.body, /Founding reservation · \$49|\$49 reserves founding pricing/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  jsonLdBlocks(res.body);
  return `${res.ms} ms`;
});

await check('/jobs: 200, indexable, links to job pages', async () => {
  const res = await get('/jobs');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.body, /<meta name="robots" content="noindex/);
  jobLinks = [...new Set([...res.body.matchAll(/href="(\/jobs\/[a-z0-9-]+-[0-9a-f]{16})"/g)].map((m) => m[1]))];
  assert.ok(jobLinks.length > 0, 'no job links on /jobs');
  return `${jobLinks.length} job links, ${res.ms} ms`;
});

await check('job pages: JSON-LD parses; every JobPosting has jobLocation or TELECOMMUTE + applicantLocationRequirements', async () => {
  const sample = jobLinks.slice(0, 5);
  assert.ok(sample.length, 'no job pages to sample');
  let postings = 0;
  let checked = 0;
  const stale = [];
  for (const path of sample) {
    const res = await get(path);
    if (res.status === 404) {
      // /jobs is edge-cached (stale-while-revalidate) while detail pages resolve against the current feed,
      // so a link that has since left the feed is not a site regression. Only tolerate it when a fresh
      // /jobs no longer lists the slug; otherwise it is a real broken link.
      const fresh = await get('/jobs');
      assert.ok(fresh.status === 200 && !fresh.body.includes(`href="${path}"`), `${path} -> 404 but still listed on /jobs`);
      stale.push(path);
      continue;
    }
    assert.equal(res.status, 200, `${path} -> ${res.status}`);
    checked += 1;
    for (const posting of nodes(jsonLdBlocks(res.body)).filter((n) => n['@type'] === 'JobPosting')) {
      postings += 1;
      const remote = posting.jobLocationType === 'TELECOMMUTE';
      assert.ok(remote ? posting.applicantLocationRequirements : posting.jobLocation, `${path}: JobPosting without a valid location (GSC "missing jobLocation")`);
      assert.ok(posting.title && posting.hiringOrganization && posting.datePosted, `${path}: JobPosting missing required fields`);
    }
  }
  assert.ok(checked > 0, `all ${sample.length} sampled job links were stale (left the feed)`);
  return `${checked} pages, ${postings} JobPosting${stale.length ? `, ${stale.length} stale link(s) skipped` : ''}`;
});

await check('/does-not-exist: 404 + noindex', async () => {
  const res = await get('/does-not-exist-ci-live-smoke');
  assert.equal(res.status, 404);
  assert.match(`${res.body} ${res.headers.get('x-robots-tag') ?? ''}`, /noindex/);
});

await check('/pricing: 308 -> /#cloud', async () => {
  const res = await get('/pricing');
  assert.equal(res.status, 308);
  const location = new URL(res.headers.get('location'), ORIGIN);
  assert.equal(`${location.pathname}${location.hash}`, '/#cloud');
});

await check('/api/health: 200', async () => {
  const res = await get('/api/health', { accept: 'application/json' });
  assert.equal(res.status, 200);
  return `${res.ms} ms`;
});

await check('robots.txt and sitemap.xml', async () => {
  const robots = await get('/robots.txt', { accept: 'text/plain' });
  assert.equal(robots.status, 200);
  assert.match(robots.body, /Sitemap:/i);
  const sitemap = await get('/sitemap.xml', { accept: 'application/xml' });
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.body, /<urlset|<sitemapindex/);
});

const lines = [`### Live smoke: ${ORIGIN}`, '', '| Check | Result | Detail |', '|---|---|---|',
  ...results.map((r) => `| ${r.name} | ${r.ok ? 'pass' : 'FAIL'} | ${String(r.detail).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')} |`), ''];
console.log(lines.join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
if (results.some((r) => !r.ok)) process.exit(1);
