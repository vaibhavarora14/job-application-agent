import { attachLocations, countryCodeOf, countryLabel } from './job-locations.mjs';

const JOB_ID = /^community-job-[0-9a-f]{16}$/;
const CHANNELS = new Set(['linkedin', 'greenhouse', 'lever', 'ashby', 'workable', 'comeet', 'workday', 'rippling', 'smartrecruiters', 'google-form', 'company', 'email', 'other']);
const DISCOVERY_SOURCES = new Set(['direct-company', 'linkedin', 'x', 'yc', 'hacker-news', 'job-board', 'email', 'user-supplied', 'web-search', 'other']);
const LIVENESS = new Set(['open', 'closed', 'unknown']);
const STALE_MS = 3 * 86400000;
const VALID_THROUGH_MS = 30 * 86400000;
const TRUST_LINE = 'Reviewed and live, checked daily';
const CHANNEL_LABELS = {
  linkedin: 'LinkedIn',
  greenhouse: 'Greenhouse',
  lever: 'Lever',
  ashby: 'Ashby',
  workable: 'Workable',
  comeet: 'Comeet',
  workday: 'Workday',
  rippling: 'Rippling',
  smartrecruiters: 'SmartRecruiters',
  'google-form': 'Google Form',
  company: 'company careers page',
  email: 'email',
  other: 'public posting',
};

function isRecord(value) {
  return Boolean(value) && !Array.isArray(value) && typeof value === 'object';
}

function exactKeys(value, allowed) {
  return Object.keys(value).every((key) => allowed.has(key));
}

function boundedString(value, maximum) {
  return typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= maximum;
}

function publicHttps(value, maximum = 2048) {
  if (!boundedString(value, maximum)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

// Board validation checks ~4 timestamps per job, and they repeat heavily (one liveness
// sweep stamps many jobs with the same lastCheckedAt). Validity depends only on the
// string, so strings already proven valid are remembered (bounded).
const validIsoDates = new Set();

function isoDate(value) {
  if (typeof value !== 'string') return false;
  if (validIsoDates.has(value)) return true;
  // Parse once: new Date(string) is new Date(Date.parse(string)).
  const ms = Date.parse(value);
  const valid = Number.isFinite(ms) && new Date(ms).toISOString() === value;
  if (valid) {
    if (validIsoDates.size >= 8192) validIsoDates.clear();
    validIsoDates.add(value);
  }
  return valid;
}

function nullableIso(value) {
  return value === null || isoDate(value);
}

export { TRUST_LINE, STALE_MS };

export function slugifyPart(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'role';
}

/** Slug from company + role + job_id (stable, URL-safe). */
export function jobSlug(job) {
  const id = String(job.jobId ?? '').replace(/^community-job-/, '');
  return `${slugifyPart(job.company)}-${slugifyPart(job.role)}-${id}`;
}

export function jobIdFromSlug(slug) {
  const match = String(slug ?? '').match(/-([0-9a-f]{16})$/i);
  return match ? `community-job-${match[1].toLowerCase()}` : null;
}

export function validateLiveJobs(input) {
  const rootKeys = new Set(['version', 'jobs', 'nextCursor', 'meta']);
  if (!isRecord(input) || !exactKeys(input, rootKeys) || input.version !== 1 || !Array.isArray(input.jobs) || input.jobs.length > 100) {
    return { ok: false, error: 'invalid_jobs' };
  }
  if (input.nextCursor !== null && !boundedString(input.nextCursor, 1024)) return { ok: false, error: 'invalid_jobs' };
  let meta = null;
  if (input.meta !== undefined) {
    if (!isRecord(input.meta) || !exactKeys(input.meta, new Set(['newestLastCheckedAt'])) || !nullableIso(input.meta.newestLastCheckedAt)) {
      return { ok: false, error: 'invalid_jobs' };
    }
    meta = { newestLastCheckedAt: input.meta.newestLastCheckedAt };
  }

  const jobKeys = new Set([
    'jobId', 'url', 'company', 'role', 'applicationChannel', 'discoverySource', 'providerUrl',
    'firstSeenAt', 'lastSeenAt', 'contributionCount', 'livenessStatus', 'lastCheckedAt', 'closedAt',
  ]);
  const jobs = [];
  for (const job of input.jobs) {
    if (!isRecord(job) || !exactKeys(job, jobKeys) || !JOB_ID.test(job.jobId)) return { ok: false, error: 'invalid_jobs' };
    if (!publicHttps(job.url) || !publicHttps(job.providerUrl) || !boundedString(job.company, 160) || !boundedString(job.role, 200)) return { ok: false, error: 'invalid_jobs' };
    if (!CHANNELS.has(job.applicationChannel) || (job.discoverySource != null && !DISCOVERY_SOURCES.has(job.discoverySource))) return { ok: false, error: 'invalid_jobs' };
    if (!isoDate(job.firstSeenAt) || !isoDate(job.lastSeenAt) || !Number.isSafeInteger(job.contributionCount) || job.contributionCount < 1 || job.contributionCount > 1_000_000_000) return { ok: false, error: 'invalid_jobs' };
    if (!LIVENESS.has(job.livenessStatus) || !nullableIso(job.lastCheckedAt) || !nullableIso(job.closedAt)) return { ok: false, error: 'invalid_jobs' };
    jobs.push({
      jobId: job.jobId,
      url: job.url,
      company: job.company,
      role: job.role,
      applicationChannel: job.applicationChannel,
      ...(job.discoverySource == null ? {} : { discoverySource: job.discoverySource }),
      providerUrl: job.providerUrl,
      firstSeenAt: job.firstSeenAt,
      lastSeenAt: job.lastSeenAt,
      contributionCount: job.contributionCount,
      livenessStatus: job.livenessStatus,
      lastCheckedAt: job.lastCheckedAt,
      closedAt: job.closedAt,
      slug: jobSlug(job),
    });
  }
  return {
    ok: true,
    data: {
      version: 1,
      jobs,
      nextCursor: input.nextCursor,
      ...(meta ? { meta } : {}),
    },
  };
}

/** Upstream pages carry at most this many jobs; validateLiveJobs enforces it. */
export const LIVE_JOBS_PAGE_SIZE = 100;

/**
 * Validate an aggregated board payload (all pages merged, e.g. the Cache API copy
 * written by fetch-live-jobs) with the same per-job rules as validateLiveJobs.
 * validateLiveJobs alone rejects more than one page of jobs, so the merged copy is
 * checked in page-sized slices. Each job must use the upstream wire keys (no `slug`).
 */
export function validateLiveJobsBoard(input) {
  if (!isRecord(input) || !Array.isArray(input.jobs)) return { ok: false, error: 'invalid_jobs' };
  const jobs = [];
  let first = null;
  for (let start = 0; start === 0 || start < input.jobs.length; start += LIVE_JOBS_PAGE_SIZE) {
    const page = validateLiveJobs({ ...input, jobs: input.jobs.slice(start, start + LIVE_JOBS_PAGE_SIZE) });
    if (!page.ok) return page;
    first ??= page;
    for (const job of page.data.jobs) jobs.push(job);
  }
  return { ok: true, data: { ...first.data, jobs } };
}

/** Wire shape of a validated job (drops the derived `slug`) for re-caching. */
/** Human name of the posting's source (ATS or channel), e.g. "Ashby"; null for email/other. */
export function channelLabel(channel) {
  if (channel === 'email' || channel === 'other') return null;
  return CHANNEL_LABELS[channel] ?? null;
}

export function liveJobWireRecord(job) {
  const wire = { ...job };
  delete wire.slug;
  return wire;
}

export function jobPostingDescription(job) {
  const place = locationLabel(job);
  const channel = CHANNEL_LABELS[job.applicationChannel] ?? job.applicationChannel;
  const parts = [
    `${job.role} at ${job.company}.`,
    place ? `Location: ${place}.` : null,
    `Application channel: ${channel}.`,
    TRUST_LINE + '.',
    'Apply through JobAppAgent on the employer\'s own posting; by default it stops before Submit for you to confirm, or it auto-applies when you ask.',
  ].filter(Boolean);
  return parts.join(' ');
}

const LIVE_STATUSES = new Set(['open', 'closed', 'unknown']);

export function communityJobsLiveUpstreamUrl(upstream, requestUrl) {
  let target;
  try { target = new URL(upstream); } catch { throw new Error('invalid upstream'); }
  if (target.protocol !== 'https:' || target.username || target.password) throw new Error('invalid upstream');
  for (const key of requestUrl.searchParams.keys()) {
    if (!['limit', 'cursor', 'status'].includes(key)) throw new Error('invalid query');
  }
  const rawLimit = requestUrl.searchParams.get('limit');
  const limit = rawLimit == null ? 25 : Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('invalid query');
  const cursor = requestUrl.searchParams.get('cursor');
  if (cursor !== null && (!cursor || cursor.length > 1024)) throw new Error('invalid query');
  const status = requestUrl.searchParams.get('status');
  if (status !== null && !LIVE_STATUSES.has(status)) throw new Error('invalid query');
  target.search = '';
  target.hash = '';
  target.searchParams.set('limit', String(limit));
  if (cursor !== null) target.searchParams.set('cursor', cursor);
  if (status !== null) target.searchParams.set('status', status);
  return target.toString();
}

/** Hide roles whose last check is older than 3 days (or never checked). Closed roles stay findable by slug. */
export function isFreshForBoard(job, now = Date.now()) {
  if (!job?.lastCheckedAt) return false;
  const checked = Date.parse(job.lastCheckedAt);
  if (!Number.isFinite(checked)) return false;
  return now - checked <= STALE_MS;
}

export function isListedOpenJob(job, now = Date.now()) {
  return job?.livenessStatus === 'open' && isFreshForBoard(job, now);
}

export function classifyRoleFamily(role) {
  const text = String(role ?? '').toLowerCase();
  if (/\b(design|designer|ux|ui|product design)\b/.test(text)) return 'Design';
  if (/\b(data|ml|machine learning|analytics|scientist)\b/.test(text)) return 'Data';
  if (/\b(product manager|product owner|\bpm\b)\b/.test(text)) return 'Product';
  if (/\b(engineer|engineering|developer|sre|backend|frontend|full[- ]?stack|platform|software)\b/.test(text)) return 'Engineering';
  return 'Other';
}

/** Formatter instances by variant + time zone (construction is the costly part). */
const dateFormats = new Map();
function cachedDateFormat(withYear, timeZone) {
  const key = `${withYear ? 'y' : 'n'}|${timeZone}`;
  let format = dateFormats.get(key);
  if (!format) {
    // Throws for an invalid time zone exactly as before; failures are not cached.
    format = new Intl.DateTimeFormat('en-GB', withYear
      ? { day: 'numeric', month: 'short', year: 'numeric', timeZone }
      : { day: 'numeric', month: 'short', timeZone });
    if (dateFormats.size < 64) dateFormats.set(key, format);
  }
  return format;
}

export function formatReviewedDate(isoDate, timeZone = 'UTC') {
  try {
    const target = Date.parse(isoDate);
    if (!Number.isFinite(target)) return '';
    return cachedDateFormat(false, timeZone).format(new Date(target));
  } catch {
    return String(isoDate ?? '').slice(0, 10);
  }
}

export function formatClosedDate(isoDate, timeZone = 'UTC') {
  try {
    const target = Date.parse(isoDate);
    if (!Number.isFinite(target)) return '';
    return cachedDateFormat(true, timeZone).format(new Date(target));
  } catch {
    return String(isoDate ?? '').slice(0, 10);
  }
}

export function locationLabel(job) {
  if (job?.location?.label) return job.location.label;
  if (job?.location?.workplace === 'remote') return 'Remote';
  if (job?.location?.workplace === 'hybrid') return 'Hybrid';
  if (job?.location?.workplace === 'onsite') return 'On-site';
  return '';
}

export function similarOpenRoles(job, openJobs, limit = 3) {
  const family = classifyRoleFamily(job.role);
  const scored = openJobs
    .filter((candidate) => candidate.jobId !== job.jobId)
    .map((candidate) => {
      let score = 0;
      if (classifyRoleFamily(candidate.role) === family) score += 3;
      if (candidate.company === job.company) score += 1;
      if ((candidate.location?.workplace ?? '') === (job.location?.workplace ?? '')) score += 1;
      return { candidate, score };
    })
    .sort((a, b) => b.score - a.score || b.candidate.lastCheckedAt.localeCompare(a.candidate.lastCheckedAt));
  return scored.slice(0, limit).map((row) => row.candidate);
}

export function filterBoardJobs(jobs, { role = '', location = '', postedDays = 0, now = Date.now() } = {}) {
  const days = Number(postedDays) || 0;
  return jobs.filter((job) => {
    if (!isListedOpenJob(job, now)) return false;
    if (role && classifyRoleFamily(job.role) !== role) return false;
    if (location) {
      const hay = `${locationLabel(job)} ${job.location?.cities?.join(' ') ?? ''} ${job.location?.countries?.join(' ') ?? ''}`.toLowerCase();
      if (!location.toLowerCase().split(/\s+/).filter(Boolean).every((term) => hay.includes(term))) return false;
    }
    if (days > 0) {
      // Same date the detail page shows: the employer's publish date, else when the registry first saw it.
      const posted = Date.parse(postedDate(job, now));
      if (!Number.isFinite(posted) || now - posted > days * 86400000) return false;
    }
    return true;
  });
}

export function attachBoardLocations(jobs, locationIndex, now = Date.now()) {
  return attachLocations(jobs, locationIndex, now);
}

const NON_COUNTRY_CODES = new Set(['EU', 'EZ', 'UN', 'QO', 'XA', 'XB', 'ZZ', 'AA', 'XX']);
const NON_COUNTRY_NAMES = new Set([
  'WORLDWIDE', 'GLOBAL', 'ANYWHERE', 'REMOTE', 'REMOTE IN EUROPE',
  'EUROPE', 'EUROPEAN UNION', 'EMEA', 'NAMER', 'APAC', 'LATAM',
  'NORTH AMERICA', 'SOUTH AMERICA', 'LATIN AMERICA', 'AMERICAS', 'INTERNATIONAL',
]);
const ISO_COUNTRY_ALIASES = {
  USA: 'US', US: 'US', 'U.S.': 'US', 'U.S.A.': 'US', 'UNITED STATES': 'US', 'UNITED STATES OF AMERICA': 'US', AMERICA: 'US',
  UK: 'GB', 'U.K.': 'GB', 'UNITED KINGDOM': 'GB', 'GREAT BRITAIN': 'GB', ENGLAND: 'GB', SCOTLAND: 'GB', WALES: 'GB',
  FX: 'FR', YU: 'RS',
};
const CITY_STATE_CODES = new Set(['SG', 'MC', 'VA', 'LU', 'DJ', 'KW']);

/** ISO alpha-2 from a stored code, alias, or stated country name; non-countries → null. */
function isoCountry(value) {
  if (typeof value !== 'string') return null;
  const clean = value.trim().replace(/\.$/, '');
  if (!clean) return null;
  const upper = clean.toUpperCase();
  if (ISO_COUNTRY_ALIASES[upper]) return ISO_COUNTRY_ALIASES[upper];
  if (NON_COUNTRY_NAMES.has(upper)) return null;
  if (/^[A-Z]{2}$/.test(upper)) return NON_COUNTRY_CODES.has(upper) ? null : upper;
  const resolved = countryCodeOf(clean);
  return resolved ? (ISO_COUNTRY_ALIASES[resolved] ?? resolved) : null;
}

/** Employer publish date (ISO) when the source stated one; otherwise null. */
export function employerPostedAt(job, now = Date.now()) {
  const value = job?.location?.postedAt;
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms <= now + 86400000 ? value : null;
}

/** Date shown as "Posted": the employer's publish date when known, else when the registry first saw it. */
export function postedDate(job, now = Date.now()) {
  return employerPostedAt(job, now) ?? job.firstSeenAt;
}

const SALARY_UNITS = { year: 'YEAR', month: 'MONTH', week: 'WEEK', day: 'DAY', hour: 'HOUR' };

/** PostalAddress text the source stated. Blank, markup, and control characters are left out. */
function statedAddressPart(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || text.length > 240 || /[<>]/.test(text)) return '';
  for (const char of text) {
    if (char.charCodeAt(0) < 32) return '';
  }
  return text;
}

/**
 * Google JobPosting address: addressCountry is required to emit jobLocation.
 * streetAddress, addressLocality, addressRegion, and postalCode are included only when stated.
 */
function jobLocationAddress(place) {
  const address = { '@type': 'PostalAddress', addressCountry: place.country };
  const streetAddress = statedAddressPart(place.streetAddress);
  const locality = statedAddressPart(place.locality);
  const region = statedAddressPart(place.region);
  const postalCode = statedAddressPart(place.postalCode);
  if (streetAddress) address.streetAddress = streetAddress;
  if (locality) address.addressLocality = locality;
  if (region) address.addressRegion = region;
  if (postalCode) address.postalCode = postalCode;
  return address;
}

/** Employer-stated pay only (never an estimate); the same label is visible on the detail page. */
export function employerSalary(job) {
  const salary = job?.location?.salary;
  if (!salary || salary.isEstimated || salary.source !== 'employer') return null;
  if (!Number.isFinite(salary.min) || !Number.isFinite(salary.max) || !/^[A-Z]{3}$/.test(String(salary.currency ?? '')) || !SALARY_UNITS[salary.period]) return null;
  return salary;
}

/** Most pay bands listed on the detail page before a "+N more bands" link to the posting. */
export const MAX_PAY_BANDS = 4;

/**
 * Pay rows for the detail page. Several employer bands (zones, levels, currencies) become
 * `{ name, range }` rows (name null when the employer gave none), capped at MAX_PAY_BANDS with
 * `more` counting the rest; a single band is `single` (its label). Unknown pay → null.
 * @returns {{ single: string | null, bands: { name: string | null, range: string }[], more: number } | null}
 */
export function payRows(job, max = MAX_PAY_BANDS) {
  const salary = employerSalary(job);
  if (!salary) return null;
  const ranges = Array.isArray(salary.ranges) ? salary.ranges.filter((range) => range && typeof range.label === 'string') : [];
  if (ranges.length <= 1) return { single: salary.label, bands: [], more: 0 };
  const bands = ranges.map((range) => ({ name: typeof range.location === 'string' && range.location.trim() ? range.location.trim() : null, range: range.label }));
  return { single: null, bands: bands.slice(0, max), more: Math.max(0, bands.length - max) };
}

/** Plain-text pay lines (one per band, "Name: range"); used for tests and non-HTML output. */
export function payLines(job) {
  const rows = payRows(job, Infinity);
  if (!rows) return [];
  if (rows.single) return [rows.single];
  return rows.bands.map((band) => (band.name ? `${band.name}: ${band.range}` : band.range));
}

/**
 * JobPosting dates of an open job that move with every liveness check. They are the only
 * part of an open job page that does, so a prerendered page (lib/prerendered-pages.mjs)
 * carries placeholders here and the Worker fills in the live record's dates.
 * @returns {{ dateModified?: string, validThrough?: string }}
 */
export function openPostingDates(job) {
  const base = Date.parse(job.lastCheckedAt ?? job.firstSeenAt);
  return {
    ...(job.lastCheckedAt ? { dateModified: job.lastCheckedAt.slice(0, 10) } : {}),
    ...(Number.isFinite(base) ? { validThrough: new Date(base + VALID_THROUGH_MS).toISOString().slice(0, 10) } : {}),
  };
}

function normalizePlace(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const country = isoCountry(raw.country);
  const locality = statedAddressPart(raw.locality);
  const region = statedAddressPart(raw.region);
  const postalCode = statedAddressPart(raw.postalCode);
  const streetAddress = statedAddressPart(raw.streetAddress);
  if (!country && !locality && !region && !postalCode && !streetAddress) return null;
  return { country, locality, region, postalCode, streetAddress };
}

function isRemoteAdminArea(place) {
  if (!place?.region || place.locality || place.postalCode || place.streetAddress) return false;
  const upper = place.region.toUpperCase();
  if (NON_COUNTRY_CODES.has(upper) || NON_COUNTRY_NAMES.has(upper)) return false;
  if (place.country) {
    if (upper === place.country) return false;
    if (place.region.toLowerCase() === countryLabel(place.country).toLowerCase()) return false;
    if (isoCountry(place.region) === place.country) return false;
  } else if (isoCountry(place.region)) {
    return false;
  }
  return true;
}

function remoteLocationRequirements(normalizedPlaces, codes) {
  const requirements = [];
  const seen = new Set();
  const pushRequirement = (type, name) => {
    if (!name) return;
    const key = `${type}|${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    requirements.push({ '@type': type, name });
  };

  for (const code of codes) {
    const countryPlaces = normalizedPlaces.filter((place) => place.country === code);
    const allRegionOnly = countryPlaces.length > 0 && countryPlaces.every(isRemoteAdminArea);
    if (allRegionOnly) {
      const countryName = countryLabel(code);
      for (const place of countryPlaces) {
        pushRequirement('AdministrativeArea', `${place.region}, ${countryName}`);
      }
    } else {
      pushRequirement('Country', countryLabel(code));
    }
  }

  for (const place of normalizedPlaces) {
    if (!place.country && isRemoteAdminArea(place)) {
      pushRequirement('AdministrativeArea', place.region);
    }
  }
  return requirements;
}

function usableCity(city, singleCode) {
  const text = statedAddressPart(city);
  if (!text) return '';
  const upper = text.toUpperCase();
  if (NON_COUNTRY_NAMES.has(upper) || NON_COUNTRY_CODES.has(upper)) return '';
  const asCountry = isoCountry(text);
  if (asCountry && asCountry === singleCode && !CITY_STATE_CODES.has(singleCode)) return '';
  return text;
}

function usableRegion(region, singleCode) {
  const text = statedAddressPart(region);
  if (!text) return '';
  const upper = text.toUpperCase();
  if (NON_COUNTRY_NAMES.has(upper) || NON_COUNTRY_CODES.has(upper)) return '';
  if (isoCountry(text) === singleCode) return '';
  return text;
}

function physicalJobLocations(location, placesWithCountry, codes) {
  const physical = (placesWithCountry.length > 0
    ? placesWithCountry
    : codes.map((country) => ({ country, locality: '', region: '', postalCode: '', streetAddress: '' }))
  ).map((place) => ({ ...place }));

  if (physical.length === 0) return [];

  if (codes.length === 1) {
    const singleCode = codes[0];
    const rawCities = Array.isArray(location?.cities) ? location.cities : [];
    const cleanCities = [...new Set(rawCities.map((city) => usableCity(city, singleCode)).filter(Boolean))];
    if (cleanCities.length === 1 && physical.every((place) => place.country === singleCode && !place.locality)) {
      for (const place of physical) place.locality = cleanCities[0];
    }
    const rawRegions = Array.isArray(location?.regions)
      ? location.regions
      : (location?.region ? [location.region] : []);
    const cleanRegions = [...new Set(rawRegions.map((region) => usableRegion(region, singleCode)).filter(Boolean))];
    if (cleanRegions.length === 1 && physical.every((place) => place.country === singleCode && !place.region)) {
      for (const place of physical) place.region = cleanRegions[0];
    }
  }

  return physical.slice(0, 10).map((place) => ({ '@type': 'Place', address: jobLocationAddress(place) }));
}

/**
 * Build Schema.org JobPosting JSON-LD for a job, or null when the job has no
 * valid location (Country/AdministrativeArea for TELECOMMUTE, or Place for jobLocation).
 * @returns {Record<string, unknown> | null}
 */
export function jobPostingJsonLd(job, { siteUrl = 'https://jobappagent.com' } = {}) {
  const location = job?.location ?? null;
  if (!job || !location) return null;

  const remote = location.workplace === 'remote';
  const normalizedPlaces = (Array.isArray(location.places) ? location.places : [])
    .map(normalizePlace)
    .filter(Boolean);
  const placesWithCountry = normalizedPlaces.filter((place) => place.country);
  const hasCountryCodes = Array.isArray(location.countryCodes) && location.countryCodes.length > 0;
  const codes = [...new Set([
    ...(hasCountryCodes ? location.countryCodes : []),
    ...(hasCountryCodes ? [] : (Array.isArray(location.countries) ? location.countries : [])),
    ...placesWithCountry.map((place) => place.country),
  ].map(isoCountry).filter(Boolean))];

  let applicantLocationRequirements = null;
  let jobLocation = null;
  if (remote) {
    const requirements = remoteLocationRequirements(normalizedPlaces, codes);
    if (requirements.length === 0) return null;
    applicantLocationRequirements = requirements.length === 1 ? requirements[0] : requirements;
  } else {
    const jobLocations = physicalJobLocations(location, placesWithCountry, codes);
    if (jobLocations.length === 0) return null;
    jobLocation = jobLocations.length === 1 ? jobLocations[0] : jobLocations;
  }

  const url = `${siteUrl}/jobs/${job.slug}`;
  const closed = job.livenessStatus === 'closed';
  const posting = {
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    title: job.role,
    description: jobPostingDescription(job),
    datePosted: postedDate(job).slice(0, 10),
    hiringOrganization: {
      '@type': 'Organization',
      name: job.company,
      sameAs: job.providerUrl,
    },
    url,
    directApply: false,
    identifier: {
      '@type': 'PropertyValue',
      name: 'JobAppAgent',
      value: job.jobId,
    },
  };
  if (closed) {
    if (job.lastCheckedAt) posting.dateModified = job.lastCheckedAt.slice(0, 10);
    if (job.closedAt) posting.validThrough = job.closedAt.slice(0, 10);
  } else {
    Object.assign(posting, openPostingDates(job));
  }

  if (remote) {
    posting.jobLocationType = 'TELECOMMUTE';
    posting.applicantLocationRequirements = applicantLocationRequirements;
  } else {
    posting.jobLocation = jobLocation;
  }

  const salary = employerSalary(job);
  // baseSalary only when the employer stated base pay. No estimate, OTE, total-comp, or invented figure.
  if (salary && (salary.kind ?? 'base') === 'base') {
    posting.baseSalary = {
      '@type': 'MonetaryAmount',
      currency: salary.currency,
      value: salary.min === salary.max
        ? { '@type': 'QuantitativeValue', value: salary.min, unitText: SALARY_UNITS[salary.period] }
        : { '@type': 'QuantitativeValue', minValue: salary.min, maxValue: salary.max, unitText: SALARY_UNITS[salary.period] },
    };
  }

  const employmentTypes = { 'full-time': 'FULL_TIME', 'part-time': 'PART_TIME', contract: 'CONTRACTOR', internship: 'INTERN' };
  if (location?.employmentType && employmentTypes[location.employmentType]) {
    posting.employmentType = employmentTypes[location.employmentType];
  }
  return posting;
}
