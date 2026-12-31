// #406: "N new jobs match your target roles since your last run on Dec 12." at session start.
//
// Reads the public, reviewed community job feed (a GET that sends nothing private), filters it on
// this machine against the saved profile, and remembers the time of the last successful read in the
// local state directory. Nothing about the profile, the matches or the count is sent anywhere or
// recorded in telemetry. Every failure (no profile, feed unreachable, unreadable state) returns
// null so the caller shows nothing.
//
// "New" uses the later of first sighting and public release. Both are UTC days
// (midnight), so the day of the last run is compared inclusively and the job IDs already counted on
// that day are kept in last-run.json to avoid showing them twice.
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { restrictMode } from './file-mode.mjs';
import { normalizeCommunityJobUrl } from './source-community-schema.mjs';

export const LAST_RUN_FILE = 'last-run.json';
export const NEW_ROLES_PAGE_SIZE = 100;
export const NEW_ROLES_MAX_PAGES = 3; // One review batch can contain 300 jobs.
export const MAX_LISTED_NEW_ROLES = 5;
// Job IDs remembered for the day of the last run (the feed adds far fewer per day).
export const MAX_BOUNDARY_JOB_IDS = 1000;
// Local activity that marks an earlier run when no last-run file exists yet (first session on this version).
export const ACTIVITY_FILES = Object.freeze(['assessment-decisions.json', 'applications.ndjson', 'rounds.ndjson', 'outcomes.ndjson']);

// Title phrases per role family. Matching is on the public job title only.
const FAMILY_PATTERNS = Object.freeze({
  frontend: [/\bfront[- ]?end\b/, /\bui engineer\b/, /\bweb (?:engineer|developer)\b/, /\breact\b/],
  backend: [/\bback[- ]?end\b/, /\bserver[- ]side\b/, /\bapi engineer\b/],
  'full-stack': [/\bfull[- ]?stack\b/],
  'product-engineering': [/\bproduct engineer/, /\bsoftware (?:engineer|developer)\b/, /\bmember of technical staff\b/],
  'ai-ml': [/\bmachine learning\b/, /\bml\b/, /\bmle\b/, /\bai\b/, /\bllm/, /\bgenai\b/, /\bdeep learning\b/, /\bapplied scientist\b/, /\bresearch (?:engineer|scientist)\b/, /\bnlp\b/, /\bcomputer vision\b/],
  platform: [/\bplatform\b/, /\bdeveloper (?:experience|productivity)\b/, /\bdevex\b/],
  infrastructure: [/\binfrastructure\b/, /\binfra\b/, /\bdevops\b/, /\bsre\b/, /\bsite reliability\b/, /\bcloud engineer\b/],
  mobile: [/\bmobile\b/, /\bios\b/, /\bandroid\b/, /\breact native\b/, /\bflutter\b/],
  'engineering-management': [/\bengineering manager\b/, /\bmanager,? (?:software )?engineering\b/, /\bhead of engineering\b/, /\b(?:director|vp|vice president),? (?:of )?engineering\b/, /\bengineering director\b/],
  architecture: [/\barchitect/],
  security: [/\bsecurity\b/, /\bappsec\b/, /\binfosec\b/, /\bcybersecurity\b/],
  data: [/\bdata\b/, /\banalytics engineer\b/],
});

// A known role family's broad words ("ai", "data", "platform", "security") also appear in sales,
// marketing and support titles, so those matches also need an engineering word and none of these.
const ENGINEERING_TITLE = /\b(?:engineers?|engineering|developers?|scientists?|science|architects?|researchers?|programmers?|sre|devops|analysts?|mle|swe|technical staff|lead|manager|director|head of)\b/;
const NON_ENGINEERING_TITLE = /\b(?:sales|account executive|account manager|marketing|recruit\w*|talent|designer|counsel|legal|customer success|support|officer|clerk|specialist|representative|business development|writer|product manager|program manager|project manager)\b/;

// Seniority words in a title. A title with none of them is "unspecified" and passes.
const SENIORITY_PATTERNS = Object.freeze({
  junior: /\b(?:junior|jr\.?|intern|internship|entry[- ]level|new grad|graduate)\b/,
  mid: /\bmid[- ]level\b/,
  senior: /\b(?:senior|sr\.?)(?=\s|$|[^a-z])/,
  staff: /(?<!technical )\bstaff\b(?! accountant)/,
  principal: /\bprincipal\b/,
  lead: /\blead\b/,
  manager: /\bmanager\b/,
  director: /\b(?:director|head of|vp|vice president)\b/,
  founding: /\bfounding\b/,
});

function lower(value) {
  return typeof value === 'string' ? value.toLowerCase().normalize('NFKC').replace(/\s+/g, ' ').trim() : '';
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Title patterns for the profile's role families: `known` from FAMILY_PATTERNS, `custom` free text matched as a phrase. */
export function familyMatchers(roleFamilies = [], aliases = {}) {
  const known = [];
  const custom = [];
  for (const raw of Array.isArray(roleFamilies) ? roleFamilies : []) {
    const term = lower(raw);
    if (!term || term === 'other') continue;
    const family = Object.hasOwn(aliases, term) ? aliases[term] : term;
    if (Object.hasOwn(FAMILY_PATTERNS, family)) known.push(...FAMILY_PATTERNS[family]);
    else custom.push(new RegExp(`\\b${escapeRegExp(term).replace(/[-_ ]+/g, '[-_ ]?')}\\b`));
  }
  return { known, custom };
}

export function familyPatterns(roleFamilies = [], aliases = {}) {
  const { known, custom } = familyMatchers(roleFamilies, aliases);
  return [...known, ...custom];
}

function titleMatchesFamilies(title, { known, custom }) {
  if (custom.some((pattern) => pattern.test(title))) return true;
  return known.some((pattern) => pattern.test(title)) && ENGINEERING_TITLE.test(title) && !NON_ENGINEERING_TITLE.test(title);
}

export function titleSeniorities(title) {
  const text = lower(title);
  return Object.entries(SENIORITY_PATTERNS).filter(([, pattern]) => pattern.test(text)).map(([level]) => level);
}

/** True when a public feed row's title fits the profile's role families and seniority, and its company is not excluded. */
export function roleFitsProfile(row, profile, { aliases = {} } = {}) {
  const title = lower(row?.role);
  if (!title) return false;
  if (!titleMatchesFamilies(title, familyMatchers(profile?.roleFamilies, aliases))) return false;
  const wanted = new Set((Array.isArray(profile?.seniority) ? profile.seniority : []).map(lower).filter(Boolean));
  const levels = titleSeniorities(title);
  if (wanted.size && levels.length && !levels.some((level) => wanted.has(level))) return false;
  const company = lower(row?.company);
  const excluded = (Array.isArray(profile?.excludedCompanies) ? profile.excludedCompanies : []).map(lower).filter(Boolean);
  // Same rule as score: an excluded name anywhere in the company name.
  if (company && excluded.some((name) => company.includes(name))) return false;
  return true;
}

/** The feed's canonical URL, so a ledger link with tracking parameters still matches its feed row. */
export function jobUrlKey(value) {
  try { return normalizeCommunityJobUrl(String(value)); } catch { /* not a feed-shaped URL: plain form below */ }
  try {
    const url = new URL(String(value));
    url.hash = '';
    return `${url.protocol}//${url.hostname.toLowerCase()}${url.pathname.replace(/\/+$/, '')}${url.search}`;
  } catch {
    return null;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Midnight UTC of the day of `value`, in ms: the feed's firstSeenAt resolution. */
export function floorUtcDay(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / DAY_MS) * DAY_MS : NaN;
}

function availableDay(row) {
  const first = floorUtcDay(row?.firstSeenAt);
  const published = floorUtcDay(row?.publishedAt);
  return Number.isFinite(published) ? Math.max(first, published) : first;
}

function rowId(row) {
  return typeof row?.jobId === 'string' && row.jobId ? row.jobId : jobUrlKey(row?.url);
}

/** URL and company+role keys of jobs already in the local ledger, so they are not counted as new. */
export function appliedKeys(applications = []) {
  const keys = new Set();
  for (const entry of applications) {
    const key = jobUrlKey(entry?.url);
    if (key) keys.add(key);
    if (entry?.company && entry?.role) keys.add(`${lower(entry.company)}\u0000${lower(entry.role)}`);
  }
  return keys;
}

/**
 * The new fitting rows from feed pages: available on or after the UTC day of `since` (the feed's
 * resolution) and not among `counted` (IDs already seen on that day), not already applied to,
 * newest first, one per URL.
 */
export function newMatchingRoles(rows, { since, profile, aliases = {}, applied = new Set(), counted = new Set() }) {
  const sinceDay = floorUtcDay(since);
  if (!Number.isFinite(sinceDay)) return [];
  const seen = new Set();
  return rows
    .filter((row) => {
      const day = availableDay(row);
      return day > sinceDay || (day === sinceDay && !counted.has(rowId(row)));
    })
    .filter((row) => roleFitsProfile(row, profile, { aliases }))
    .sort((a, b) => availableDay(b) - availableDay(a))
    .filter((row) => {
      const key = jobUrlKey(row.url);
      if (!key || seen.has(key) || applied.has(key) || applied.has(`${lower(row.company)}\u0000${lower(row.role)}`)) return false;
      seen.add(key);
      return true;
    });
}

function dayParts(value, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'numeric', day: 'numeric', ...(timeZone ? { timeZone } : {}) }).formatToParts(value);
  return Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
}

/** "on Dec 12", "on Dec 12, 2025" in another year, or "earlier today" on the same local day. */
export function formatSince(since, now = new Date(), timeZone = undefined) {
  const date = new Date(since);
  const then = dayParts(date, timeZone);
  const today = dayParts(now, timeZone);
  if (then.year === today.year && then.month === today.month && then.day === today.day) return 'earlier today';
  const options = { month: 'short', day: 'numeric', ...(then.year !== today.year ? { year: 'numeric' } : {}), ...(timeZone ? { timeZone } : {}) };
  return `on ${new Intl.DateTimeFormat('en-US', options).format(date)}`;
}

/** Design sign-off (#406): titles only, so "match your target roles", never "fit you". */
export function newRolesLine(count, since, { atLeast = false, now = new Date(), timeZone } = {}) {
  const one = count === 1 && !atLeast;
  return `${count}${atLeast ? '+' : ''} new ${one ? 'job matches' : 'jobs match'} your target roles since your last run ${formatSince(since, now, timeZone)}. Ask to see ${one ? 'it' : 'them'}.`;
}

export const NEW_ROLES_INSTRUCTION = 'Show `line` to the candidate once, verbatim, at the start of the session, then continue with what they asked. Do not ask a question about it or wait for an answer. If they ask to see them, list items (company, role, link); when remaining is above 0, add "and N more". These match by title only: do not call one a good fit until score has run on it, and score a job with score --stdin before applying to it.';

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function readApplications(dir) {
  try {
    return (await readFile(join(dir, 'applications.ndjson'), 'utf8')).split('\n').filter((line) => line.trim()).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } catch {
    return [];
  }
}

function storedIds(value) {
  return Array.isArray(value) ? value.filter((id) => typeof id === 'string' && id).slice(0, MAX_BOUNDARY_JOB_IDS) : [];
}

/**
 * The stored last-run time (with the job IDs available on its UTC day that were already read), else
 * the newest local activity time, else null (no earlier run on this machine).
 */
export async function lastRunBaseline(dir) {
  const stored = await readJson(join(dir, LAST_RUN_FILE));
  if (stored?.version === 1 && Number.isFinite(Date.parse(stored.lastRunAt))) {
    return { since: new Date(stored.lastRunAt).toISOString(), stored: true, counted: new Set(storedIds(stored.seenJobIds)) };
  }
  let newest = null;
  for (const name of ACTIVITY_FILES) {
    try {
      const details = await stat(join(dir, name));
      if (details.isFile() && (newest === null || details.mtimeMs > newest)) newest = details.mtimeMs;
    } catch { /* missing file: no activity there */ }
  }
  return newest === null ? null : { since: new Date(newest).toISOString(), stored: false, counted: new Set() };
}

/** Saves the run time and the public feed job IDs available on its UTC day, so they are not new next time. */
export async function writeLastRun(dir, at, seenJobIds = []) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, LAST_RUN_FILE);
  const temporary = `${file}.${process.pid}.tmp`;
  const ids = storedIds([...new Set(seenJobIds)]);
  try {
    await writeFile(temporary, `${JSON.stringify({ version: 1, lastRunAt: at.toISOString(), ...(ids.length ? { seenJobIds: ids } : {}) })}\n`, { mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  await restrictMode(file, 0o600);
}

/**
 * New fitting roles since the last run, or null when there is nothing to show. `readProfile` returns
 * the stored profile or throws; `community` is a SourceCommunityClient (only listJobs is used). The
 * last-run time moves forward only after the feed was actually read, so an outage never hides roles.
 */
export async function readNewRoles({ dir, readProfile, community, aliases = {}, now = () => new Date(), timeZone } = {}) {
  try {
    if (!dir) return null;
    let profile;
    try { profile = await readProfile(); } catch { return null; }
    if (!profile || typeof profile !== 'object' || !familyPatterns(profile.roleFamilies, aliases).length) return null;
    const baseline = await lastRunBaseline(dir);
    const sinceDay = baseline ? floorUtcDay(baseline.since) : NaN;
    const startedAt = now();
    const rows = [];
    let cursor = null;
    let truncated = false;
    for (let page = 0; page < NEW_ROLES_MAX_PAGES; page += 1) {
      const result = await community.listJobs({ limit: NEW_ROLES_PAGE_SIZE, cursor, byPublication: true });
      if (community.lastJobRead?.ok !== true) {
        if (page === 0) return null;
        // A later page failed: what was read is shown, as a lower bound.
        truncated = true;
        break;
      }
      rows.push(...result.jobs);
      cursor = result.nextCursor;
      // Legacy relays order by last sighting. A withheld page can be empty but still have a cursor.
      const last = result.jobs.at(-1);
      const oldest = community.lastJobRead.byPublication ? availableDay(last) : floorUtcDay(last?.lastSeenAt);
      const cutoff = baseline ? sinceDay : floorUtcDay(startedAt.toISOString());
      if (!cursor || oldest < cutoff) break;
      if (page === NEW_ROLES_MAX_PAGES - 1) truncated = true;
    }
    // Rows made available today (UTC) are remembered by ID: the next run on the same day must not count them again.
    const today = floorUtcDay(startedAt.toISOString());
    const carried = baseline?.stored && sinceDay === today ? [...baseline.counted] : [];
    const seenToday = rows.filter((row) => availableDay(row) === today).map(rowId).filter(Boolean);
    // Matches are worked out before the last-run time moves, so an error here never loses them.
    const matches = baseline ? newMatchingRoles(rows, { since: baseline.since, profile, aliases, applied: appliedKeys(await readApplications(dir)), counted: baseline.counted }) : [];
    await writeLastRun(dir, startedAt, [...seenToday, ...carried]);
    if (!baseline || !matches.length) return null;
    return {
      count: matches.length,
      ...(truncated ? { atLeast: true } : {}),
      since: baseline.since,
      line: newRolesLine(matches.length, baseline.since, { atLeast: truncated, now: startedAt, timeZone }),
      items: matches.slice(0, MAX_LISTED_NEW_ROLES).map(({ company, role, url }) => ({ company, role, url })),
      remaining: Math.max(0, matches.length - MAX_LISTED_NEW_ROLES),
      instruction: NEW_ROLES_INSTRUCTION,
    };
  } catch {
    return null;
  }
}
