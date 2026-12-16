const FORBIDDEN_KEYS = new Set([
  "distinct_id", "email", "installation_hash", "installationId", "name", "profile", "resume",
]);

function isRecord(value) {
  return Boolean(value) && !Array.isArray(value) && typeof value === "object";
}

function containsIdentity(value) {
  if (Array.isArray(value)) return value.some(containsIdentity);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, entry]) => FORBIDDEN_KEYS.has(key) || containsIdentity(entry));
}

function integer(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function metricSet(input) {
  if (!isRecord(input)) return null;
  // `interviews` is never public (decision 2026-10-22). Older relays still send it; it is ignored.
  const keys = ["installations", "activeInstallations30d", "jobsAssessed", "applicationsSubmitted", "offers"];
  const result = {};
  for (const key of keys) {
    const value = integer(input[key]);
    if (value == null) return null;
    result[key] = value;
  }
  return result;
}

function entries(input, maximum) {
  if (!Array.isArray(input) || input.length > maximum) return null;
  const result = [];
  for (const entry of input) {
    if (!isRecord(entry) || typeof entry.label !== "string" || !entry.label.trim() || entry.label.length > 80) return null;
    const count = integer(entry.count);
    if (count == null) return null;
    result.push({ label: entry.label.trim(), count });
  }
  return result;
}

const PERIOD_LIMIT = 13;

function isCalendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Optional weekly/monthly totals. Missing (older relay) means an empty list; malformed rejects. */
function periodEntries(input) {
  if (input == null) return [];
  if (!Array.isArray(input) || input.length > PERIOD_LIMIT) return null;
  const result = [];
  for (const entry of input) {
    if (!isRecord(entry) || !isCalendarDate(entry.start)) return null;
    const assessed = integer(entry.assessed);
    const submitted = integer(entry.submitted);
    if (assessed == null || submitted == null) return null;
    result.push({ start: entry.start, assessed, submitted });
  }
  return result;
}

export function validateCommunityStats(input) {
  if (!isRecord(input) || containsIdentity(input)) return { ok: false, error: "invalid_stats" };
  if (typeof input.generatedAt !== "string" || !Number.isFinite(Date.parse(input.generatedAt))) return { ok: false, error: "invalid_stats" };
  const metrics = metricSet(input.metrics);
  if (!metrics || !isRecord(input.window) || input.window.retentionMonths !== 24 || input.window.activityDays !== 30) return { ok: false, error: "invalid_stats" };
  if (!Array.isArray(input.timeline) || input.timeline.length > 31) return { ok: false, error: "invalid_stats" };
  const timeline = [];
  for (const entry of input.timeline) {
    if (!isRecord(entry) || !/^\d{4}-\d{2}-\d{2}$/.test(entry.day)) return { ok: false, error: "invalid_stats" };
    const assessed = integer(entry.assessed);
    const submitted = integer(entry.submitted);
    if (assessed == null || submitted == null) return { ok: false, error: "invalid_stats" };
    timeline.push({ day: entry.day, assessed, submitted });
  }
  if (input.periods != null && !isRecord(input.periods)) return { ok: false, error: "invalid_stats" };
  const weekly = periodEntries(input.periods?.weekly);
  const monthly = periodEntries(input.periods?.monthly);
  if (!weekly || !monthly) return { ok: false, error: "invalid_stats" };
  const ats = entries(input.breakdowns?.ats, 12);
  const seniority = entries(input.breakdowns?.seniority, 12);
  const outcomes = entries(input.breakdowns?.outcomes, 12);
  if (!ats || !seniority || !outcomes) return { ok: false, error: "invalid_stats" };
  if (input.privacy?.aggregateOnly !== true || input.privacy?.identityCollected !== false || integer(input.privacy?.minimumSegmentCount) == null) {
    return { ok: false, error: "invalid_stats" };
  }
  return { ok: true, data: {
    generatedAt: new Date(input.generatedAt).toISOString(),
    window: { retentionMonths: 24, activityDays: 30 },
    metrics,
    timeline,
    periods: { weekly, monthly },
    breakdowns: { ats, seniority, outcomes: publicOutcomeEntries(outcomes) },
    privacy: {
      aggregateOnly: true,
      minimumSegmentCount: input.privacy.minimumSegmentCount,
      identityCollected: false,
    },
    disclosure: { includesHistoricalBackfill: true },
  } };
}

/**
 * Start (YYYY-MM-DD, UTC) of the week (Monday) or calendar month that contains `now`.
 * Matches the relay's period boundaries, so the reader's clock, not a cached payload,
 * decides which bar is still "so far".
 * @param {"week" | "month"} unit
 * @param {Date} [now]
 * @returns {string}
 */
export function currentPeriodStart(unit, now = new Date()) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const start = unit === "month"
    ? new Date(Date.UTC(year, month, 1))
    : new Date(Date.UTC(year, month, now.getUTCDate() - ((now.getUTCDay() + 6) % 7)));
  return start.toISOString().slice(0, 10);
}

/**
 * Outcome labels that are collected privately but never returned or displayed on any
 * public surface (decisions 2026-10-21 / 2026-10-22: the interviews count is not public).
 */
export const HIDDEN_PUBLIC_OUTCOME_LABELS = Object.freeze(["interview", "interviews"]);

/**
 * Outcome breakdown entries that are safe to render publicly.
 * @template {{ label: string; count: number }} T
 * @param {T[]} [outcomes]
 * @returns {T[]}
 */
export function publicOutcomeEntries(outcomes = []) {
  return outcomes.filter((entry) => !HIDDEN_PUBLIC_OUTCOME_LABELS.includes(String(entry.label).trim().toLowerCase()));
}

export function deriveCommunityStats(input) {
  const metrics = input.metrics;
  const outcomesReported = input.breakdowns.outcomes.reduce((sum, entry) => sum + entry.count, 0);
  return {
    activeInstallations30d: metrics.activeInstallations30d,
    applicationsSubmitted: metrics.applicationsSubmitted,
    jobsAssessed: metrics.jobsAssessed,
    totalInstallations: metrics.installations,
    outcomesReported,
    outcomeCoverage: metrics.applicationsSubmitted
      ? Math.round((outcomesReported / metrics.applicationsSubmitted) * 1000) / 10
      : 0,
  };
}
