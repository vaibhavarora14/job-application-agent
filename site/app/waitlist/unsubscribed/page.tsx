import type { Metadata } from "next";
import Link from "../../components/SiteLink";
import { SiteFooter, SiteHeader } from "../../components/SiteChrome";

export const metadata: Metadata = {
  title: "Removed from the waitlist",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default function WaitlistUnsubscribedPage() {
  return (
    <div className="site-shell">
      <SiteHeader foundingCta={false} />
      <main className="legal page-width">
        <h1>Your email is removed from the waitlist.</h1>
        <p><Link href="/">Back to JobAppAgent</Link></p>
      </main>
      <SiteFooter />
    </div>
  );
}
