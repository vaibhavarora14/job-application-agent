import { readJsonRequest } from "../../../lib/public-boundary.mjs";
import { joinWaitlist, withMinimumLatency } from "../../../lib/cloud-waitlist.mjs";
import { waitlistRuntime } from "../../../lib/cloud-waitlist-runtime.mjs";
import { enforcePublicRateLimit } from "../../../lib/rate-limit";

const noStore = { "cache-control": "no-store" };

const ERRORS = {
  invalid_email: { status: 400, error: "Enter a valid email address." },
  waitlist_disabled: { status: 503, error: "The waitlist is not open yet. Try again soon." },
  mail_failed: { status: 503, error: "Couldn't send the confirmation. Try again." },
} as const;

export async function POST(request: Request) {
  const limited = await enforcePublicRateLimit(request, "cloud-waitlist-join", 8, 900);
  if (limited) return limited;
  const body = await readJsonRequest(request, 2048);
  if (!body.ok) return Response.json({ error: body.error }, { status: body.status, headers: noStore });
  const runtime = waitlistRuntime();
  try {
    await runtime.ready;
    // Even out timing: an address that triggers an email must not answer slower than one that does not.
    const result = await withMinimumLatency(() => joinWaitlist(runtime.store, runtime.mailer, {
      email: body.data?.email,
      trap: body.data?.hp_extra,
      origin: runtime.origin,
      now: Date.now(),
    }));
    if (!result.ok) {
      const mapped = ERRORS[result.error] ?? ERRORS.mail_failed;
      return Response.json({ error: mapped.error }, { status: mapped.status, headers: noStore });
    }
    return Response.json({ ok: true, state: result.state }, { headers: noStore });
  } catch {
    return Response.json({ error: "Couldn't join the waitlist. Try again." }, { status: 503, headers: noStore });
  }
}
