const CACHE_SECONDS = 15 * 60;
const ACTIVE_REFRESH_SECONDS = 15 * 60;
const MIN_SEGMENT_COUNT = 3;
const PERIOD_COUNT = 12;
const lastGoodStats = new Map();
export const PUBLIC_STATS_SNAPSHOT_KEY = 'public-stats:v1';
const LAST_GOOD_LIMIT = 50;

function rememberLastGood(key, response) {
  lastGoodStats.delete(key);
  lastGoodStats.set(key, response.clone());
  if (lastGoodStats.size > LAST_GOOD_LIMIT) lastGoodStats.delete(lastGoodStats.keys().next().value);
}

const LIFETIME_COLUMNS = new Set([
  'installations',
  'jobs_assessed',
  'applications_submitted',
  'interviews',
  'offers',
]);

const STALE_SECONDS = 3600;

/** Seconds until the next UTC week (Monday) or calendar-month start, whichever comes first. */
function nextPeriodRollover(now) {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  while (next.getUTCDay() !== 1 && next.getUTCDate() !== 1) next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

export function secondsUntilPeriodRollover(now = new Date()) {
  return Math.max(1, Math.ceil((nextPeriodRollover(now).getTime() - now.getTime()) / 1000));
}

/**
 * Shared-cache lifetime that never crosses a week or month rollover, so a cached payload
 * cannot keep showing the previous period as the current one after the boundary.
 */
export function publicStatsCacheControl(now = new Date(), maxFreshSeconds = CACHE_SECONDS) {
  const untilRollover = secondsUntilPeriodRollover(now);
  const fresh = Math.max(1, Math.min(CACHE_SECONDS, maxFreshSeconds, untilRollover));
  const stale = Math.max(0, Math.min(STALE_SECONDS, untilRollover - fresh));
  return `public, max-age=${Math.min(60, fresh)}, s-maxage=${fresh}, stale-while-revalidate=${stale}`;
}

function responseHeaders(now = new Date(), maxFreshSeconds = CACHE_SECONDS) {
  return {
    'cache-control': publicStatsCacheControl(now, maxFreshSeconds),
    'content-type': 'application/json; charset=utf-8',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  };
}

function number(value) {
  const result = Number(value ?? 0);
  return Number.isFinite(result) && result >= 0 ? result : 0;
}

function suppressSmallSegments(entries) {
  const visible = [];
  let suppressed = 0;
  for (const entry of entries) {
    const count = number(entry.count);
    const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : 'unspecified';
    if (count < MIN_SEGMENT_COUNT) suppressed += count;
    else visible.push({ label, count });
  }
  if (suppressed) visible.push({ label: 'other', count: suppressed });
  return visible;
}

async function anonymousInstallationHash(installationId, secret) {
  if (typeof secret !== 'string' || secret.length < 24) throw new Error('Signing secret is not configured.');
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(`public-stats:${installationId}`));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function dailyIncrement(db, day, metric, segment = '') {
  return db.prepare(`
    INSERT INTO public_daily_metrics (day, metric, segment, count)
    VALUES (?, ?, ?, 1)
    ON CONFLICT(day, metric, segment) DO UPDATE SET count = count + 1
  `).bind(day, metric, segment);
}

async function increment(db, day, metric, segment = '') {
  await dailyIncrement(db, day, metric, segment).run();
}

function lifetimeRowStatement(db, nowIso) {
  return db.prepare(`
    INSERT OR IGNORE INTO public_stats_lifetime (
      id, installations, jobs_assessed, applications_submitted, interviews, offers,
      active_installations_30d, refreshed_at
    ) VALUES (1, 0, 0, 0, 0, 0, 0, ?)
  `).bind(nowIso);
}

async function ensureLifetimeRow(db, nowIso) {
  await lifetimeRowStatement(db, nowIso).run();
}

function lifetimeBump(db, column, nowIso) {
  if (!LIFETIME_COLUMNS.has(column)) throw new Error(`Invalid lifetime column: ${column}`);
  return db.prepare(`
    UPDATE public_stats_lifetime
    SET ${column} = ${column} + 1,
        refreshed_at = ?
    WHERE id = 1
  `).bind(nowIso);
}

/**
 * Count one event in its day row and in the lifetime total together. The two used to be
 * separate best-effort writes, so a failure between them left the daily rows (and the
 * period chart) ahead of the headline total. One D1 batch is one transaction.
 */
async function countMetric(db, day, metric, nowIso) {
  const statements = [lifetimeRowStatement(db, nowIso), dailyIncrement(db, day, metric), lifetimeBump(db, metric, nowIso)];
  if (typeof db.batch === 'function') await db.batch(statements);
  else for (const statement of statements) await statement.run();
}

async function bumpLifetime(db, column, nowIso) {
  await ensureLifetimeRow(db, nowIso);
  await lifetimeBump(db, column, nowIso).run();
}

/** Refresh the rolling 30d active-installation counter (indexed COUNT, not per-request). */
export async function refreshActiveInstallations30d(db, now = new Date()) {
  if (!db?.prepare) return;
  const nowIso = now.toISOString();
  await ensureLifetimeRow(db, nowIso);
  await db.prepare(`
    UPDATE public_stats_lifetime
    SET active_installations_30d = (
      SELECT COUNT(*) FROM public_installations
      WHERE last_active_at >= datetime('now', '-30 days')
    ),
    refreshed_at = ?
    WHERE id = 1
  `).bind(nowIso).run();
}

/**
 * True when an event is real use of an installation. installation_started alone does not count,
 * and neither does a bare `ledger add` command completion: a real submission also sends
 * application_submitted, while a fixture/sandbox apply (applyKind=fixture, e.g. the test suite)
 * sends only command_completed{command: 'apply'}. The offline demo (demo_started, demo_completed)
 * runs on sample data before any setup, so it is not real use either.
 */
const NOT_INSTALL_ACTIVITY = new Set(['installation_started', 'demo_started', 'demo_completed']);

export function isCountableInstallActivity(event) {
  if (!event || typeof event.event !== 'string') return false;
  if (NOT_INSTALL_ACTIVITY.has(event.event)) return false;
  if (event.event === 'command_completed' && event.properties?.command === 'apply') return false;
  return true;
}

export async function recordPublicAggregate(db, event, signingSecret, now = new Date()) {
  if (!db?.prepare) return;
  const day = now.toISOString().slice(0, 10);
  const nowIso = now.toISOString();
  const active = event.event === 'job_assessed' || event.event === 'application_submitted';
  const countable = isCountableInstallActivity(event);
  if (event.event === 'installation_started' || countable) {
    const installationHash = await anonymousInstallationHash(event.installationId, signingSecret);
    if (event.event === 'installation_started') {
      // Registered, not counted: the public total only grows at the first real activity.
      await db.prepare(`
        INSERT OR IGNORE INTO public_installations (installation_hash, installed_at, last_active_at, uncounted)
        VALUES (?, ?, NULL, 1)
      `).bind(installationHash, nowIso).run();
    } else {
      // One statement per event: inserts a counted row, or flips a registered row to counted.
      // Already-counted installations match no row to change (no write).
      const counted = await db.prepare(`
        INSERT INTO public_installations (installation_hash, installed_at, last_active_at, uncounted)
        VALUES (?, ?, ?, 0)
        ON CONFLICT(installation_hash) DO UPDATE SET uncounted = 0
        WHERE public_installations.uncounted = 1
      `).bind(installationHash, nowIso, active ? nowIso : null).run();
      if (number(counted?.meta?.changes) > 0) await bumpLifetime(db, 'installations', nowIso);
      if (active) {
        await db.prepare(`
          UPDATE public_installations
          SET last_active_at = ?
          WHERE installation_hash = ?
        `).bind(nowIso, installationHash).run();
      }
    }
  }
  if (event.event === 'job_assessed') {
    await countMetric(db, day, 'jobs_assessed', nowIso);
  }
  if (event.event === 'application_submitted') {
    await countMetric(db, day, 'applications_submitted', nowIso);
    await increment(db, day, 'ats', event.properties.ats);
  }
  if (event.event === 'job_discovered') await increment(db, day, 'seniority', event.properties.seniority);
  if (event.event === 'outcome_recorded') {
    await increment(db, day, 'outcome', event.properties.outcome);
    if (event.properties.outcome === 'interview') {
      await countMetric(db, day, 'interviews', nowIso);
    }
    if (event.properties.outcome === 'offer') {
      await countMetric(db, day, 'offers', nowIso);
    }
  }
}

const HIDDEN_OUTCOME_LABELS = new Set(['interview', 'interviews']);

function publicOutcomes(entries) {
  return entries.filter((entry) => !HIDDEN_OUTCOME_LABELS.has(String(entry?.label ?? '').trim().toLowerCase()));
}

function rows(result) {
  return Array.isArray(result?.results) ? result.results : [];
}

/** The last PERIOD_COUNT period starts (UTC, oldest first), ending with the one containing `now`. */
export function periodStarts(now, unit) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const starts = [];
  for (let back = PERIOD_COUNT - 1; back >= 0; back -= 1) {
    const date = unit === 'month'
      ? new Date(Date.UTC(year, month - back, 1))
      : new Date(Date.UTC(year, month, now.getUTCDate() - ((now.getUTCDay() + 6) % 7) - back * 7));
    starts.push(date.toISOString().slice(0, 10));
  }
  return starts;
}

/**
 * Weekly and monthly totals: { start: 'YYYY-MM-DD', assessed, submitted }, oldest first.
 * Every calendar period is present (gaps are zero) and the last entry is always the current
 * period. Leading empty periods (before any data existed) are trimmed; no data at all is [].
 */
function periodRows(result, starts) {
  const totals = new Map(rows(result).map((entry) => [String(entry.start), entry]));
  const filled = starts.map((start) => ({
    start,
    assessed: number(totals.get(start)?.assessed),
    submitted: number(totals.get(start)?.submitted),
  }));
  const first = filled.findIndex((entry) => entry.assessed || entry.submitted);
  return first === -1 ? [] : filled.slice(first);
}

async function readLifetimeTotals(db, now = new Date()) {
  const selectLifetime = () => db.prepare(`
    SELECT installations, active_installations_30d, jobs_assessed, applications_submitted,
           offers, refreshed_at
    FROM public_stats_lifetime
    WHERE id = 1
  `).first();
  let lifetime = await selectLifetime();
  const refreshedAt = Date.parse(String(lifetime?.refreshed_at ?? ''));
  const stale = !lifetime
    || !Number.isFinite(refreshedAt)
    || (now.getTime() - refreshedAt) > ACTIVE_REFRESH_SECONDS * 1000;
  if (stale) {
    await refreshActiveInstallations30d(db, now);
    lifetime = await selectLifetime();
  }
  return lifetime ?? {
    installations: 0,
    active_installations_30d: 0,
    jobs_assessed: 0,
    applications_submitted: 0,
    offers: 0,
  };
}

export async function buildPublicStats(db, now = new Date()) {
  if (!db?.prepare) throw new Error('Public aggregate store is not configured.');
  const weekStarts = periodStarts(now, 'week');
  const monthStarts = periodStarts(now, 'month');
  // Prepare and bind before any query starts, so a setup error cannot leave queries running unobserved.
  // Weeks start on Monday (UTC). 'weekday 0' moves to the coming Sunday (or stays on Sunday),
  // then -6 days lands on that week's Monday. Bounds come from periodStarts(now).
  const weeklyQuery = db.prepare(`
      SELECT date(day, 'weekday 0', '-6 days') AS start,
        SUM(CASE WHEN metric = 'jobs_assessed' THEN count ELSE 0 END) AS assessed,
        SUM(CASE WHEN metric = 'applications_submitted' THEN count ELSE 0 END) AS submitted
      FROM public_daily_metrics
      WHERE day >= ? AND metric IN ('jobs_assessed', 'applications_submitted')
      GROUP BY start ORDER BY start
    `).bind(weekStarts[0]);
  // Calendar months (UTC).
  const monthlyQuery = db.prepare(`
      SELECT substr(day, 1, 7) || '-01' AS start,
        SUM(CASE WHEN metric = 'jobs_assessed' THEN count ELSE 0 END) AS assessed,
        SUM(CASE WHEN metric = 'applications_submitted' THEN count ELSE 0 END) AS submitted
      FROM public_daily_metrics
      WHERE day >= ? AND metric IN ('jobs_assessed', 'applications_submitted')
      GROUP BY start ORDER BY start
    `).bind(monthStarts[0]);
  const [lifetime, timeline, ats, seniority, outcomes, weekly, monthly] = await Promise.all([
    readLifetimeTotals(db, now),
    db.prepare(`
      SELECT day,
        SUM(CASE WHEN metric = 'jobs_assessed' THEN count ELSE 0 END) AS assessed,
        SUM(CASE WHEN metric = 'applications_submitted' THEN count ELSE 0 END) AS submitted
      FROM public_daily_metrics
      WHERE day >= date('now', '-30 days')
        AND metric IN ('jobs_assessed', 'applications_submitted')
      GROUP BY day ORDER BY day
    `).all(),
    db.prepare(`SELECT segment AS label, SUM(count) AS count FROM public_daily_metrics WHERE day >= date('now', '-90 days') AND metric = 'ats' GROUP BY segment ORDER BY count DESC, label LIMIT 12`).all(),
    db.prepare(`SELECT segment AS label, SUM(count) AS count FROM public_daily_metrics WHERE day >= date('now', '-90 days') AND metric = 'seniority' GROUP BY segment ORDER BY count DESC, label LIMIT 12`).all(),
    db.prepare(`SELECT segment AS label, SUM(count) AS count FROM public_daily_metrics WHERE day >= date('now', '-365 days') AND metric = 'outcome' AND segment NOT IN ('interview', 'interviews') GROUP BY segment ORDER BY count DESC, label`).all(),
    weeklyQuery.all(),
    monthlyQuery.all(),
  ]);
  const totals = lifetime ?? {};
  const segment = (result) => suppressSmallSegments(Array.isArray(result) ? result : rows(result));
  return {
    generatedAt: now.toISOString(),
    window: { retentionMonths: 24, activityDays: 30 },
    metrics: {
      installations: number(totals.installations),
      activeInstallations30d: number(totals.active_installations_30d),
      jobsAssessed: number(totals.jobs_assessed),
      applicationsSubmitted: number(totals.applications_submitted),
      // The interviews count is collected (public_stats_lifetime.interviews) but never public.
      offers: number(totals.offers),
    },
    timeline: rows(timeline).map((entry) => ({ day: String(entry.day), assessed: number(entry.assessed), submitted: number(entry.submitted) })),
    periods: { weekly: periodRows(weekly, weekStarts), monthly: periodRows(monthly, monthStarts) },
    breakdowns: { ats: segment(ats), seniority: segment(seniority), outcomes: segment(publicOutcomes(rows(outcomes))) },
    privacy: { aggregateOnly: true, minimumSegmentCount: MIN_SEGMENT_COUNT, identityCollected: false },
  };
}

/** The cron rewrites the snapshot every 30 minutes; allow one missed tick before rebuilding from D1. */
export const SNAPSHOT_MAX_AGE_SECONDS = 45 * 60;

/**
 * True when a snapshot built at `generatedAt` can still be served at `now`: it is recent and
 * no week or month rollover has happened since, so its "current period" is still current.
 */
export function isSnapshotServable(generatedAt, now = new Date()) {
  const built = new Date(generatedAt);
  if (!Number.isFinite(built.getTime())) return false;
  const ageMs = now.getTime() - built.getTime();
  if (ageMs < 0 || ageMs > SNAPSHOT_MAX_AGE_SECONDS * 1000) return false;
  return now.getTime() < nextPeriodRollover(built).getTime();
}

/**
 * Serve the cron-built KV snapshot when it is fresh, so a cache miss costs one KV read
 * instead of a full set of D1 aggregate queries (hosted #73: stay inside the D1 free tier).
 */
async function freshSnapshotResponse(env, now = new Date()) {
  if (!env.LIVE_JOBS_SNAPSHOT?.get) return null;
  try {
    const snapshot = await env.LIVE_JOBS_SNAPSHOT.get(PUBLIC_STATS_SNAPSHOT_KEY);
    if (!snapshot) return null;
    const { generatedAt } = JSON.parse(snapshot);
    if (!isSnapshotServable(generatedAt, now)) return null;
    // Cache only for what is left of the 45-minute window, so served data is never older than that.
    const remaining = Math.floor(SNAPSHOT_MAX_AGE_SECONDS - (now.getTime() - new Date(generatedAt).getTime()) / 1000);
    return new Response(snapshot, { status: 200, headers: { ...responseHeaders(now, remaining), 'x-public-stats-source': 'snapshot' } });
  } catch {
    return null; /* Fall through to D1 on any KV or parse problem. */
  }
}

export async function publicStatsResponse(request, env) {
  if (request.method !== 'GET') return new Response(JSON.stringify({ error: 'method_not_allowed' }), { status: 405, headers: responseHeaders() });
  if (!env.PUBLIC_STATS_DB?.prepare) {
    return new Response(JSON.stringify({ error: 'stats_unavailable' }), { status: 503, headers: { ...responseHeaders(), 'cache-control': 'no-store', 'retry-after': '60' } });
  }
  const cache = globalThis.caches?.default;
  const cacheKey = new Request(request.url, { method: 'GET' });
  const cached = cache ? await cache.match(cacheKey) : null;
  if (cached) return cached;
  const fresh = await freshSnapshotResponse(env);
  if (fresh) {
    rememberLastGood(cacheKey.url, fresh);
    if (cache) await cache.put(cacheKey, fresh.clone());
    return fresh;
  }
  try {
    if (!env.PUBLIC_STATS_DB?.prepare) throw new Error('Public aggregate store is not configured.');
    const now = new Date();
    const stats = await buildPublicStats(env.PUBLIC_STATS_DB, now);
    const result = new Response(JSON.stringify(stats), { status: 200, headers: { ...responseHeaders(now), 'x-public-stats-source': 'd1' } });
    rememberLastGood(cacheKey.url, result);
    if (cache) await cache.put(cacheKey, result.clone());
    return result;
  } catch {
    let lastGood = lastGoodStats.get(cacheKey.url) ?? null;
    if (!lastGood && env.LIVE_JOBS_SNAPSHOT?.get) {
      try {
        const snapshot = await env.LIVE_JOBS_SNAPSHOT.get(PUBLIC_STATS_SNAPSHOT_KEY);
        if (snapshot) lastGood = new Response(snapshot, { status: 200, headers: responseHeaders() });
      } catch { /* KV is a best-effort stale fallback. */ }
    }
    if (lastGood) {
      const fallback = lastGood.clone();
      fallback.headers.set('x-last-good', '1');
      return fallback;
    }
    return new Response(JSON.stringify({ error: 'stats_unavailable' }), { status: 503, headers: { ...responseHeaders(), 'cache-control': 'no-store', 'retry-after': '60' } });
  }
}

/** Cron-only durable fallback: one write at most every 30 minutes (48/day). */
export async function maybeWritePublicStatsSnapshot(env, scheduledTime) {
  const kv = env.LIVE_JOBS_SNAPSHOT;
  const date = scheduledTime == null ? new Date() : new Date(scheduledTime);
  if (!kv?.put || !env.PUBLIC_STATS_DB?.prepare || !Number.isFinite(date.getTime())) return false;
  const minute = date.getUTCHours() * 60 + date.getUTCMinutes();
  if (minute % 30 !== 0) return false;
  const stats = await buildPublicStats(env.PUBLIC_STATS_DB, date);
  await kv.put(PUBLIC_STATS_SNAPSHOT_KEY, JSON.stringify(stats), { metadata: { builtAt: date.toISOString() } });
  return true;
}
