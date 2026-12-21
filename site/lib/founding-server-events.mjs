/**
 * Server-side founding funnel events (`/api/checkout`, Dodo webhook).
 *
 * Why this exists (hosted#56): the routes used to fire the PostHog capture as
 * `void capture(...)` and return the Response right away. On Workers, I/O that is
 * still pending when the response is sent is cancelled unless it is registered with
 * `waitUntil`, so `founding_checkout_created` and `founding_payment_confirmed` never
 * reached PostHog. Any skip or upstream rejection was also silent.
 *
 * Server-only: imports `cloudflare:workers`. Browser code keeps using ./posthog.mjs.
 * Best-effort by contract: never throws and never delays the money path.
 */
import { waitUntil as workersWaitUntil } from "cloudflare:workers";
import { FOUNDING_EVENTS, captureSitePostHogEvent, foundingEventProperties } from "./posthog.mjs";

/** One warning per isolate per event + reason, so a broken setup is visible without log spam. */
const warned = new Set();

/**
 * @param {string} event
 * @param {{ ok: boolean, skipped?: boolean, status?: number }} result
 * @param {(message: string) => void} log
 * @param {boolean} receiptError
 */
function warnOnce(event, result, log, receiptError) {
  const reason = receiptError ? "receipt_error"
    : result.skipped ? "missing_project_api_key" : result.status ? "http_status" : "network_error";
  const key = `${event}:${reason}:${result.status ?? ""}`;
  if (warned.has(key)) return;
  warned.add(key);
  // Never include the key, the purchase id or any buyer data.
  log(JSON.stringify({
    message: "posthog_server_capture_failed",
    event,
    reason,
    ...(result.status ? { status: result.status } : {}),
  }));
}

/**
 * The webhook receipt gates Support, not analytics. Only acknowledge delivery
 * after capture succeeds. Concurrent attempts (or a lost acknowledgement)
 * share PostHog's event UUID and UTC date even across Worker isolates.
 * @param {D1Database} db
 * @param {string} hash
 */
async function paymentReceipt(db, hash) {
  // Custom UUIDv8 from the existing SHA-256 purchase hash, never the raw id.
  const uuid = [hash.slice(0, 8), hash.slice(8, 12), "8" + hash.slice(13, 16),
    "a" + hash.slice(17, 20), hash.slice(20, 32)].join("-");
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS founding_confirmation_delivery (
      uuid TEXT PRIMARY KEY NOT NULL, first_attempt TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0
    )`),
    db.prepare("INSERT INTO founding_confirmation_delivery (uuid,first_attempt) VALUES (?,?) ON CONFLICT(uuid) DO NOTHING")
      .bind(uuid, new Date().toISOString()),
  ]);
  const row = await db.prepare("SELECT first_attempt, delivered FROM founding_confirmation_delivery WHERE uuid=?")
    .bind(uuid).first();
  if (!row) throw new Error("Missing analytics delivery receipt");
  return {
    delivered: row.delivered === 1,
    key: { uuid, timestamp: String(row.first_attempt) },
    acknowledge: () => db.prepare("UPDATE founding_confirmation_delivery SET delivered=1 WHERE uuid=?").bind(uuid).run(),
  };
}

/**
 * Hash the purchase id, capture one personless event, and report failures once.
 * @param {Parameters<typeof captureSitePostHogEvent>[0] & { DB?: D1Database }} env
 * @param {{ event: string, purchaseId: string, properties?: Record<string, unknown> }} input
 * @param {{ log?: (message: string) => void }} [options]
 * @returns {Promise<{ ok: boolean, skipped?: boolean, status?: number }>}
 */
export async function captureFoundingServerEvent(env, input, { log = console.warn } = {}) {
  let result;
  let accessingReceipt = false;
  try {
    const properties = await foundingEventProperties(input.purchaseId, input.properties ?? {});
    accessingReceipt = input.event === FOUNDING_EVENTS.PAYMENT_CONFIRMED && Boolean(env.DB && env.POSTHOG_PROJECT_API_KEY?.trim());
    const receipt = accessingReceipt && env.DB
      ? await paymentReceipt(env.DB, String(properties.purchaseIdHash))
      : null;
    accessingReceipt = false;
    if (receipt?.delivered) return { ok: true, skipped: true };
    const capture = () => captureSitePostHogEvent(env, {
      ...receipt?.key,
      event: input.event,
      distinctId: String(properties.purchaseIdHash),
      properties,
    });
    result = await capture();
    // One bounded retry on ambiguous delivery. Never gate webhook success on analytics.
    if (receipt && !result.ok && !result.skipped && (!result.status || result.status >= 500)) {
      result = await capture();
    }
    if (result.ok && receipt) {
      accessingReceipt = true;
      await receipt.acknowledge();
    }
  } catch {
    result = { ok: false, skipped: false };
  }
  if (!result.ok) {
    try { warnOnce(input.event, result, log, accessingReceipt); } catch { /* logging must not throw */ }
  }
  return result;
}

/**
 * Start the capture without awaiting it and keep the Worker alive until it settles.
 * Returns the pending promise (tests and callers that want to await it can).
 * @param {Parameters<typeof captureSitePostHogEvent>[0] & { DB?: D1Database }} env
 * @param {{ event: string, purchaseId: string, properties?: Record<string, unknown> }} input
 * @param {{ waitUntil?: (promise: Promise<unknown>) => void, log?: (message: string) => void }} [options]
 */
export function trackFoundingServerEvent(env, input, { waitUntil = workersWaitUntil, log } = {}) {
  const pending = captureFoundingServerEvent(env, input, { log });
  try {
    waitUntil(pending);
  } catch {
    // Outside workerd there is no request context; the promise still runs.
  }
  return pending;
}

/** Test hook: forget which warnings were already logged in this isolate. */
export function resetFoundingServerEventWarningsForTests() {
  warned.clear();
}
