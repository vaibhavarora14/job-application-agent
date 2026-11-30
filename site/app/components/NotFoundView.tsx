"use client";

import Link from "./SiteLink";
import { SiteFooter, SiteHeader } from "./SiteChrome";

/**
 * 404 page body. A client component on purpose (#317): every page's RSC payload carries
 * the root not-found boundary's fallback, and a server component there is serialized in
 * full, so "We can’t find that page" was inlined into the HTML of every 200 page (twice
 * on /). A client component is serialized as a module reference, without its copy.
 */
export default function NotFoundView() {
  return <div className="site-shell">
    <SiteHeader />
    <main className="not-found-page">
      <section className="page-width not-found-panel" aria-labelledby="not-found-title">
        <h1 id="not-found-title">We can’t find that page</h1>
        <p>The link may be old or mistyped. Your agent and applications aren’t affected.</p>
        <div className="not-found-actions">
          <Link className="button" href="/">Go to JobAppAgent home</Link>
          <Link className="button button-secondary" href="/jobs">Browse open roles</Link>
        </div>
      </section>
    </main>
    <SiteFooter />
  </div>;
}
