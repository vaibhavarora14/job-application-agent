import { leaveWaitlist } from "../../../../lib/cloud-waitlist.mjs";
import { waitlistRuntime } from "../../../../lib/cloud-waitlist-runtime.mjs";
import { enforcePublicRateLimit } from "../../../../lib/rate-limit";

const noStore = { "cache-control": "no-store" };

async function tokenFrom(request: Request) {
  const fromQuery = new URL(request.url).searchParams.get("token") ?? "";
  if (fromQuery) return fromQuery;
  const type = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (!type.includes("form")) return "";
  const token = (await request.formData()).get("token");
  return typeof token === "string" ? token : "";
}

/** RFC 8058 one-click and the visible form. GET does not unsubscribe. */
export async function POST(request: Request) {
  const limited = await enforcePublicRateLimit(request, "cloud-waitlist-unsubscribe", 30, 900);
  if (limited) return limited;
  const token = await tokenFrom(request);
  const runtime = waitlistRuntime();
  try {
    await runtime.ready;
    await leaveWaitlist(runtime.store, token);
  } catch {
    return Response.json({ error: "unavailable" }, { status: 503, headers: noStore });
  }
  const type = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (type.includes("form")) return new Response(null, { status: 303, headers: { ...noStore, location: "/waitlist/unsubscribed" } });
  return Response.json({ ok: true }, { headers: noStore });
}

export function GET() {
  return Response.json({ error: "method" }, { status: 405, headers: { ...noStore, allow: "POST" } });
}
