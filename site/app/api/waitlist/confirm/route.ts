import { confirmWaitlist } from "../../../../lib/cloud-waitlist.mjs";
import { waitlistRuntime } from "../../../../lib/cloud-waitlist-runtime.mjs";
import { enforcePublicRateLimit } from "../../../../lib/rate-limit";

const noStore = { "cache-control": "no-store" };

async function tokenFrom(request: Request) {
  const type = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (!type.includes("form")) return "";
  const token = (await request.formData()).get("token");
  return typeof token === "string" ? token : "";
}

/** The emailed link opens a page with a button; only this POST confirms, so a mailbox prefetch cannot. */
export async function POST(request: Request) {
  const limited = await enforcePublicRateLimit(request, "cloud-waitlist-confirm", 30, 900);
  if (limited) return limited;
  const token = await tokenFrom(request);
  const runtime = waitlistRuntime();
  let confirmed = false;
  try {
    await runtime.ready;
    confirmed = (await confirmWaitlist(runtime.store, token, Date.now())).ok;
  } catch {
    confirmed = false;
  }
  return new Response(null, {
    status: 303,
    headers: { ...noStore, location: confirmed ? "/waitlist/confirmed" : "/waitlist/confirm?error=1" },
  });
}
