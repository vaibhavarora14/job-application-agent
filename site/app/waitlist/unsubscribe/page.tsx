import type { Metadata } from "next";
import Link from "../../components/SiteLink";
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
        {params.error === "retry" ? (
          <>
            <h1>Something went wrong.</h1>
            <p>Your email is still on the list. Open the link in your email again to retry. <Link href="/">Back to JobAppAgent</Link></p>
          </>
        ) : isWaitlistToken(token) ? (
          <>
            <h1>Leave the Cloud waitlist</h1>
            <p>This removes your email from the list. You can join again any time.</p>
            <form method="POST" action="/api/waitlist/unsubscribe">
              <input type="hidden" name="token" value={token} />
              <button className="button" type="submit">Remove my email</button>
            </form>
          </>
        ) : (
          <>
            <h1>This link is no longer valid.</h1>
            <p>If you still get emails from us, use the link in the latest one. <Link href="/">Back to JobAppAgent</Link></p>
          </>
        )}
      </main>
      <SiteFooter />
    </div>
  );
}
