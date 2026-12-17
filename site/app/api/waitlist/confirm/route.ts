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
const redirect = (location: string) => new Response(null, { status: 303, headers: { ...noStore, location } });

export async function POST(request: Request) {
  // A busy or failing server is not a dead link: send people to a retry message instead of raw JSON.
  if (await enforcePublicRateLimit(request, "cloud-waitlist-confirm", 30, 900)) return redirect("/waitlist/confirm?error=retry");
  const token = await tokenFrom(request);
  const runtime = waitlistRuntime();
  try {
    await runtime.ready;
    const confirmed = (await confirmWaitlist(runtime.store, token, Date.now())).ok;
    return redirect(confirmed ? "/waitlist/confirmed" : "/waitlist/confirm?error=1");
  } catch {
    return redirect("/waitlist/confirm?error=retry");
  }
}
