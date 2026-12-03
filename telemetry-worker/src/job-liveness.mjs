const label = (value) => (typeof value === 'string' && value.trim().length <= 240 && !/[<>]/.test(value) && ![...value].some((char) => char.charCodeAt(0) < 32) ? value.trim() : '');
const title = (value) => label(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Bounded batch size per admin invocation (manual sweep workflow). */
export const DEFAULT_LIVENESS_BATCH_SIZE = 50;
/**
 * Batch size per cron invocation. Workers Free gives cron triggers 10 ms CPU; a
 * 50-job sweep measured ~67 ms CPU p50 (~1.3 ms per job), so a 5-job batch stays
 * around 6-7 ms. The cron runs every 5 minutes (1,440 checks/day), and
 * listDueForLivenessCheck always takes the oldest-checked jobs first, so it still
 * rotates through the whole published set (~1,600 jobs) about once a day, well
 * inside the board's 3-day freshness window and the 26 h staleness alert.
 */
export const CRON_LIVENESS_BATCH_SIZE = 5;
export const DEFAULT_LIVENESS_CONCURRENCY = 4;
const FETCH_TIMEOUT_MS = 12000;
/**
 * Statuses that usually mean "throttled or bot-walled right now", not "posting gone":
 * retried with backoff before the job is left unknown. Never a reason to close.
 * (999 is LinkedIn's bot-wall status.)
 */
const RETRYABLE_STATUSES = new Set([403, 406, 429, 999]);
export const RETRY_DELAYS_MS = [1000, 3000];
const MAX_RETRY_AFTER_MS = 10000;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** SEEK-family boards (JobStreet, JobsDB, SEEK) render an explicit expired-job marker. */
const SEEK_HOSTS = /(^|\.)(jobstreet\.com|jobsdb\.com|seek\.com\.au|seek\.co\.nz)$/i;
const SEEK_EXPIRED_MARKERS = ['data-automation="expiredJobPage"', '"isExpired":true'];
const LIVENESS_UA = 'JobAppAgentLiveness/1.0 (+https://jobappagent.com/jobs)';

const CLOSED_PHRASING = [
  'no longer accepting',
  'no longer available',
  'no longer open',
  'position has been filled',
  'position is filled',
  'job has been filled',
  'this job is closed',
  'this role is closed',
  'this position is closed',
  'applications are closed',
  'application is closed',
  'applications have closed',
  'posting has expired',
  'job posting has expired',
  'this job posting has been removed',
  'role is no longer',
  'opportunity is no longer',
  'sorry, this position',
  'this vacancy is closed',
];

const CAREERS_INDEX_PATHS = new Set([
  '/careers',
  '/career',
  '/jobs',
  '/job',
  '/join',
  '/join-us',
  '/joinus',
  '/opportunities',
  '/openings',
  '/vacancies',
  '/work-with-us',
  '/work-with-us/',
]);

const ASHBY_JOB_QUERY = `query ApiJobPosting($organizationHostedJobsPageName: String!, $jobPostingId: String!) {
  jobPosting(organizationHostedJobsPageName: $organizationHostedJobsPageName, jobPostingId: $jobPostingId) {
    id
    title
    isListed
  }
}`;

function canonical(value) {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname.replace(/\/(?:apply|application)\/?$/, '').replace(/\/$/, '')}`;
  } catch {
    return '';
  }
}

function titlesMatch(atsTitle, jobTitle) {
  const a = title(atsTitle);
  const b = title(jobTitle);
  if (!a || !b) return false;
  if (a === b) return true;
  const stripSuffix = (val) => label(val)
    .replace(/\s*\([^)]*\)$/, '')
    .replace(/\s*-[^-]+$/, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  const aClean = stripSuffix(atsTitle);
  const bClean = stripSuffix(jobTitle);
  if (aClean === b || a === bClean || (aClean && aClean === bClean)) return true;
  if (a.length > 8 && b.length > 8 && (a.startsWith(b) || b.startsWith(a))) return true;
  return false;
}

/** Board/account tokens may include dots and spaces (URL-encoded). */
function isBoardToken(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 120 && !/[<>\s/#?]/.test(value);
}

function decodePathSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function atsTarget(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const parts = url.pathname.split('/').filter(Boolean).filter((part) => !['apply', 'application'].includes(part.toLowerCase()));
  if (parts.length < 2) return null;

  if (url.hostname === 'jobs.ashbyhq.com') {
    const board = decodePathSegment(parts[0]);
    const id = decodePathSegment(parts[1]);
    // Ashby board names can include spaces; IDs are UUIDs.
    if (board && id && /^[\w.-]+(?:\s+[\w.-]+)*$/u.test(board) && /^[\w-]+$/.test(id)) {
      return {
        kind: 'ashby',
        id,
        board,
        url: `https://jobs.ashbyhq.com/api/non-user-graphql?op=ApiJobPosting`,
        boardApiUrl: `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board)}`,
      };
    }
  }

  if (['boards.greenhouse.io', 'job-boards.greenhouse.io', 'job-boards.eu.greenhouse.io'].includes(url.hostname)) {
    const [board, segment, id] = parts.map(decodePathSegment);
    if (segment === 'jobs' && /^\d+$/.test(id) && isBoardToken(board)) {
      const apiHost = url.hostname.includes('.eu.')
        ? 'boards-api.greenhouse.io'
        : 'boards-api.greenhouse.io';
      const boardListUrl = `https://${apiHost}/v1/boards/${encodeURIComponent(board)}/jobs`;
      return { kind: 'greenhouse', id, board, boardListUrl, url: `${boardListUrl}/${id}` };
    }
  }

  if (['jobs.lever.co', 'jobs.eu.lever.co'].includes(url.hostname)) {
    const board = decodePathSegment(parts[0]);
    const id = decodePathSegment(parts[1]);
    // Lever site tokens can include dots (trustedhousesitters.com).
    if (isBoardToken(board) && /^[\w.-]+$/.test(board) && /^[\w-]+$/.test(id)) {
      return {
        kind: 'lever',
        id,
        board,
        boardListUrl: `https://${url.hostname === 'jobs.eu.lever.co' ? 'api.eu.lever.co' : 'api.lever.co'}/v0/postings/${encodeURIComponent(board)}`,
        url: `https://${url.hostname === 'jobs.eu.lever.co' ? 'api.eu.lever.co' : 'api.lever.co'}/v0/postings/${encodeURIComponent(board)}/${id}`,
      };
    }
  }

  // Reddit's own careers pages (reddit.com/careers/<id>) are its Greenhouse board.
  if (['reddit.com', 'www.reddit.com', 'redditinc.com', 'www.redditinc.com'].includes(url.hostname)
    && parts[0]?.toLowerCase() === 'careers' && /^\d+$/.test(parts[1] ?? '')) {
    const boardListUrl = 'https://boards-api.greenhouse.io/v1/boards/reddit/jobs';
    return { kind: 'greenhouse', id: parts[1], board: 'reddit', boardListUrl, url: `${boardListUrl}/${parts[1]}` };
  }

  // Workday: https://<tenant>.wd<N>.myworkdayjobs.com/[<locale>/]<site>/job/<...>/<slug>_<reqId>
  const workday = url.hostname.match(/^([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com$/i);
  if (workday) {
    const segments = /^[a-z]{2}-[A-Z]{2}$/.test(parts[0] ?? '') ? parts.slice(1) : parts;
    const jobIndex = segments.findIndex((part) => part.toLowerCase() === 'job');
    if (jobIndex === 1 && segments.length > 2 && /^[\w.-]+$/.test(segments[0])) {
      const site = segments[0];
      const rest = segments.slice(2).map((part) => encodeURIComponent(decodePathSegment(part))).join('/');
      return {
        kind: 'workday',
        id: decodePathSegment(segments.at(-1)),
        url: `https://${url.hostname}/wday/cxs/${workday[1].toLowerCase()}/${site}/job/${rest}`,
        pageUrl: url.href,
      };
    }
    return null;
  }

  if (url.hostname === 'apply.workable.com') {
    const [account, segment, id] = parts.map(decodePathSegment);
    if (segment === 'j' && isBoardToken(account) && /^[\w-]+$/.test(id)) {
      return { kind: 'workable', id, url: `https://apply.workable.com/api/v2/accounts/${encodeURIComponent(account)}/jobs/${id}` };
    }
  }

  return null;
}

function checked(status, checkedAt, reason) {
  return { status, checkedAt, reason };
}

function classifyAshby(job, posting, checkedAt) {
  if (!posting) return checked('closed', checkedAt, 'ats_closed_missing');
  if (posting.isListed === false) return checked('closed', checkedAt, 'ats_closed_unlisted');
  return checked('open', checkedAt, titlesMatch(posting.title, job.role) ? 'ats_open' : 'ats_open_retitled');
}

function postingMatches(job, target, data) {
  if (!data || typeof data !== 'object') return { ok: false, reason: 'ats_closed_missing' };

  if (target.kind === 'ashby') {
    // GraphQL single-job shape
    if (data.data?.jobPosting) {
      const posting = data.data.jobPosting;
      if (posting.id && posting.id !== target.id) return { ok: false, reason: 'ats_closed_missing' };
      if (posting.isListed === false) return { ok: false, reason: 'ats_closed_unlisted' };
      return { ok: true, reason: titlesMatch(posting.title, job.role) ? 'ats_open' : 'ats_open_retitled' };
    }
    // Legacy board JSON fallback
    const entry = Array.isArray(data.jobs) ? data.jobs.find((item) => item?.id === target.id) : null;
    if (!entry || entry.isListed === false) return { ok: false, reason: entry ? 'ats_closed_unlisted' : 'ats_closed_missing' };
    // The posting id is unique per board, so a listed entry with this id is live even when the
    // employer retitled it or the board slug differs in case.
    return { ok: true, reason: titlesMatch(entry.title, job.role) ? 'ats_open' : 'ats_open_retitled' };
  }

  if (target.kind === 'greenhouse') {
    if (String(data.id) !== target.id) return { ok: false, reason: 'ats_closed_missing' };
    // boards-api returns a job only while it is posted on this board; absolute_url may point at an
    // embed or company page (gh_jid), and titles get edited, so neither one closes a live posting.
    return { ok: true, reason: titlesMatch(data.title, job.role) ? 'ats_open' : 'ats_open_retitled' };
  }

  if (target.kind === 'lever') {
    if (data.id !== target.id) return { ok: false, reason: 'ats_closed_missing' };
    return { ok: true, reason: titlesMatch(data.text, job.role) ? 'ats_open' : 'ats_open_retitled' };
  }

  if (target.kind === 'workable') {
    if (data.state && !['published', 'open'].includes(String(data.state).toLowerCase())) {
      return { ok: false, reason: 'ats_closed_unlisted' };
    }
    return { ok: true, reason: titlesMatch(data.title, job.role) ? 'ats_open' : 'ats_open_retitled' };
  }

  if (target.kind === 'workday') {
    const info = data.jobPostingInfo;
    if (!info || typeof info !== 'object') return { ok: false, reason: 'ats_closed_missing' };
    if (info.canApply === false) return { ok: false, reason: 'ats_closed_unlisted' };
    return { ok: true, reason: titlesMatch(info.title, job.role) ? 'ats_open' : 'ats_open_retitled' };
  }

  return { ok: false, reason: 'ats_closed_missing' };
}

function isCareersIndexPath(pathname) {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  if (CAREERS_INDEX_PATHS.has(normalized) || CAREERS_INDEX_PATHS.has(`${normalized}/`)) return true;
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length >= 1 && parts.length <= 2) {
    const leaf = parts.at(-1)?.toLowerCase() ?? '';
    if (['careers', 'career', 'jobs', 'job', 'join', 'join-us', 'opportunities', 'openings', 'vacancies'].includes(leaf)) {
      return true;
    }
  }
  return false;
}

/** True when a redirect landed on a generic careers/jobs index (posting gone). */
export function isCareersIndexRedirect(originalUrl, finalUrl) {
  let original;
  let final;
  try {
    original = new URL(originalUrl);
    final = new URL(finalUrl);
  } catch {
    return false;
  }
  if (canonical(original.href) === canonical(final.href)) return false;
  if (final.origin !== original.origin && !isCareersIndexPath(final.pathname)) return false;
  return isCareersIndexPath(final.pathname);
}

function htmlLooksClosed(text) {
  const lower = text.toLowerCase();
  return CLOSED_PHRASING.some((phrase) => lower.includes(phrase));
}

function htmlContainsRoleTitle(text, role) {
  const needle = title(role);
  if (!needle || needle.length < 3) return false;
  const hay = title(text.replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' '));
  return hay.includes(needle);
}

function classifyFetchError(error) {
  const message = String(error?.message ?? error ?? '');
  if (/timeout|aborted|AbortError/i.test(message) || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return 'ats_timeout';
  }
  if (/redirect/i.test(message)) return 'ats_redirect';
  if (/Too many subrequests/i.test(message)) return 'ats_subrequest_limit';
  return 'ats_fetch_error';
}

function retryAfterMs(response) {
  const value = response?.headers?.get?.('retry-after');
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.min(Math.max(0, date - Date.now()), MAX_RETRY_AFTER_MS) : null;
}

/**
 * fetch with bounded retry + backoff on 403/406/429/999 (throttling and bot walls). Returns the
 * last response; only the caller decides what a status means, and a retryable status that
 * persists stays "unknown" there, so nothing is ever closed on a throttled check.
 */
async function fetchWithRetry(fetchImpl, url, init, { sleep = defaultSleep, delays = RETRY_DELAYS_MS } = {}) {
  let response;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    const headers = attempt > 0 && response?.status === 406 ? { ...init.headers, accept: '*/*' } : init.headers;
    response = await fetchImpl(url, { ...init, headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!RETRYABLE_STATUSES.has(response.status) || attempt === delays.length) return response;
    await response.body?.cancel?.().catch(() => {});
    await sleep(retryAfterMs(response) ?? delays[attempt]);
  }
  return response;
}

async function fetchJson(fetchImpl, url, { method = 'GET', body = null, kind = 'ats', sleep, headers: extra = {} } = {}) {
  try {
    const response = await fetchWithRetry(fetchImpl, url, {
      method,
      redirect: 'follow',
      headers: {
        accept: 'application/json',
        'user-agent': LIVENESS_UA,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...extra,
      },
      ...(body ? { body } : {}),
    }, { sleep });
    if (!response.ok) {
      return { ok: false, status: response.status, reason: `${kind}_http_${response.status}` };
    }
    try {
      return { ok: true, status: response.status, data: await response.json() };
    } catch {
      return { ok: false, status: response.status, reason: `${kind}_bad_json` };
    }
  } catch (error) {
    return { ok: false, status: 0, reason: kind === 'ats' ? classifyFetchError(error) : `generic_${classifyFetchError(error).replace(/^ats_/, '')}` };
  }
}

/**
 * Conservative generic HTML liveness for non-ATS URLs.
 */
export async function checkGenericHtmlLiveness(job, { fetchImpl = fetch, now = new Date(), sleep } = {}) {
  const checkedAt = now.toISOString();
  let url;
  try {
    url = new URL(job?.url);
  } catch {
    return checked('unknown', checkedAt, 'generic_bad_url');
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    return checked('unknown', checkedAt, 'generic_bad_url');
  }

  let response;
  try {
    response = await fetchWithRetry(fetchImpl, url.href, {
      redirect: 'follow',
      headers: {
        accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'user-agent': LIVENESS_UA,
      },
    }, { sleep });
  } catch (error) {
    const reason = classifyFetchError(error).replace(/^ats_/, 'generic_');
    return checked('unknown', checkedAt, reason === 'generic_fetch_error' ? 'generic_fetch_error' : reason);
  }

  if (response.status === 404 || response.status === 410) {
    return checked('closed', checkedAt, `generic_http_${response.status}`);
  }
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location');
    if (location && isCareersIndexRedirect(url.href, new URL(location, url).href)) {
      return checked('closed', checkedAt, 'generic_careers_redirect');
    }
    return checked('unknown', checkedAt, `generic_http_${response.status}`);
  }
  if (!response.ok) return checked('unknown', checkedAt, `generic_http_${response.status}`);

  const finalUrl = response.url || url.href;
  if (isCareersIndexRedirect(url.href, finalUrl)) {
    return checked('closed', checkedAt, 'generic_careers_redirect');
  }

  let body;
  try {
    body = await response.text();
  } catch {
    return checked('unknown', checkedAt, 'generic_fetch_error');
  }
  const sample = body.length > 500_000 ? body.slice(0, 500_000) : body;
  let finalHost = url.hostname;
  try { finalHost = new URL(finalUrl).hostname; } catch { /* keep original host */ }
  if (SEEK_HOSTS.test(finalHost) && SEEK_EXPIRED_MARKERS.some((marker) => sample.includes(marker))) {
    return checked('closed', checkedAt, 'generic_expired_marker');
  }
  if (htmlLooksClosed(sample)) return checked('unknown', checkedAt, 'generic_closed_phrasing');
  if (!htmlContainsRoleTitle(sample, job.role)) return checked('unknown', checkedAt, 'generic_no_title');
  return checked('open', checkedAt, 'generic_open');
}

async function checkAshbyLiveness(job, target, { fetchImpl, checkedAt, sleep }) {
  // Prefer single-job GraphQL — avoids multi-MB board downloads that blow Worker CPU/time.
  const graphql = await fetchJson(fetchImpl, target.url, {
    sleep,
    method: 'POST',
    body: JSON.stringify({
      operationName: 'ApiJobPosting',
      query: ASHBY_JOB_QUERY,
      variables: {
        organizationHostedJobsPageName: target.board,
        jobPostingId: target.id,
      },
    }),
  });

  if (graphql.ok) {
    const posting = graphql.data?.data?.jobPosting ?? null;
    if (posting == null && Array.isArray(graphql.data?.errors) && graphql.data.errors.length > 0) {
      // Fall through to board API when GraphQL schema/auth fails.
    } else {
      return classifyAshby(job, posting, checkedAt);
    }
  } else if (graphql.reason === 'ats_http_404' || graphql.reason === 'ats_http_410') {
    return checked('closed', checkedAt, graphql.reason);
  }

  // Fallback: board JSON (may be large — still better than leaving every Ashby job unknown).
  const board = await fetchJson(fetchImpl, target.boardApiUrl, { sleep });
  if (!board.ok) {
    return checked(
      board.reason === 'ats_http_404' || board.reason === 'ats_http_410' ? 'closed' : 'unknown',
      checkedAt,
      board.reason === 'ats_http_404' || board.reason === 'ats_http_410' ? board.reason : (graphql.ok ? board.reason : graphql.reason),
    );
  }
  const match = postingMatches(job, target, board.data);
  return checked(match.ok ? 'open' : 'closed', checkedAt, match.reason);
}

/** Workday's CXS JSON API sometimes answers 403 until the session cookies from the job page are sent. */
async function fetchWorkday(fetchImpl, target, { sleep }) {
  const first = await fetchJson(fetchImpl, target.url, { sleep });
  if (first.ok || first.status !== 403) return first;
  let page;
  try {
    page = await fetchImpl(target.pageUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: 'text/html', 'user-agent': LIVENESS_UA },
    });
    await page.body?.cancel?.().catch(() => {});
  } catch {
    return first;
  }
  if (page.status === 404 || page.status === 410) return { ok: false, status: page.status, reason: `ats_http_${page.status}` };
  const cookies = typeof page.headers.getSetCookie === 'function' ? page.headers.getSetCookie() : [];
  const jar = cookies.map((cookie) => cookie.split(';')[0]).filter(Boolean);
  if (!jar.length) return first;
  const csrf = jar.find((cookie) => cookie.startsWith('CALYPSO_CSRF_TOKEN='))?.slice('CALYPSO_CSRF_TOKEN='.length);
  return fetchJson(fetchImpl, target.url, {
    sleep,
    headers: { cookie: jar.join('; '), ...(csrf ? { 'x-calypso-csrf-token': csrf } : {}) },
  });
}

async function checkAtsLiveness(job, target, { fetchImpl, checkedAt, sleep }) {
  if (target.kind === 'ashby') {
    return checkAshbyLiveness(job, target, { fetchImpl, checkedAt, sleep });
  }

  const fetched = target.kind === 'workday'
    ? await fetchWorkday(fetchImpl, target, { sleep })
    : await fetchJson(fetchImpl, target.url, { sleep });
  if (!fetched.ok) {
    if (fetched.reason === 'ats_http_404' || fetched.reason === 'ats_http_410') {
      return checked('closed', checkedAt, fetched.reason);
    }
    return checked('unknown', checkedAt, fetched.reason);
  }

  const match = postingMatches(job, target, fetched.data);
  return checked(match.ok ? 'open' : 'closed', checkedAt, match.reason);
}

export async function checkJobLiveness(job, { fetchImpl = fetch, now = new Date(), sleep } = {}) {
  const checkedAt = now.toISOString();
  const target = atsTarget(job?.url);
  if (target) return checkAtsLiveness(job, target, { fetchImpl, checkedAt, sleep });
  return checkGenericHtmlLiveness(job, { fetchImpl, now, sleep });
}

function closedAtFor(job, result) {
  const existingClosedAt = job.closedAt ?? null;
  if (result.status === 'closed') return existingClosedAt ?? result.checkedAt;
  if (result.status === 'open') return null;
  return existingClosedAt;
}

function isRateLimitReason(reason) {
  return /^(?:ats|generic)_(?:http_(?:403|406|429|999)|subrequest_limit)$/.test(reason ?? '');
}

function preserveRateLimitedResult(job, result) {
  if (result.status !== 'unknown' || !isRateLimitReason(result.reason)
    || !['open', 'closed'].includes(job.livenessStatus)) return result;
  return { ...result, status: job.livenessStatus, reason: `${result.reason}_preserved` };
}

function boardListMatch(job, target, data) {
  if (target.kind === 'greenhouse') {
    if (!Array.isArray(data?.jobs)) return checked('unknown', '', 'ats_bad_response');
    const entry = Array.isArray(data?.jobs) ? data.jobs.find((item) => String(item?.id) === target.id) : null;
    if (!entry) return checked('closed', '', 'ats_closed_missing');
    return checked('open', '', titlesMatch(entry.title, job.role) ? 'ats_open' : 'ats_open_retitled');
  }
  if (target.kind === 'ashby') {
    if (!Array.isArray(data?.jobs)) return checked('unknown', '', 'ats_bad_response');
    const match = postingMatches(job, target, data);
    return checked(match.ok ? 'open' : 'closed', '', match.reason);
  }
  if (!Array.isArray(data)) return checked('unknown', '', 'ats_bad_response');
  const entry = Array.isArray(data) ? data.find((item) => item?.id === target.id) : null;
  if (!entry) return checked('closed', '', 'ats_closed_missing');
  return checked('open', '', titlesMatch(entry.text, job.role) ? 'ats_open' : 'ats_open_retitled');
}

function createHostLimiter(capacity = 1) {
  const states = new Map();
  return async (host, operation) => {
    let state = states.get(host);
    if (!state) {
      state = { active: 0, waiting: [] };
      states.set(host, state);
    }
    if (state.active >= capacity) await new Promise((resolve) => state.waiting.push(resolve));
    state.active += 1;
    try {
      return await operation();
    } finally {
      state.active -= 1;
      state.waiting.shift()?.();
    }
  };
}

function summarize(results) {
  let open = 0;
  let closed = 0;
  let unknown = 0;
  const reasons = {};
  for (const result of results) {
    if (result.status === 'open') open += 1;
    else if (result.status === 'closed') closed += 1;
    else unknown += 1;
    const reason = result.reason || 'unspecified';
    reasons[reason] = (reasons[reason] || 0) + 1;
  }
  return { open, closed, unknown, reasons };
}

/**
 * Process a bounded batch of oldest-checked published jobs.
 * Writes via store.updateLivenessBatch (D1 db.batch) when available.
 */
export async function runJobLivenessSweep(env, {
  fetchImpl = fetch,
  now = new Date(),
  concurrency = DEFAULT_LIVENESS_CONCURRENCY,
  limit = DEFAULT_LIVENESS_BATCH_SIZE,
  store,
  log = console.log,
  sleep,
} = {}) {
  const jobStore = store ?? env.JOB_STORE;
  if (!jobStore?.listDueForLivenessCheck) throw new Error('Job store unavailable.');
  if (!jobStore?.updateLivenessBatch && !jobStore?.updateLiveness) throw new Error('Job store unavailable.');

  const batchLimit = Math.max(1, Math.min(100, Number(limit) || DEFAULT_LIVENESS_BATCH_SIZE));
  const page = await jobStore.listDueForLivenessCheck({ limit: batchLimit });
  const jobs = page?.jobs ?? [];
  const results = new Array(jobs.length);
  const tasks = [];
  const targets = jobs.map((job) => atsTarget(job?.url));
  const boardGroups = new Map();
  for (let index = 0; index < jobs.length; index += 1) {
    const target = targets[index];
    if (target && ['greenhouse', 'ashby', 'lever'].includes(target.kind)) {
      const listUrl = target.kind === 'ashby' ? target.boardApiUrl : target.boardListUrl;
      const key = `${target.kind}\n${listUrl}`;
      // Single Ashby checks stay on the GraphQL path: downloading a whole board
      // can exceed the cron's Workers Free CPU budget. Shared boards amortize it.
      if (!boardGroups.has(key)) boardGroups.set(key, { kind: 'board', target, listUrl, indexes: [] });
      boardGroups.get(key).indexes.push(index);
    } else {
      tasks.push({ kind: 'job', index });
    }
  }
  // A one-job Ashby group must use checkAshbyLiveness's GraphQL-first path.
  for (const [key, group] of boardGroups) {
    if (group.kind === 'board' && group.target.kind === 'ashby' && group.indexes.length === 1) {
      tasks.push({ kind: 'job', index: group.indexes[0] });
      boardGroups.delete(key);
    }
  }
  tasks.push(...boardGroups.values());
  const runForHost = createHostLimiter(1);
  let subrequestLimitHit = false;
  let position = 0;
  const writeResult = (index, result) => {
    const job = jobs[index];
    const preserved = preserveRateLimitedResult(job, result);
    results[index] = {
      jobId: job.jobId,
      status: preserved.status,
      checkedAt: preserved.checkedAt,
      closedAt: closedAtFor(job, preserved),
      reason: preserved.reason,
    };
  };
  const processTask = async (task) => {
    if (task.kind === 'job') {
      const { index } = task;
      const job = jobs[index];
      let host;
      try { host = new URL(targets[index]?.url ?? job.url).hostname; } catch { host = `invalid-${index}`; }
      const result = await runForHost(host, async () => {
        if (subrequestLimitHit) return checked('unknown', now.toISOString(), 'ats_subrequest_limit');
        const checkedResult = await checkJobLiveness(job, { fetchImpl, now, sleep });
        if (checkedResult.reason === 'ats_subrequest_limit' || checkedResult.reason === 'generic_subrequest_limit') {
          subrequestLimitHit = true;
        }
        return checkedResult;
      });
      if (result.reason === 'ats_subrequest_limit' || result.reason === 'generic_subrequest_limit') {
        // The isolate ran out of subrequests before this job could be checked; leave its row untouched.
        subrequestLimitHit = true;
        return;
      }
      writeResult(index, result);
      return;
    }

    const fetched = await runForHost(new URL(task.listUrl).hostname, async () => {
      if (subrequestLimitHit) return { ok: false, status: 0, reason: 'ats_subrequest_limit' };
      const response = await fetchJson(fetchImpl, task.listUrl, { sleep });
      if (response.reason === 'ats_subrequest_limit') subrequestLimitHit = true;
      return response;
    });
    if (fetched.reason === 'ats_subrequest_limit') {
      // The board list was never retrieved because the isolate exhausted subrequests; leave every job in it untouched.
      subrequestLimitHit = true;
      return;
    }
    for (const index of task.indexes) {
      let result;
      if (fetched.ok) {
        result = boardListMatch(jobs[index], targets[index], fetched.data);
        result = { ...result, checkedAt: now.toISOString() };
      } else if (fetched.reason === 'ats_http_404' || fetched.reason === 'ats_http_410') {
        result = checked('closed', now.toISOString(), fetched.reason);
      } else {
        result = checked('unknown', now.toISOString(), fetched.reason || 'ats_fetch_error');
      }
      writeResult(index, result);
    }
  };
  const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (position < tasks.length && !subrequestLimitHit) {
      const task = tasks[position++];
      await processTask(task);
    }
  });
  await Promise.all(workers);

  const completedResults = results.filter(Boolean);
  if (completedResults.length > 0) {
    if (jobStore.updateLivenessBatch) {
      await jobStore.updateLivenessBatch(completedResults.map(({ jobId, status, checkedAt, closedAt }) => ({
        jobId, status, checkedAt, closedAt,
      })));
    } else {
      for (const patch of completedResults) {
        await jobStore.updateLiveness(patch.jobId, patch);
      }
    }
  }

  const counts = summarize(completedResults);
  const summary = {
    checked: completedResults.length,
    open: counts.open,
    closed: counts.closed,
    unknown: counts.unknown,
    reasons: counts.reasons,
    hasMore: Boolean(page?.hasMore) || completedResults.length < jobs.length,
  };
  const reasonParts = Object.entries(counts.reasons)
    .sort((left, right) => right[1] - left[1])
    .slice(0, 12)
    .map(([reason, count]) => `${reason}=${count}`)
    .join(' ');
  log(`[liveness] checked=${summary.checked} open=${summary.open} closed=${summary.closed} unknown=${summary.unknown} hasMore=${summary.hasMore} ${reasonParts}`);
  return summary;
}
