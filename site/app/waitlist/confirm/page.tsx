import type { Metadata } from "next";
import Link from "../../components/SiteLink";
import { SiteFooter, SiteHeader } from "../../components/SiteChrome";
import { waitlistConfirmState } from "../../../lib/cloud-waitlist.mjs";
import { waitlistRuntime } from "../../../lib/cloud-waitlist-runtime.mjs";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Confirm waitlist",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

type Props = { searchParams?: Promise<Record<string, string | string[] | undefined>> };

/** Read-only check (expired rows are removed); the confirm itself is a POST so mail scanners cannot confirm. */
async function tokenIsReady(token: string): Promise<boolean> {
  try {
    const runtime = waitlistRuntime();
    await runtime.ready;
    return (await waitlistConfirmState(runtime.store, token, Date.now())) === "ready";
  } catch {
    return false;
  }
}

export default async function ConfirmWaitlistPage({ searchParams }: Props) {
  const params = searchParams ? await searchParams : {};
  const token = typeof params.token === "string" ? params.token : "";
  const ready = params.error !== "1" && token ? await tokenIsReady(token) : false;
  return (
    <div className="site-shell">
      <SiteHeader foundingCta={false} />
      <main className="legal page-width">
        {ready ? (
          <>
            <h1>Confirm your place on the Cloud waitlist</h1>
            <form method="POST" action="/api/waitlist/confirm">
              <input type="hidden" name="token" value={token} />
              <button className="button" type="submit">Confirm my place</button>
            </form>
          </>
        ) : (
          <>
            <h1>This link is no longer valid.</h1>
            <p>Confirmation links expire after 2 days or once used. <Link href="/#waitlist">Join the waitlist again</Link> to get a new one.</p>
          </>
        )}
      </main>
      <SiteFooter />
    </div>
  );
}
