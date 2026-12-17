/**
 * Worker bindings for the Cloud waitlist routes. Imported only by request handlers.
 */
import { env } from "cloudflare:workers";
import { createJobAlertMailer } from "./job-alerts-mail.mjs";
import { createSqlWaitlistStore, ensureWaitlistSchema } from "./cloud-waitlist.mjs";

let schemaReady;

export function waitlistRuntime() {
  const origin = String(env.PUBLIC_SITE_URL || "https://jobappagent.com").replace(/\/$/, "");
  schemaReady ??= ensureWaitlistSchema(env.DB).catch((error) => {
    schemaReady = undefined;
    throw error;
  });
  return {
    origin,
    ready: schemaReady,
    store: createSqlWaitlistStore(env.DB),
    mailer: createJobAlertMailer({
      apiKey: env.RESEND_API_KEY ?? "",
      from: env.JOB_ALERTS_FROM_EMAIL || env.RESEND_FROM_EMAIL || "",
    }),
  };
}
