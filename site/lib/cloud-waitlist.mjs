/**
 * Free Cloud waitlist (#414). One row per email: the email, pending/active status,
 * a confirmation token hash, an unsubscribe token, and timestamps. Nothing else:
 * no name, no IP address, no tracking. Double opt-in through the same Resend
 * sender as job alerts; unconfirmed rows are deleted after 7 days.
 */
import {
  CONFIRM_TTL_MS,
  PENDING_RETENTION_MS,
  emailDocument,
  escapeHtml,
  hashAlertToken,
  newAlertToken,
  normalizeAlertEmail,
} from "./job-alerts.mjs";
import { redactLogDetail } from "./log-redaction.mjs";

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** A pending sign-up gets at most one confirmation email per window. */
export const RESEND_COOLDOWN_MS = 10 * 60 * 1000;
/**
 * Each wait before another confirmation email is at least this many times the
 * time between sign-up and the last email. With a 10-minute first wait and a
 * 7-day life for an unconfirmed row, a pending row gets at most 3 resends
 * (10 min, ~2 h, ~20 h after sign-up), using only the timestamps we already keep.
 */
export const RESEND_BACKOFF_FACTOR = 10;
/** Every accepted join answers in at least this long, so the timing does not show who got an email. */
export const JOIN_MIN_LATENCY_MS = 1200;
const SANS = "'DM Sans', system-ui, sans-serif";

export const WAITLIST_SCHEMA = Object.freeze([
  `CREATE TABLE IF NOT EXISTS cloud_waitlist (
    id TEXT PRIMARY KEY NOT NULL,
    email TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'active')),
    confirm_token_hash TEXT,
    unsubscribe_token TEXT NOT NULL,
    confirm_expires_at TEXT,
    created_at TEXT NOT NULL,
    confirmed_at TEXT,
    updated_at TEXT NOT NULL
  )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_cloud_waitlist_email ON cloud_waitlist (email)",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_cloud_waitlist_unsubscribe_token ON cloud_waitlist (unsubscribe_token)",
  "CREATE INDEX IF NOT EXISTS idx_cloud_waitlist_confirm_token_hash ON cloud_waitlist (confirm_token_hash)",
]);

/** @param {{ prepare: Function }} db */
export async function ensureWaitlistSchema(db) {
  for (const sql of WAITLIST_SCHEMA) await db.prepare(sql).bind().run();
}

const COLUMNS = "id, email, status, confirm_token_hash, unsubscribe_token, confirm_expires_at, created_at, confirmed_at, updated_at";

function fromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    status: row.status,
    confirmTokenHash: row.confirm_token_hash,
    unsubscribeToken: row.unsubscribe_token,
    confirmExpiresAt: row.confirm_expires_at,
    createdAt: row.created_at,
    confirmedAt: row.confirmed_at,
    updatedAt: row.updated_at,
  };
}

/** @param {{ prepare: Function }} db */
export function createSqlWaitlistStore(db) {
  const first = async (sql, args) => fromRow(await db.prepare(sql).bind(...args).first());
  const changes = async (sql, args) => {
    const result = await db.prepare(sql).bind(...args).run();
    return result?.meta?.changes ?? result?.changes ?? 0;
  };
  return {
    getByEmail: (email) => first(`SELECT ${COLUMNS} FROM cloud_waitlist WHERE email = ?`, [email]),
    getByConfirmHash: (hash) => first(`SELECT ${COLUMNS} FROM cloud_waitlist WHERE confirm_token_hash = ?`, [hash]),
    async insert(row) {
      await changes(`INSERT INTO cloud_waitlist (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
        row.id, row.email, row.status, row.confirmTokenHash, row.unsubscribeToken,
        row.confirmExpiresAt, row.createdAt, row.confirmedAt, row.updatedAt,
      ]);
    },
    /**
     * Compare-and-set on the current confirm hash, so only one of several simultaneous requests wins.
     * created_at is never rewritten, so a re-requested row is still purged 7 days after sign-up.
     */
    async replacePending(row, expectedHash) {
      return await changes("UPDATE cloud_waitlist SET status = 'pending', confirm_token_hash = ?, confirm_expires_at = ?, confirmed_at = NULL, updated_at = ? WHERE id = ? AND status = 'pending' AND confirm_token_hash = ?", [
        row.confirmTokenHash, row.confirmExpiresAt, row.updatedAt, row.id, expectedHash,
      ]) === 1;
    },
    async activate(id, confirmTokenHash, confirmedAt) {
      return await changes("UPDATE cloud_waitlist SET status = 'active', confirmed_at = ?, confirm_token_hash = NULL, confirm_expires_at = NULL, updated_at = ? WHERE id = ? AND status = 'pending' AND confirm_token_hash = ?", [confirmedAt, confirmedAt, id, confirmTokenHash]) === 1;
    },
    deleteById: async (id) => await changes("DELETE FROM cloud_waitlist WHERE id = ?", [id]) === 1,
    deleteByUnsubscribeToken: async (token) => await changes("DELETE FROM cloud_waitlist WHERE unsubscribe_token = ?", [token]) === 1,
    deleteExpiredPending: (cutoffIso) => changes("DELETE FROM cloud_waitlist WHERE status = 'pending' AND created_at <= ?", [cutoffIso]),
  };
}

export function createMemoryWaitlistStore() {
  /** @type {Map<string, any>} */
  const rows = new Map();
  const list = () => [...rows.values()];
  return {
    rows,
    getByEmail: async (email) => list().find((row) => row.email === email) ?? null,
    getByConfirmHash: async (hash) => list().find((row) => row.confirmTokenHash === hash) ?? null,
    async insert(row) {
      if (list().some((existing) => existing.email === row.email)) throw new Error("UNIQUE constraint failed: cloud_waitlist.email");
      rows.set(row.id, { ...row });
    },
    async replacePending(row, expectedHash) {
      const existing = rows.get(row.id);
      if (!existing || existing.status !== "pending" || existing.confirmTokenHash !== expectedHash) return false;
      rows.set(row.id, { ...existing, ...row, status: "pending", confirmedAt: null, createdAt: existing.createdAt });
      return true;
    },
    async activate(id, confirmTokenHash, confirmedAt) {
      const row = rows.get(id);
      if (!row || row.status !== "pending" || row.confirmTokenHash !== confirmTokenHash) return false;
      rows.set(id, { ...row, status: "active", confirmedAt, confirmTokenHash: null, confirmExpiresAt: null, updatedAt: confirmedAt });
      return true;
    },
    deleteById: async (id) => rows.delete(id),
    async deleteByUnsubscribeToken(token) {
      const row = list().find((entry) => entry.unsubscribeToken === token);
      return row ? rows.delete(row.id) : false;
    },
    async deleteExpiredPending(cutoffIso) {
      let removed = 0;
      for (const row of list()) if (row.status === "pending" && row.createdAt <= cutoffIso && rows.delete(row.id)) removed += 1;
      return removed;
    },
  };
}

/** @param {string} origin @param {string} unsubscribeToken @param {string} [confirmToken] */
export function waitlistLinks(origin, unsubscribeToken, confirmToken = "") {
  const base = String(origin || "https://jobappagent.com").replace(/\/$/, "");
  return {
    unsubscribeUrl: `${base}/waitlist/unsubscribe?token=${encodeURIComponent(unsubscribeToken)}`,
    oneClickUrl: `${base}/api/waitlist/unsubscribe?token=${encodeURIComponent(unsubscribeToken)}`,
    confirmUrl: confirmToken ? `${base}/waitlist/confirm?token=${encodeURIComponent(confirmToken)}` : "",
  };
}

/** @param {{ origin: string, confirmToken: string, unsubscribeToken: string }} input */
export function renderWaitlistConfirmEmail(input) {
  const links = waitlistLinks(input.origin, input.unsubscribeToken, input.confirmToken);
  const subject = "Confirm your place on the JobAppAgent Cloud waitlist";
  const summary = "Confirm your email and we will write when Cloud launches. You can leave the list any time.";
  const text = [subject, "", summary, "", links.confirmUrl, "", "Didn't ask for this? Ignore this email.", `Leave the list: ${links.unsubscribeUrl}`].join("\n");
  const html = emailDocument([
    `<p style="margin:0 0 8px;color:#334155">${escapeHtml(summary)}</p>`,
    `<p style="margin:20px 0 28px"><a href="${escapeHtml(links.confirmUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;font:700 15px/1 ${SANS};text-decoration:none;border-radius:999px;padding:16px 22px">Confirm my place</a></p>`,
    `<p style="margin:0;color:#5b6b80;font-size:14px;line-height:20px">Didn't ask for this? Ignore this email. <a href="${escapeHtml(links.unsubscribeUrl)}" style="color:#5b6b80">Leave the list</a></p>`,
  ].join(""));
  return {
    subject,
    text,
    html,
    headers: { "List-Unsubscribe": `<${links.oneClickUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    toLinks: links,
  };
}

/**
 * When a pending row may get its next confirmation email: 10 minutes after the
 * first one, then a wait 10 times the time from sign-up to the last email.
 * @param {{ createdAt: string, updatedAt: string }} row
 */
export function nextResendAt(row) {
  const created = Date.parse(row.createdAt);
  const lastSent = Date.parse(row.updatedAt);
  if (!Number.isFinite(created) || !Number.isFinite(lastSent)) return lastSent + RESEND_COOLDOWN_MS;
  return lastSent + Math.max(RESEND_COOLDOWN_MS, RESEND_BACKOFF_FACTOR * (lastSent - created));
}

/**
 * Run a join and answer no sooner than `minMs` after it started, whatever the
 * outcome, so a new or re-sent address and a confirmed or cooling-down one look
 * the same from outside. A failure is delayed too, then thrown again.
 * @template T
 * @param {() => Promise<T>} task
 * @param {number} [minMs]
 * @param {{ now?: () => number, sleep?: (ms: number) => Promise<void> }} [clock]
 * @returns {Promise<T>}
 */
export async function withMinimumLatency(task, minMs = JOIN_MIN_LATENCY_MS, clock = {}) {
  const now = clock.now ?? Date.now;
  const sleep = clock.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const started = now();
  const pad = async () => {
    const left = minMs - (now() - started);
    if (left > 0) await sleep(left);
  };
  try {
    const result = await task();
    await pad();
    return result;
  } catch (error) {
    await pad();
    throw error;
  }
}

/**
 * @param {ReturnType<typeof createSqlWaitlistStore>} store
 * @param {{ enabled: boolean, send: Function }} mailer
 * @param {{ email: unknown, trap?: unknown, origin: string, now: number }} input
 * Every accepted address gets the same answer ("pending"), whether it is new,
 * pending or already confirmed, so the form cannot reveal who is on the list.
 *
 * @returns {Promise<{ ok: true, state: "pending" } | { ok: false, error: "invalid_email" | "waitlist_disabled" | "mail_failed" }>}
 */
export async function joinWaitlist(store, mailer, input) {
  // Honeypot: a filled hidden field looks like success to a bot and stores nothing.
  if (typeof input.trap === "string" && input.trap.trim()) return { ok: true, state: "pending" };
  const email = normalizeAlertEmail(input.email);
  if (!email) return { ok: false, error: "invalid_email" };
  await store.deleteExpiredPending(new Date(input.now - PENDING_RETENTION_MS).toISOString());
  const existing = await store.getByEmail(email);
  if (!mailer.enabled) return { ok: false, error: "waitlist_disabled" };
  // Already confirmed: same answer, no email.
  if (existing?.status === "active") return { ok: true, state: "pending" };
  // Pending and emailed recently: same answer, no new email, so the form cannot flood an inbox.
  // Accepted trade-off of the 3-resend cap: someone who used all three and let the last link
  // expire gets no new email until the 7-day purge, unless they open the expired link (which
  // deletes the row so they can join again at once).
  if (existing && input.now < nextResendAt(existing)) return { ok: true, state: "pending" };

  const nowIso = new Date(input.now).toISOString();
  const createdAt = existing && Number.isFinite(Date.parse(existing.createdAt)) ? existing.createdAt : nowIso;
  // A resent link never outlives the row: it expires no later than the 7-day purge,
  // so a first resend late in the week gets a link that lasts only until then.
  const confirmExpiresAt = Math.min(input.now + CONFIRM_TTL_MS, Date.parse(createdAt) + PENDING_RETENTION_MS);
  const confirmToken = newAlertToken();
  const row = {
    id: existing?.id || crypto.randomUUID(),
    email,
    status: "pending",
    confirmTokenHash: await hashAlertToken(confirmToken),
    unsubscribeToken: existing?.unsubscribeToken || newAlertToken(),
    confirmExpiresAt: new Date(confirmExpiresAt).toISOString(),
    createdAt,
    confirmedAt: null,
    updatedAt: nowIso,
  };
  if (existing) {
    // Another simultaneous request already replaced this row and owns the email.
    if (!(await store.replacePending(row, existing.confirmTokenHash))) return { ok: true, state: "pending" };
  } else {
    try {
      await store.insert(row);
    } catch (error) {
      // Two joins for the same new address at once: the other request owns the email.
      if (/UNIQUE/i.test(String(error?.message ?? error))) return { ok: true, state: "pending" };
      throw error;
    }
  }

  const message = renderWaitlistConfirmEmail({ origin: input.origin, confirmToken, unsubscribeToken: row.unsubscribeToken });
  const sent = await mailer.send({ ...message, to: email });
  if (!sent.ok) {
    // Roll back only our own write; a newer request's row stays untouched.
    if (existing) await store.replacePending(existing, row.confirmTokenHash);
    else await store.deleteById(row.id);
    return { ok: false, error: sent.error === "disabled" ? "waitlist_disabled" : "mail_failed" };
  }
  return { ok: true, state: "pending" };
}

/** @returns {Promise<"ready" | "invalid" | "expired">} */
export async function waitlistConfirmState(store, token, now) {
  if (!TOKEN_PATTERN.test(token || "")) return "invalid";
  const row = await store.getByConfirmHash(await hashAlertToken(token));
  if (!row || row.status !== "pending") return "invalid";
  if (Date.parse(row.confirmExpiresAt) <= now) {
    await store.deleteById(row.id);
    return "expired";
  }
  return "ready";
}

export async function confirmWaitlist(store, token, now) {
  const state = await waitlistConfirmState(store, token, now);
  if (state !== "ready") return { ok: false, error: state };
  const hash = await hashAlertToken(token);
  const row = await store.getByConfirmHash(hash);
  if (!row || !(await store.activate(row.id, hash, new Date(now).toISOString()))) return { ok: false, error: "invalid" };
  return { ok: true };
}

export async function leaveWaitlist(store, token) {
  if (!TOKEN_PATTERN.test(token || "")) return { ok: true, removed: false };
  return { ok: true, removed: await store.deleteByUnsubscribeToken(token) };
}

/** Daily purge (job-alerts cron): drop unconfirmed sign-ups older than 7 days. */
export async function purgeExpiredWaitlist(store, now) {
  return { removed: await store.deleteExpiredPending(new Date(now - PENDING_RETENTION_MS).toISOString()) };
}

/**
 * The cron's waitlist step. Never throws, so a waitlist problem cannot block the
 * job-alert digest, but a failure is logged (scrubbed of email addresses) and
 * reported as `{ error }` so the dispatcher can raise a warning: the privacy page
 * promises unconfirmed sign-ups are deleted after 7 days.
 * @param {() => Promise<{ store: any, ready?: Promise<unknown> }>} open
 * @param {number} now
 * @param {{ error?: Function }} [logger]
 */
export async function runWaitlistPurge(open, now, logger = console) {
  try {
    const runtime = await open();
    await runtime.ready;
    return await purgeExpiredWaitlist(runtime.store, now);
  } catch (error) {
    const detail = redactLogDetail(error instanceof Error ? `${error.name}: ${error.message}` : "unknown");
    logger.error?.(`[cloud-waitlist] purge failed: ${detail}`);
    return { error: "purge_failed" };
  }
}

/**
 * GitHub Actions warning line for the daily dispatcher when the Worker reports a
 * failed waitlist purge, or "" when the purge ran. Carries no addresses.
 * @param {unknown} response the JSON answer of the `purge` action
 */
export function waitlistPurgeWarning(response) {
  const waitlist = /** @type {{ waitlist?: { error?: unknown } } | null} */ (response)?.waitlist;
  if (!waitlist?.error) return "";
  const code = String(waitlist.error).replace(/[^a-z0-9_]/gi, "").slice(0, 40) || "unknown";
  return `::warning title=Cloud waitlist purge failed::Unconfirmed waitlist sign-ups were not deleted today (${code}). The privacy page promises deletion after 7 days; check the site Worker logs.`;
}

export function isWaitlistToken(token) {
  return TOKEN_PATTERN.test(token || "");
}
