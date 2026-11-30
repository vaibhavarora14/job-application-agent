/**
 * Documents rendered at build time (scripts/prerender-pages.mjs) and served by the Worker
 * from Static Assets without entering Sentry, vinext or React.
 *
 * Why: one SSR costs 60-85 ms CPU on a cold isolate and ~18 ms on a warm one (workerd,
 * scripts/bench-cold-pages.mjs); Workers Free allows 10 ms. A crawler that walks distinct
 * /jobs/<slug> URLs misses the edge cache on every request, so no cache can help it.
 *
 * Why the Worker stays in front instead of letting Static Assets match these URLs: client
 * navigations fetch the same pathname with an `RSC: 1` header and need the RSC payload,
 * `/` differs per host, and a job page must follow the live feed (below). The files live
 * under PRERENDER_PREFIX, which wrangler.jsonc routes to the Worker (`run_worker_first`)
 * so they are not public URLs of their own.
 *
 * Job pages: a file is keyed by jobId plus a fingerprint of every feed field the page
 * shows, so an edited role never matches an old file. Per request the Worker looks the job
 * up in the live open board first. Not listed open any more → the prerendered 404 (what
 * SSR answers, so a closed role never advertises JobPosting). Listed → the file, with the
 * two JobPosting dates that follow liveness checks filled in from the live record.
 * No file (role added after the build, edited, location data expired), an unusable lookup,
 * or any error → null, and the caller renders with SSR as before.
 */
import {
  EDGE_CACHE_STATUS_HEADER,
  clientCacheControl,
  edgeCacheBypassReason,
  edgeCacheSwrSeconds,
  edgeCacheTtlSeconds,
  requestHost,
} from './edge-cache.mjs';
import { isListedOpenJob, jobIdFromSlug, jobSlug, openPostingDates } from './live-jobs.mjs';
import { publicSecurityHeaders } from './public-boundary.mjs';

export const PRERENDER_PREFIX = '/__prerendered/';
export const PRERENDER_CACHE_STATUS = 'PRERENDER';
export const STATS_HOST = 'stats.jobappagent.com';

/**
 * Placeholder liveness check used at build time. Far from any real date, so its two
 * derived dates can be found and replaced; same length as real dates, so byte-length
 * prefixes inside the embedded RSC payload stay correct.
 */
export const PLACEHOLDER_CHECKED_AT = '2199-03-04T00:00:00.000Z';
export const PLACEHOLDER_DATES = Object.freeze(openPostingDates({ lastCheckedAt: PLACEHOLDER_CHECKED_AT }));
/** Slug of the prerendered job 404; the request's own slug replaces it. */
export const PLACEHOLDER_SLUG = 'jaa-prerender-placeholder-ffffffffffffffff';

const FILE_VERSION = 1;
const PLAIN_SLUG = /^[a-z0-9-]{1,200}$/;
const PLATFORM_PATH = /^\/platforms\/[a-z0-9-]{1,64}$/;
/** pathname → file name. `/` is separate: it differs per host. */
const STATIC_PAGES = new Map([
  ['/platforms', 'platforms'],
  ['/privacy', 'privacy'],
  ['/terms', 'terms'],
  ['/open-source', 'open-source'],
  ['/compare', 'compare'],
  ['/manifest.webmanifest', 'manifest.webmanifest'],
]);

const pageFile = (name) => `${PRERENDER_PREFIX}pages/${name}.txt`;
export const JOB_NOT_FOUND_FILE = `${PRERENDER_PREFIX}job-not-found.txt`;

/** Paths that exist only as files for the Worker; requests for them get a plain 404. */
export function isPrerenderFilePath(pathname) {
  return pathname.startsWith(PRERENDER_PREFIX);
}

/**
 * File for a page whose HTML depends only on the build and the host, or null.
 * Mirrors the host rules in proxy.ts: stats.jobappagent.com `/` is the community view and
 * its robots.txt is its own.
 * @param {string} pathname
 * @param {string} host lower-case host name without port
 */
export function staticPageFile(pathname, host) {
  if (pathname === '/') return pageFile(host === STATS_HOST ? 'stats-home' : 'home');
  if (pathname === '/robots.txt') return host === STATS_HOST ? null : pageFile('robots.txt');
  const name = STATIC_PAGES.get(pathname);
  if (name) return pageFile(name);
  return PLATFORM_PATH.test(pathname) ? pageFile(pathname.slice(1)) : null;
}

/**
 * Everything the build renders: request path, host, and the file it becomes.
 * @param {string[]} platformIds
 */
export function staticPageTargets(platformIds, host = 'jobappagent.com') {
  const paths = ['/', '/robots.txt', ...STATIC_PAGES.keys(), ...platformIds.map((id) => `/platforms/${id}`)];
  const targets = paths.map((path) => ({ path, host, file: staticPageFile(path, host) }));
  targets.push({ path: '/', host: STATS_HOST, file: staticPageFile('/', STATS_HOST) });
  return targets.filter((target) => target.file);
}

/** 53-bit string hash (cyrb53) as 14 hex digits; a content key, not a security boundary. */
function hash53(text) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

/**
 * File of an open job's page. Changes whenever a feed field shown on the page changes;
 * lastSeenAt, contributionCount and the liveness fields are not shown on an open page
 * (lastCheckedAt only through the two placeholder dates).
 */
export function jobPageFile(job) {
  const id = String(job.jobId).replace(/^community-job-/, '');
  const shown = JSON.stringify([
    job.jobId, job.url, job.company, job.role, job.applicationChannel,
    job.discoverySource ?? null, job.providerUrl, job.firstSeenAt,
  ]);
  return `${PRERENDER_PREFIX}jobs/${id}-${hash53(shown)}.txt`;
}

/** Response headers worth keeping from the build-time render. */
const KEPT_HEADERS = ['content-type', 'link', 'vary'];

/**
 * File body: one JSON line (status, headers, expiry), then the document.
 * @param {Response} response build-time render
 * @param {string} body
 * @param {{ expires?: number | null }} [options] epoch ms after which the file is ignored
 */
export function encodePrerendered(response, body, { expires = null } = {}) {
  const headers = {};
  for (const name of KEPT_HEADERS) {
    const value = response.headers.get(name);
    if (value != null) headers[name] = value;
  }
  return `${JSON.stringify({ v: FILE_VERSION, status: response.status, headers, expires })}\n${body}`;
}

/** @param {string} text @returns {{ status: number, headers: Record<string, string>, expires: number | null, body: string } | null} */
export function decodePrerendered(text) {
  const end = text.indexOf('\n');
  if (end < 0) return null;
  const meta = JSON.parse(text.slice(0, end));
  if (meta?.v !== FILE_VERSION || !Number.isInteger(meta.status) || !meta.headers) return null;
  return { status: meta.status, headers: meta.headers, expires: meta.expires ?? null, body: text.slice(end + 1) };
}

/** @param {string} body @param {{ dateModified: string, validThrough: string }} dates */
export function fillJobDates(body, dates) {
  return body
    .replaceAll(PLACEHOLDER_DATES.dateModified, dates.dateModified)
    .replaceAll(PLACEHOLDER_DATES.validThrough, dates.validThrough);
}

/** @param {string} body @param {string} slug plain [a-z0-9-] slug */
export function fillSlug(body, slug) {
  return body.replaceAll(PLACEHOLDER_SLUG, slug);
}

/**
 * What to serve for a job slug: file plus body fill, or null for SSR.
 * @param {string} slug
 * @param {(jobId: string) => Promise<{ job: object | null } | null>} lookupOpenJob null = lookup unusable
 * @param {number} now
 */
async function jobTarget(slug, lookupOpenJob, now) {
  if (!PLAIN_SLUG.test(slug)) return null;
  const jobId = jobIdFromSlug(slug);
  if (!jobId) return null;
  const found = await lookupOpenJob(jobId);
  if (!found) return null;
  const { job } = found;
  if (job?.livenessStatus === 'closed') return null;
  // Same rule as loadJobPageBySlug: missing, or open but unchecked for 3 days → not found.
  if (!job || !isListedOpenJob(job, now)) {
    return { file: JOB_NOT_FOUND_FILE, status: 404, fill: (body) => fillSlug(body, slug) };
  }
  // The file embeds the canonical slug; another spelling of it is left to SSR.
  if (slug !== jobSlug(job)) return null;
  const dates = openPostingDates(job);
  if (!dates.dateModified || !dates.validThrough) return null;
  return { file: jobPageFile(job), status: 200, fill: (body) => fillJobDates(body, dates) };
}

/**
 * Serve a prerendered document, or null when SSR must handle the request. Only requests
 * the edge cache would treat as a cacheable public document qualify (GET/HEAD, no
 * router/RSC headers, no auth, no query other than tracking params).
 * @param {Request} request
 * @param {{
 *   assets: { fetch: typeof fetch } | undefined,
 *   lookupOpenJob: (jobId: string) => Promise<{ job: object | null } | null>,
 *   now?: () => number,
 * }} options
 * @returns {Promise<Response | null>}
 */
export async function servePrerendered(request, { assets, lookupOpenJob, now = Date.now }) {
  if (!assets) return null;
  try {
    if (edgeCacheBypassReason(request) !== null) return null;
    const url = new URL(request.url);
    const { pathname } = url;
    let target;
    if (pathname.startsWith('/jobs/')) {
      target = await jobTarget(pathname.slice('/jobs/'.length), lookupOpenJob, now());
    } else {
      // proxy.ts compares the raw header, so a list of hosts is not resolved here.
      if ((request.headers.get('x-forwarded-host') ?? '').includes(',')) return null;
      const file = staticPageFile(pathname, requestHost(request, url));
      target = file && { file, status: 200, fill: (body) => body };
    }
    if (!target) return null;

    const stored = await assets.fetch(new Request(new URL(target.file, url.origin)));
    if (stored.status !== 200) return null;
    const page = decodePrerendered(await stored.text());
    if (!page || page.status !== target.status) return null;
    if (page.expires !== null && now() > page.expires) return null;

    const headers = new Headers(page.headers);
    for (const [name, value] of Object.entries(publicSecurityHeaders())) headers.set(name, value);
    headers.set('cache-control', clientCacheControl(
      edgeCacheTtlSeconds(pathname, page.status),
      edgeCacheSwrSeconds(pathname, page.status),
    ));
    headers.set(EDGE_CACHE_STATUS_HEADER, PRERENDER_CACHE_STATUS);
    return new Response(request.method === 'HEAD' ? null : target.fill(page.body), { status: page.status, headers });
  } catch {
    return null;
  }
}
