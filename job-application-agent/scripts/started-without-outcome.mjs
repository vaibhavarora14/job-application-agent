// Jobs `score` sent to review (a local record; since #239 `application_started` is sent by `form open`) that never got a
// submit (ledger entry), skip (skip record) or pause (attention item). `round status` and
// `round complete` list them so the agent reports them in the round summary (#222).
//
// The record lives only in the private state directory (review-started.json): job key hash,
// URL, company, title and review score times. It is never sent to telemetry, the community relay or
// cloud state, and nothing here changes telemetry.
import { assessmentJobKey } from './assessment-guard.mjs';

export const REVIEW_STARTED_FILE = 'review-started.json';
export const MAX_LISTED_STARTED_JOBS = 50;
const MAX_SCORE_TIMES = 20;

const ms = (value) => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const clip = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);

/** Updated review-started state after a `review` decision for `job` at `at`. */
export function noteReviewStarted(state, job, at) {
  const key = assessmentJobKey(job);
  const jobs = state?.jobs && typeof state.jobs === 'object' && !Array.isArray(state.jobs) ? { ...state.jobs } : {};
  if (!key) return { version: 1, jobs };
  const previous = jobs[key];
  const times = Array.isArray(previous?.scoredAt) ? previous.scoredAt : [];
  jobs[key] = {
    url: clip(job.url, 2048) ?? previous?.url ?? null,
    company: clip(job.company, 200) ?? previous?.company ?? null,
    title: clip(job.title ?? job.role, 300) ?? previous?.title ?? null,
    // Each review score time, newest last, so a round only counts scores made inside it.
    scoredAt: [...times, at].slice(-MAX_SCORE_TIMES),
  };
  return { version: 1, jobs };
}

/**
 * Updated state after `attention add` paused a job. The attention event keeps only the URL, so a
 * job scored without one is matched here by company + title, and the mark stays local.
 */
export function noteReviewPaused(state, { url, company, title }, at) {
  const jobs = state?.jobs && typeof state.jobs === 'object' && !Array.isArray(state.jobs) ? { ...state.jobs } : {};
  const urlKey = typeof url === 'string' && url.trim() ? assessmentJobKey({ url }) : null;
  const nameKey = assessmentJobKey({ company, title });
  let changed = false;
  for (const [key, record] of Object.entries(jobs)) {
    const matches = record?.url ? urlKey && assessmentJobKey({ url: record.url }) === urlKey : nameKey && key === nameKey;
    if (matches) { jobs[key] = { ...record, pausedAt: at }; changed = true; }
  }
  return { state: { version: 1, jobs }, changed };
}

/**
 * Review-scored jobs scored at least once inside the round window that have no outcome.
 * Outcomes count at any time: a ledger entry (any status), a skip record, an attention item
 * (open or resolved), or a later non-review decision.
 */
export function startedWithoutOutcome({ started, applications = [], attentionEvents = [], skips = null, decisions = null, startedAt, completedAt = null }) {
  const jobs = started?.jobs && typeof started.jobs === 'object' ? started.jobs : {};
  const from = ms(startedAt);
  const to = completedAt ? ms(completedAt) : Infinity;
  // Same identity as score: the URL when the job has one, else company + title. A record with a
  // URL matches outcomes by URL only, so a same-title posting at the same company stays distinct.
  const urlKeys = new Set();
  const nameKeys = new Set();
  const addUrl = (url) => { const key = assessmentJobKey({ url }); if (key) urlKeys.add(key); };
  for (const entry of applications) {
    if (typeof entry?.url === 'string' && entry.url.trim()) addUrl(entry.url);
    const name = assessmentJobKey({ company: entry?.company, title: entry?.role ?? entry?.title });
    if (name) nameKeys.add(name);
  }
  for (const event of attentionEvents) if (event?.type === 'opened') addUrl(event?.url);
  const skipped = new Set(Object.keys(skips?.jobs ?? {}));
  const list = [];
  for (const [key, record] of Object.entries(jobs)) {
    const times = (Array.isArray(record?.scoredAt) ? record.scoredAt : []).filter((time) => { const t = ms(time); return from != null && t != null && t >= from && t <= to; });
    if (!times.length) continue;
    const latest = decisions?.jobs?.[key];
    if (latest && latest.decision !== 'review') continue;
    if (skipped.has(key) || record.pausedAt) continue;
    if (record.url ? urlKeys.has(assessmentJobKey({ url: record.url })) : nameKeys.has(key)) continue;
    list.push({ company: record.company, role: record.title, url: record.url, scoredAt: times.at(-1) });
  }
  list.sort((a, b) => String(a.scoredAt).localeCompare(String(b.scoredAt)));
  return { count: list.length, jobs: list.slice(0, MAX_LISTED_STARTED_JOBS), ...(list.length > MAX_LISTED_STARTED_JOBS ? { truncated: true } : {}) };
}

export function startedWithoutOutcomeWarning(summary) {
  if (!summary?.count) return null;
  return `${summary.count} ${summary.count === 1 ? 'job was' : 'jobs were'} scored for review in this round with no submit, skip or pause (startedWithoutOutcome). Report ${summary.count === 1 ? 'it' : 'them'} to the candidate in the round summary as not pursued; do not apply to ${summary.count === 1 ? 'it' : 'them'} after the round without a new review.`;
}

/**
 * Earliest local time this job was worked on, for `ledger add` when the submit has no duration of
 * its own (#241): no `telemetry` timing and no `application_started` time for the job hash. Uses
 * the local `score` times for the job: every review score time (review-started.json) and the latest
 * score decision time (assessment-decisions.json, written for every decision), whichever is earliest
 * and not after `endedAt`. When the job's URL has a record, only that record is used; company + role
 * is only a fallback for a job scored without a URL (the same identity `score` uses).
 * #390: a job is often scored on one URL (a careers listing, or another board) and submitted on
 * another (the company site's apply page), so the submit URL has no record. Then, after a job
 * scored without a URL, a job scored on another URL with the same company + role counts (both must
 * be set, matched exactly after trim + lowercase, as `score` keys them): review records carry their
 * company and title, decision records a `nameKey` (the company + title key hash; only decisions
 * recorded from this fix on carry it). Only score times within CROSS_URL_START_WINDOW_MS before
 * `endedAt` count, so a same-title posting scored long ago can't give a never-scored job a duration.
 * When several match, the one worked on most recently (latest score time) is used, and its earliest
 * score time inside the window is the start.
 * A review batch's staging time is deliberately not used: it comes after the form is filled, so it
 * would understate the duration. Returns null when no local time exists, so the bucket stays
 * `unknown` (never a made-up `under-1s`).
 * Read-only: it never records or emits a start, so a job is never counted as started twice.
 */
export function earliestLocalStartAt({ started = null, decisions = null, url = null, company = null, role = null, endedAt = null }) {
  const end = endedAt == null ? Date.now() : ms(endedAt);
  if (end == null) return null;
  const earliestFor = (key) => {
    if (!key) return null;
    const record = started?.jobs?.[key];
    const decision = decisions?.jobs?.[key];
    const candidates = [...(Array.isArray(record?.scoredAt) ? record.scoredAt : []), decision && typeof decision === 'object' ? decision.at : null];
    let earliest = null;
    for (const value of candidates) {
      const t = typeof value === 'string' ? ms(value) : null;
      if (t == null || t > end) continue;
      if (earliest == null || t < earliest) earliest = t;
    }
    return earliest;
  };
  // Same identity as score: the URL record wins; company + role is only a fallback for a job scored
  // without a URL, so a same-title requisition scored earlier can't inflate this job's duration.
  const urlKey = assessmentJobKey({ url });
  const hasUrlRecord = Boolean(urlKey && (started?.jobs?.[urlKey] || decisions?.jobs?.[urlKey]));
  let earliest;
  if (hasUrlRecord) earliest = earliestFor(urlKey);
  else {
    earliest = earliestFor(assessmentJobKey({ company, title: role }));
    if (earliest == null) earliest = sameNameOtherUrlStart({ started, decisions, company, role, end });
  }
  return earliest == null ? null : new Date(earliest).toISOString();
}

const hasText = (value) => typeof value === 'string' && value.trim() !== '';

/** #390: how far back a score on another URL may be to count as this submit's start. */
export const CROSS_URL_START_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Key hash of a job's company + title, or null unless both are set (#390). */
export function jobNameKey(company, title) {
  return hasText(company) && hasText(title) ? assessmentJobKey({ company, title }) : null;
}

// #390: the start of the job scored on another URL with the same company + role that was worked on
// most recently, or null. Only records scored with a URL are looked at (a job scored without one is
// the plain company + role key above), and only score times inside the window before `end`.
function sameNameOtherUrlStart({ started, decisions, company, role, end }) {
  const nameKey = jobNameKey(company, role);
  if (!nameKey) return null;
  const from = end - CROSS_URL_START_WINDOW_MS;
  const timesByKey = new Map();
  const add = (key, values) => {
    for (const value of values) {
      const t = typeof value === 'string' ? ms(value) : null;
      if (t == null || t > end || t < from) continue;
      if (!timesByKey.has(key)) timesByKey.set(key, []);
      timesByKey.get(key).push(t);
    }
  };
  for (const [key, record] of Object.entries(started?.jobs && typeof started.jobs === 'object' ? started.jobs : {})) {
    if (key !== nameKey && hasText(record?.url) && jobNameKey(record.company, record.title) === nameKey) {
      add(key, Array.isArray(record.scoredAt) ? record.scoredAt : []);
    }
  }
  for (const [key, record] of Object.entries(decisions?.jobs && typeof decisions.jobs === 'object' ? decisions.jobs : {})) {
    if (key !== nameKey && record && typeof record === 'object' && record.nameKey === nameKey) add(key, [record.at]);
  }
  let best = null;
  for (const times of timesByKey.values()) {
    const latest = Math.max(...times);
    if (best == null || latest > best.latest) best = { latest, earliest: Math.min(...times) };
  }
  return best ? best.earliest : null;
}
