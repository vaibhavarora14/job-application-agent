import type { Metadata } from "next";
import Link from "../../components/SiteLink";
import { SiteFooter, SiteHeader } from "../../components/SiteChrome";

export const metadata: Metadata = {
  title: "You're on the waitlist",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default function WaitlistConfirmedPage() {
  return (
    <div className="site-shell">
      <SiteHeader foundingCta={false} />
      <main className="legal page-width">
        <h1>You&apos;re on the Cloud waitlist.</h1>
        <p>We will email you when Cloud launches. Until then, the open-source agent and the job board are free to use.</p>
        <p><Link href="/#agent">Run the agent free</Link> · <Link href="/jobs">Browse open roles</Link></p>
      </main>
      <SiteFooter />
    </div>
  );
}
