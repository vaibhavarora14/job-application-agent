// Follow-up nudges (#319): applications sent at least 7 days ago with no recorded outcome.
// `status`, `updates check` and `ledger review` list the longest-waiting few with the exact command
// that records an outcome, and `round complete` adds a one-question outcome check-in (#405).
// Read-only and local: no network, no telemetry, nothing is written, so a nudge clears only when an
// outcome is recorded.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { accountingApplicationKey, deliveryProjection } from './application-accounting.mjs';
import { assessmentJobKey } from './assessment-guard.mjs';
import { isFixtureOrSandboxApply } from './ats/apply-url-gate.mjs';
import { terminalPlain } from './terminal-text.mjs';

const DAY_MS = 86_400_000;
export const FOLLOW_UP_DAYS = 7;
// Past this, silence is more likely a no than a slow reply, so the nudge stops suggesting a message.
export const NO_REPLY_DAYS = 21;
export const MAX_LISTED_FOLLOW_UPS = 5;
export const SKILL_CLI = 'node scripts/job-application.mjs';

const MAX_TEXT = 60;
// Statuses older rows stored on the ledger row itself instead of in outcomes.ndjson.
const ROW_OUTCOMES = new Set(['interview', 'rejected', 'offer', 'withdrawn', 'response', 'closed', 'skipped']);
const SKIP_DECISIONS = new Set(['skip', 'exclude']);
const ZONELESS = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;
const BARE_ARGUMENT = /^[A-Za-z0-9][A-Za-z0-9._:@+=,/-]*$/;
// Read by the CLI as a help/version request or inline JSON, never as an application id.
const RESERVED_ARGUMENT = /^(?:help|version|-.*|[{[].*)$/s;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const rowStatus = (entry) => String(entry?.status ?? '').trim().toLowerCase();

/** Instant in ms, or null. A time with no zone is UTC, so the result never depends on the host zone. */
export function instantMs(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const parsed = Date.parse(ZONELESS.test(text) ? `${text.replace(' ', 'T')}Z` : text);
  return Number.isFinite(parsed) ? parsed : null;
}

// Literal inside double quotes in both cmd.exe and PowerShell. Anything else ("%!$` and quotes)
// has no quoting both shells read the same way.
const WINDOWS_QUOTABLE = /^[^"%!$`']*$/;

/**
 * Quote one shell argument, or null when it cannot be passed safely as printed. Ids come from
 * job data, so an unquoted id could run as shell code. On Windows the printed command may be
 * pasted into cmd.exe or PowerShell, so only text both read literally inside double quotes is
 * quoted; anything else is refused rather than guessed.
 */
export function shellArgument(value, plat = process.platform) {
  if (BARE_ARGUMENT.test(value)) return value;
  if (plat !== 'win32') return `'${value.replaceAll("'", "'\\''")}'`;
  return WINDOWS_QUOTABLE.test(value) ? `"${value}"` : null;
}

const isHttpUrl = (value) => {
  try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; }
};

/** The id first, then the job URL. A URL-shaped id is skipped: `ledger outcome` reads any URL target as a job URL. */
function outcomeTargets(entry) {
  const targets = [];
  for (const [value, isId] of [[entry.id, true], [entry.url, false]]) {
    if (typeof value !== 'string' || !value || terminalPlain(value) !== value || RESERVED_ARGUMENT.test(value)) continue;
    if (isId && isHttpUrl(value)) continue;
    targets.push(value);
  }
  return targets;
}

/** Runnable as printed. Null when neither the id nor the URL can be passed as an argument. */
export function outcomeCommand(entry, { cli = SKILL_CLI, plat = process.platform, status = 'no-reply' } = {}) {
  for (const target of outcomeTargets(entry)) {
    const argument = shellArgument(target, plat);
    if (argument !== null) return `${cli} ledger outcome ${argument} --status ${status}`;
  }
  return null;
}

function nextStep(entry, daysWaiting, options) {
  const command = outcomeCommand(entry, options);
  const record = command ?? `record it with ${options?.cli ?? SKILL_CLI} ledger outcome --stdin`;
  return daysWaiting < NO_REPLY_DAYS ? `suggest one short follow-up, or record: ${record}` : `record: ${record}`;
}

function clip(value) {
  const text = terminalPlain(value);
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

function wasSkipped(entry, skips) {
  const jobs = isObject(skips?.jobs) ? skips.jobs : {};
  return [assessmentJobKey({ url: entry.url }), assessmentJobKey({ company: entry.company, title: entry.role })]
    .some((key) => key && SKIP_DECISIONS.has(jobs[key]?.decision));
}

/**
 * Every due application, longest wait first. Duplicate ledger rows are one application (the
 * grouping `ledger review` uses): an outcome on any of them clears it, and the latest send starts
 * the clock.
 */
export function collectDue({ applications = [], outcomes = [], deliveryEvents = [], skips = null, now = new Date() }) {
  const nowMs = now.getTime();
  const rows = applications.filter((entry) => isObject(entry) && instantMs(entry.submittedAt) !== null && !isFixtureOrSandboxApply(entry));
  const delivery = deliveryProjection(rows, deliveryEvents.filter(isObject)).applications;
  const withOutcome = new Set(outcomes.filter((item) => isObject(item) && typeof item.status === 'string').map((item) => item.id));
  const groups = new Map();
  rows.forEach((entry, index) => {
    const key = accountingApplicationKey(entry, String(index));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ entry, delivery: delivery[index] });
  });
  const due = [];
  for (const members of groups.values()) {
    if (members.some(({ entry }) => withOutcome.has(entry.id) || ROW_OUTCOMES.has(rowStatus(entry)) || wasSkipped(entry, skips))) continue;
    let latest = null;
    for (const { entry, delivery: projected } of members) {
      // A send that verifiably never arrived has nothing to follow up on.
      if (rowStatus(entry) !== 'submitted' || !projected.counted) continue;
      const sent = [entry.submittedAt, ...projected.attempts.filter((attempt) => attempt.counted).map((attempt) => attempt.occurredAt)]
        .map(instantMs).filter((value) => value !== null);
      const sentMs = Math.max(...sent);
      if (!latest || sentMs >= latest.sentMs) latest = { entry, sentMs };
    }
    if (!latest || nowMs - latest.sentMs < FOLLOW_UP_DAYS * DAY_MS) continue;
    due.push({ ...latest, daysWaiting: Math.floor((nowMs - latest.sentMs) / DAY_MS) });
  }
  due.sort((left, right) => left.sentMs - right.sentMs || String(left.entry.id).localeCompare(String(right.entry.id)));
  return due;
}

/** Due follow-ups, longest wait first, as listed by `status`, `updates check` and `ledger review`. */
// `offerCloseStale: false` leaves out the one-step close, for a printed CLI that may predate `ledger close-stale`.
export function dueFollowUps({ limit = MAX_LISTED_FOLLOW_UPS, cli = SKILL_CLI, plat = process.platform, offerCloseStale = true, ...state }) {
  const due = collectDue(state);
  const staleCount = offerCloseStale ? due.filter(isStale).length : 0;
  const unlistedStale = offerCloseStale ? due.slice(limit).filter(isStale).length : 0;
  const items = due.slice(0, limit).map(({ entry, sentMs, daysWaiting }) => ({
    id: terminalPlain(String(entry.id ?? '')),
    company: clip(entry.company),
    role: clip(entry.role),
    submittedAt: new Date(sentMs).toISOString(),
    daysWaiting,
    nextStep: nextStep(entry, daysWaiting, { cli, plat }),
  }));
  return {
    dueCount: due.length,
    items,
    remaining: due.length - items.length,
    ...(staleCount ? { staleCount, closeStale: `${cli} ${CLOSE_STALE_COMMAND}` } : {}),
    ...(due.length ? { instruction: `Ask the candidate what happened with each one. If they heard back, replace no-reply with response, interview, offer, rejected or withdrawn. If they are still waiting, record nothing.${staleCount ? ` Run closeStale only if they say none of the ${staleCount} sent ${NO_REPLY_DAYS}+ days ago got a reply${unlistedStale > 0 ? `; first tell them it also closes ${unlistedStale} not listed here` : ''}. If they are still waiting on any of those, do not run closeStale: run the no-reply command for each one they want closed.` : ''} Never guess an outcome and never send a message for them.` } : {}),
  };
}

/**
 * Due applications with no reply after NO_REPLY_DAYS, oldest first. `ledger close-stale` closes exactly
 * these. A row without a string id cannot carry an outcome, so it is never offered or closed.
 */
export function staleApplications(state) {
  return collectDue(state).filter(isStale);
}

// The one rule for "stale": every count, flag and offer uses it, so close-stale closes exactly what was offered.
function isStale(item) {
  return item.daysWaiting >= NO_REPLY_DAYS && typeof item.entry?.id === 'string' && item.entry.id.length > 0;
}

// #405: the answers offered for each application. `skip` records nothing.
export const CHECK_IN_ANSWERS = Object.freeze(['interview', 'rejected', 'no-reply', 'skip']);
export const CLOSE_STALE_COMMAND = 'ledger close-stale';

/**
 * The round-end outcome check-in (#405), or null when nothing is due: one question to the candidate
 * about the applications that are due, with the exact command for each answer. Local and read-only
 * like the nudges: answering runs the existing `ledger outcome` commands, so `outcome_recorded`
 * telemetry is unchanged.
 */
export function outcomeCheckIn({ limit = MAX_LISTED_FOLLOW_UPS, cli = SKILL_CLI, plat = process.platform, ...state }) {
  const due = collectDue(state);
  if (!due.length) return null;
  const staleCount = due.filter(isStale).length;
  const items = due.slice(0, limit).map((item) => {
    const { entry, daysWaiting } = item;
    const record = {};
    for (const status of ['interview', 'rejected', 'no-reply']) {
      const command = outcomeCommand(entry, { cli, plat, status });
      if (command) record[status] = command;
    }
    return {
      id: terminalPlain(String(entry.id ?? '')),
      company: clip(entry.company),
      role: clip(entry.role),
      daysWaiting,
      stale: isStale(item),
      ...(Object.keys(record).length ? { record } : { recordWith: `${cli} ledger outcome --stdin` }),
    };
  });
  // Stale ones past the list are still closed by closeStale, so the agent names them as a count.
  const unlistedStale = due.slice(limit).filter(isStale).length;
  return {
    question: due.length === 1
      ? 'Any news on this application? Say interview, rejected, no reply (close it), or skip (still waiting).'
      : 'Any news on these applications? For each: interview, rejected, no reply (close it), or skip (still waiting).',
    answers: CHECK_IN_ANSWERS,
    dueCount: due.length,
    items,
    remaining: due.length - items.length,
    ...(staleCount ? { staleCount, closeStale: `${cli} ${CLOSE_STALE_COMMAND}` } : {}),
    instruction: `Ask this once, as one question, after the round summary. Run the command for each answer the candidate gives; skip records nothing. ${staleCount ? `If they say none of the ${staleCount} sent ${NO_REPLY_DAYS}+ days ago got a reply, run closeStale once instead of one command each${unlistedStale > 0 ? `; first tell them it also closes ${unlistedStale} not listed here` : ''}. If they skip (still waiting) any of those, do not run closeStale: run the no-reply command for each one they want closed. ` : ''}Never guess an answer, never run closeStale without their say-so, and never send a message for them. In an unattended run, do not ask: list the items in the summary and record nothing.`,
  };
}

async function readText(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

async function readLines(file) {
  return (await readText(file)).split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

/** The ledger inputs from the state directory. A missing file is empty; an unreadable one throws. */
export async function readFollowUpState(dir) {
  const [applications, outcomes, deliveryEvents, skips] = await Promise.all([
    readLines(join(dir, 'applications.ndjson')),
    readLines(join(dir, 'outcomes.ndjson')),
    readLines(join(dir, 'delivery.ndjson')),
    readText(join(dir, 'assessment-skips.json')).then((text) => (text.trim() ? JSON.parse(text) : null)),
  ]);
  return { applications, outcomes, deliveryEvents, skips };
}

/**
 * Due follow-ups from the state directory, or null when nothing is due. A missing file is empty. An
 * unreadable one also returns null: a broken outcome file must not produce nudges for answered
 * applications, and a nudge must never fail the command it is attached to.
 */
export async function readDueFollowUps({ dir, ...options }) {
  try {
    const result = dueFollowUps({ ...await readFollowUpState(dir), ...options });
    return result.dueCount ? result : null;
  } catch {
    return null;
  }
}

/** The round-end check-in from the state directory, or null. Never throws, like readDueFollowUps. */
export async function readOutcomeCheckIn({ dir, ...options }) {
  try {
    return outcomeCheckIn({ ...await readFollowUpState(dir), ...options });
  } catch {
    return null;
  }
}

export function formatFollowUps(followUps) {
  if (!followUps?.dueCount) return '';
  const { dueCount, items, remaining, staleCount, closeStale, instruction } = followUps;
  return [
    `${dueCount} ${dueCount === 1 ? 'application' : 'applications'} sent ${FOLLOW_UP_DAYS}+ days ago ${dueCount === 1 ? 'has' : 'have'} no recorded outcome.`,
    ...items.map((item) => `- ${item.company}, ${item.role} (${item.daysWaiting} days): ${item.nextStep}`),
    ...(remaining ? [`+${remaining} more.`] : []),
    ...(staleCount && closeStale ? [staleCount === 1
      ? `1 of these was sent ${NO_REPLY_DAYS}+ days ago. If it got no reply, close it in one step: ${closeStale}`
      : `${staleCount} of these were sent ${NO_REPLY_DAYS}+ days ago. If none got a reply, close them in one step: ${closeStale}`] : []),
    instruction,
  ].join('\n');
}
