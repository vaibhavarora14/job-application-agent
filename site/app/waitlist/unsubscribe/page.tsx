import type { Metadata } from "next";
import { SiteFooter, SiteHeader } from "../../components/SiteChrome";
import { isWaitlistToken } from "../../../lib/cloud-waitlist.mjs";

export const metadata: Metadata = {
  title: "Leave the waitlist",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

type Props = { searchParams?: Promise<Record<string, string | string[] | undefined>> };

/** GET only shows the button. A mailbox prefetch must not delete the row. */
export default async function LeaveWaitlistPage({ searchParams }: Props) {
  const params = searchParams ? await searchParams : {};
  const token = typeof params.token === "string" ? params.token : "";
  return (
    <div className="site-shell">
      <SiteHeader foundingCta={false} />
      <main className="legal page-width">
        {isWaitlistToken(token) ? (
          <>
            <h1>Leave the Cloud waitlist</h1>
            <form method="POST" action="/api/waitlist/unsubscribe">
              <input type="hidden" name="token" value={token} />
              <button className="button" type="submit">Remove my email</button>
            </form>
          </>
        ) : (
          <h1>This link is no longer valid.</h1>
        )}
      </main>
      <SiteFooter />
    </div>
  );
}
