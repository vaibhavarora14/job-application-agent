// Browser E2E against the BUILT site served by `wrangler dev --local` (start-site.mjs) and a
// fixture upstream. Read-only: the Reserve CTA is asserted, never clicked, and any request to
// /api/checkout or a payment host is aborted and fails the run.
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { jobSlug } from '../../site/lib/live-jobs.mjs';
import { FIXTURE_JOBS, HOSTILE_ROLE } from './fixture-upstream.mjs';
import { startSite } from './start-site.mjs';

const axeSource = await readFile(new URL(import.meta.resolve('axe-core/axe.min.js')), 'utf8');
const REPORT_DIR = new URL('./report/', import.meta.url);
const PAYMENT = /\/api\/checkout|dodopayments|checkout\.dodo|stripe\.com|paypal/i;
let site;
let browser;
const blocked = [];
const report = { axe: {}, links: {}, pages: {} };

before(async () => {
  site = await startSite({ port: Number(process.env.E2E_PORT ?? 8787) });
  browser = await chromium.launch();
});

after(async () => {
  await mkdir(REPORT_DIR, { recursive: true });
  await writeFile(new URL('report.json', REPORT_DIR), JSON.stringify(report, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const axeRows = Object.entries(report.axe).map(([page, list]) => `| ${page} | ${list.length} | ${list.map((v) => `${v.impact}:${v.id}`).join(', ') || '-'} |`);
    const broken = Object.entries(report.links).filter(([, status]) => status >= 400);
    await appendFile(process.env.GITHUB_STEP_SUMMARY, ['### Site E2E', '', '| Page | axe violations | Rules |', '|---|---:|---|', ...axeRows, '',
      `Internal links checked: ${Object.keys(report.links).length}, broken: ${broken.length}${broken.length ? ` (${broken.map(([p, s]) => `${p} ${s}`).join(', ')})` : ''}`, ''].join('\n'));
  }
  await browser?.close();
  await site?.stop();
});

async function open(path, { allowStatus = [200] } = {}) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`));
  await context.route('**/*', (route) => {
    const request = route.request();
    if (PAYMENT.test(request.url()) || (request.method() !== 'GET' && request.method() !== 'HEAD' && !request.url().startsWith(site.origin))) {
      blocked.push(`${request.method()} ${request.url()}`);
      return route.abort();
    }
    // Keep the run hermetic: third-party hosts (analytics, fonts, CDNs) never load.
    if (!request.url().startsWith(site.origin) && !request.url().startsWith('data:')) return route.abort();
    return route.continue();
  });
  const response = await page.goto(site.origin + path, { waitUntil: 'load' });
  assert.ok(allowStatus.includes(response.status()), `${path} returned ${response.status()}`);
  return { page, context, response, consoleErrors };
}

async function jsonLd(page) {
  const blocks = await page.$$eval('script[type="application/ld+json"]', (nodes) => nodes.map((n) => n.textContent));
  return blocks.map((text, i) => {
    try { return JSON.parse(text); } catch (error) { throw new Error(`ld+json block ${i} is not valid JSON: ${error.message}\n${text.slice(0, 300)}`); }
  });
}

const flatten = (docs) => docs.flatMap((doc) => (Array.isArray(doc) ? doc : doc['@graph'] ?? [doc]));
const jobPostings = (docs) => flatten(docs).filter((node) => node['@type'] === 'JobPosting');

async function axe(page, name) {
  await page.addScriptTag({ content: axeSource });
  const result = await page.evaluate(async () => (await window.axe.run(document, { resultTypes: ['violations'] })).violations
    .map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length, sample: v.nodes.slice(0, 2).map((n) => n.target.join(' ')) })));
  report.axe[name] = result;
  for (const v of result) console.log(`axe ${name}: [${v.impact}] ${v.id} x${v.nodes} ${v.help} ${JSON.stringify(v.sample)}`);
  return result;
}

const severe = (violations) => violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
const unexpectedConsole = (errors) => errors.filter((e) => !/net::ERR_FAILED|Failed to load resource/.test(e));

test('homepage: Cloud is COMING SOON with the free waitlist and the $49 founding offer; neither is submitted', async () => {
  const { page, context, consoleErrors } = await open('/');
  const text = await page.innerText('body');
  assert.match(text, /COMING SOON/i);
  assert.match(text, /\$49/);
  assert.match(text, /\$49 = 3 months of Pro/);
  assert.match(text, /Join the free Cloud waitlist/);
  assert.ok(await page.$('#waitlist'), '#waitlist anchor (header and path CTA target) must exist');
  assert.ok(await page.getByRole('button', { name: /join the free waitlist/i }).count() > 0, 'waitlist form must render');
  assert.doesNotMatch(text, /October\s*1(?:5)?,?\s*2026/i, 'no launch date may be shown');
  const reserve = page.getByRole('link', { name: /reserve/i }).or(page.getByRole('button', { name: /reserve/i }));
  assert.ok(await reserve.count() > 0, 'a Reserve CTA must be on the page');
  const cloud = await page.$('#cloud');
  assert.ok(cloud, '#cloud anchor (the /pricing redirect target) must exist');
  report.pages['/'] = { consoleErrors };
  assert.deepEqual(unexpectedConsole(consoleErrors), []);
  assert.deepEqual(severe(await axe(page, 'home')), [], 'serious/critical accessibility violations on /');
  await context.close();
});

test('/jobs lists the fixture roles and links to each job page', async () => {
  const { page, context, consoleErrors } = await open('/jobs');
  const html = await page.content();
  for (const job of [FIXTURE_JOBS.remote, FIXTURE_JOBS.onsite, FIXTURE_JOBS.hybrid]) {
    assert.ok(html.includes(`/jobs/${jobSlug(job)}`), `missing link to ${job.company} / ${job.role}`);
  }
  assert.equal(await page.evaluate(() => window.__e2ePwned), undefined, 'hostile role text executed on /jobs');
  assert.deepEqual(unexpectedConsole(consoleErrors), []);
  assert.deepEqual(severe(await axe(page, 'jobs')), [], 'serious/critical accessibility violations on /jobs');
  await context.close();
});

test('remote job page: JobPosting has TELECOMMUTE plus applicantLocationRequirements', async () => {
  const { page, context } = await open(`/jobs/${jobSlug(FIXTURE_JOBS.remote)}`);
  const [posting, ...rest] = jobPostings(await jsonLd(page));
  assert.ok(posting, 'remote role must publish a JobPosting');
  assert.equal(rest.length, 0, 'exactly one JobPosting');
  assert.equal(posting.jobLocationType, 'TELECOMMUTE');
  assert.ok(posting.applicantLocationRequirements, 'applicantLocationRequirements required for remote roles (GSC)');
  assert.ok(posting.title && posting.hiringOrganization && posting.datePosted, 'required JobPosting fields');
  assert.deepEqual(severe(await axe(page, 'job-remote')), [], 'serious/critical accessibility violations on a job page');
  await context.close();
});

test('onsite job page: JobPosting has a jobLocation', async () => {
  const { page, context } = await open(`/jobs/${jobSlug(FIXTURE_JOBS.onsite)}`);
  const [posting] = jobPostings(await jsonLd(page));
  assert.ok(posting, 'onsite role must publish a JobPosting');
  assert.ok(posting.jobLocation, 'missing jobLocation (GSC critical issue)');
  assert.notEqual(posting.jobLocationType, 'TELECOMMUTE');
  await context.close();
});

test('job with no valid location renders but publishes no JobPosting', async () => {
  const { page, context } = await open(`/jobs/${jobSlug(FIXTURE_JOBS.noLocation)}`);
  assert.equal(jobPostings(await jsonLd(page)).length, 0);
  await context.close();
});

test('hostile role text cannot break out of JSON-LD and renders as inert text', async () => {
  const { page, context, response } = await open(`/jobs/${jobSlug(FIXTURE_JOBS.hostile)}`);
  const html = await response.text();
  for (const block of html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    assert.doesNotMatch(block[1], /<\/script|<!--|\u2028/i, 'raw breakout sequence inside a JSON-LD block');
  }
  assert.equal(await page.evaluate(() => window.__e2ePwned), undefined, 'injected script executed');
  // No location record matches this text, so there is no JobPosting (#328; the escaping of a
  // hostile JobPosting title is unit-tested in tests/structured-data.test.mjs). The page must
  // still render the role as inert text, every JSON-LD block must parse, and nothing runs.
  const docs = await jsonLd(page);
  assert.equal(jobPostings(docs).length, 0);
  const heading = (await page.locator('h1').first().textContent()) ?? '';
  assert.ok(heading.includes(HOSTILE_ROLE), `role not rendered intact as inert text: ${JSON.stringify(heading)}`);
  assert.ok((await page.title()).includes('Engineer'), 'document title rendered');
  await context.close();
});

test('/does-not-exist is a 404 with noindex', async () => {
  const { page, context, response } = await open('/does-not-exist', { allowStatus: [404] });
  const robots = await page.getAttribute('meta[name="robots"]', 'content');
  assert.match(`${robots ?? ''} ${response.headers()['x-robots-tag'] ?? ''}`, /noindex/);
  assert.deepEqual(severe(await axe(page, 'not-found')), [], 'serious/critical accessibility violations on the 404 page');
  await context.close();
});

test('/pricing is a 308 to /#cloud and the site sends its security headers', async () => {
  const pricing = await fetch(`${site.origin}/pricing`, { redirect: 'manual' });
  assert.equal(pricing.status, 308);
  assert.equal(new URL(pricing.headers.get('location'), site.origin).pathname + new URL(pricing.headers.get('location'), site.origin).hash, '/#cloud');
  const home = await fetch(`${site.origin}/`);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.match(home.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
});

test('internal links from /, /jobs and a job page all resolve (GET only, no payment paths)', async () => {
  const seen = new Map();
  const queue = ['/', '/jobs', `/jobs/${jobSlug(FIXTURE_JOBS.remote)}`];
  const skip = /^\/(api\/|checkout|attention|__)/;
  while (queue.length && seen.size < 120) {
    const path = queue.shift();
    if (seen.has(path)) continue;
    const res = await fetch(site.origin + path, { redirect: 'manual', headers: { accept: 'text/html' } });
    seen.set(path, res.status);
    if (!(res.headers.get('content-type') ?? '').includes('text/html') || seen.size > 60) { await res.body?.cancel(); continue; }
    const html = await res.text();
    for (const [, href] of html.matchAll(/<a\b[^>]*\bhref="([^"#]*)(?:#[^"]*)?"/g)) {
      if (!href.startsWith('/') || href.startsWith('//')) continue;
      const clean = href.split('?')[0].replace(/&amp;/g, '&');
      if (!skip.test(clean) && !seen.has(clean)) queue.push(clean);
    }
  }
  report.links = Object.fromEntries(seen);
  const broken = [...seen].filter(([, status]) => status >= 400);
  console.log(`link check: ${seen.size} internal URLs, ${broken.length} broken`);
  assert.deepEqual(broken, []);
});

test('no request touched checkout or a payment provider, and only GET reached the fixture upstream', () => {
  assert.deepEqual(blocked, []);
  assert.ok(site.fixtureRequests.every((r) => r.startsWith('GET ')), site.fixtureRequests.join(', '));
});
