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
import { captureSitePostHogEvent, foundingEventProperties } from "./posthog.mjs";

/** One warning per isolate per event + reason, so a broken setup is visible without log spam. */
const warned = new Set();

/**
 * @param {string} event
 * @param {{ ok: boolean, skipped?: boolean, status?: number }} result
 * @param {(message: string) => void} log
 */
function warnOnce(event, result, log) {
  const reason = result.skipped ? "missing_project_api_key" : result.status ? "http_status" : "network_error";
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
 * Hash the purchase id, capture one personless event, and report failures once.
 * @param {Parameters<typeof captureSitePostHogEvent>[0]} env
 * @param {{ event: string, purchaseId: string, properties?: Record<string, unknown> }} input
 * @param {{ log?: (message: string) => void }} [options]
 * @returns {Promise<{ ok: boolean, skipped?: boolean, status?: number }>}
 */
export async function captureFoundingServerEvent(env, input, { log = console.warn } = {}) {
  let result;
  try {
    const properties = await foundingEventProperties(input.purchaseId, input.properties ?? {});
    result = await captureSitePostHogEvent(env, {
      event: input.event,
      distinctId: String(properties.purchaseIdHash),
      properties,
    });
  } catch {
    result = { ok: false, skipped: false };
  }
  if (!result.ok) {
    try { warnOnce(input.event, result, log); } catch { /* logging must not throw */ }
  }
  return result;
}

/**
 * Start the capture without awaiting it and keep the Worker alive until it settles.
 * Returns the pending promise (tests and callers that want to await it can).
 * @param {Parameters<typeof captureSitePostHogEvent>[0]} env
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
