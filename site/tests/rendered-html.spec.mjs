import assert from "node:assert/strict";
import test from "node:test";
import { isStorageHealthy } from "../lib/health.mjs";

async function render(path = "/", bindings = {}) {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);
  return worker.fetch(new Request(`http://localhost${path}`, { headers: { accept: "text/html" } }), { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) }, ...bindings }, { waitUntil() {}, passThroughOnException() {} });
}

/**
 * Drop references to rows of the embedded RSC payload ("$49", "$L49" = row 0x49): which row
 * gets which number depends on the page, and one of them can look like a price. Literal text
 * that starts with "$" is serialised as "$$…", so real pricing copy is still found.
 */
function withoutRscReferences(html) {
  return html.replace(/\\"\$[A-Z@]?[0-9a-f]+\\"/g, '\\"\\"');
}

/** Test-only: recover the text of a command <code> block (span + wbr wrappers). */
function commandMarkupText(html) {
  return html.replace(/<\/?span\b[^>]*>/g, "").replace(/<wbr\s*\/?>/g, "");
}

test("price checks ignore Flight row references but still see real prices", () => {
  const price = /\$49/;
  assert.doesNotMatch(withoutRscReferences(String.raw`I[\"b971\",[\"$49\",\"\",\"$4a\"]]`), price);
  assert.match(withoutRscReferences(String.raw`[\"$\",\"strong\",null,{\"children\":\"$$49\"}]`), price);
  assert.match(withoutRscReferences(String.raw`{\"children\":\"Reserve for $49\"}`), price);
  assert.match(withoutRscReferences("<strong>$49</strong>"), price);
  assert.match(withoutRscReferences('<a aria-label="$49">'), price);
});

test("server-renders the focused cloud offer and honest community proof", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  const html = await response.text();
  assert.match(html, /Find the role\./);
  // deploy-site.yml verify strings stay on the page after the design-review rework.
  assert.match(html, /Cloud · Coming soon/);
  assert.match(html, /Join the free Cloud waitlist/);
  assert.match(html, /Free Cloud waitlist live; founding offer available/);
  assert.match(html, /COMING SOON/);
  assert.match(html, /Smarter agent on cloud: it runs the search for you\./);
  assert.match(html, /Cloud access is coming soon\. Join the free waitlist/);
  // #414: planned Pro pricing is shown as planned, and the founding credit is explicit.
  assert.match(html, /CLOUD PRO · PLANNED PRICE/);
  assert.match(html, /\$69 a quarter · ₹999 a month in India/);
  assert.match(html, /300 reviewed applications a month/);
  assert.match(html, /first 10 cloud applications are free/);
  assert.match(html, /\$49 = 3 months of Pro/);
  assert.match(html, /credited as 3 months of Pro when Cloud launches\. Not instant access\./);
  assert.match(html, /Nothing to pay now\./);
  // Design review: no status card, no duplicate price line, no unapproved founder note.
  assert.doesNotMatch(html, /launch-countdown-title|<small>Founding reservation · \$49<\/small>/);
  assert.doesNotMatch(html, /Why I’m taking money before Cloud exists|maker of JobAppAgent/);
  assert.doesNotMatch(html, /October\s*1(?:5)?,?\s*2026|2026-10-(?:01|15)|datetime="2026-10/i);
  assert.doesNotMatch(html, /Time remaining until cloud launch|Scheduled start|T− ACTIVE|DATE REACHED/i);
  // Lifetime counters render client-side only once real (no placeholder SSR).
  assert.doesNotMatch(html, /Active installations · last 30 days|last 30 days/i);
  assert.doesNotMatch(html, /resting|metric-empty/i);
  assert.match(html, /Reserve for \$49/);
  assert.match(html, /India\/regional founding price \+ GST may appear at checkout/);
  assert.match(html, /Verified facts only/);
  assert.match(html, /Secure checkout by Dodo Payments/);
  assert.match(html, /Do I have to pay to join\?/);
  assert.match(html, /No\. The waitlist is free\./);
  // Pre-purchase limits: buyers see the CAPTCHA/question pauses before paying.
  assert.match(html, /You stay in the loop\. Some applications pause for a CAPTCHA or an employer question, and the agent waits for a quick step from you before it carries on\./);
  assert.match(html, /We email a confirmation after payment\./);
  assert.match(html, /There is no instant self-serve dashboard yet\./);
  assert.match(html, /<summary>Is it fully hands-off\?<\/summary>/);
  assert.match(html, /Not completely\. Some applications stop at a CAPTCHA or a question only you can answer\. The agent pauses there until you take a quick step, then keeps going\./);
  assert.doesNotMatch(html, /asks you to take a quick step/);
  assert.doesNotMatch(html, /41\.73/);
  assert.doesNotMatch(html, /60 days|automatically refund|money-back|money back/i);
  assert.doesNotMatch(html, /HOSTED OPEN|Founding hosted open|unlock activatable|When do my 90 days|starts when we activate|still verifying|when cloud opens|when cloud access is ready|hold the founding price/i);
  assert.doesNotMatch(html, /Hosted \+ cloud sequence|Hosted continuity|Hosted and Cloud are both|Hosted access remains coming soon|founding-price reservation for hosted/i);
  // Status card removed (design review); the progress checklist carries released vs coming soon.
  assert.match(html, /Open-source agent released on npm and GitHub/);
  assert.match(html, /class="launch-state"><i aria-hidden="true"><\/i>COMING SOON</);
  assert.doesNotMatch(html, /WINDOW OPEN|cloud launch window is now open/i);
  assert.doesNotMatch(html, /Cloud access<\/span><strong>OPEN<\/strong>/);
  assert.doesNotMatch(html, /filled\s*[≠!=]+\s*applied/i);
  assert.doesNotMatch(html, /no fixed public launch date|no hard (?:launch )?date|there is no fixed/i);
  assert.doesNotMatch(html, /class="topbar"/);
  assert.doesNotMatch(html, /Run it locally|Install from GitHub|Join early access|first 50/i);
  assert.doesNotMatch(html, /codex-preview|react-loading-skeleton|Your site is taking shape/i);
});

test("server-renders human-readable privacy and terms pages", async () => {
  const [privacy, terms] = await Promise.all([render("/privacy"), render("/terms")]);
  assert.equal(privacy.status, 200); assert.equal(terms.status, 200);
  const privacyHtml = await privacy.text();
  const termsHtml = await terms.text();
  assert.match(privacyHtml, /Privacy, in plain language/);
  // #50 (approved 18 Dec 2026): cloud sections apply only when the cloud service launches; waitlist and support address are live.
  assert.match(privacyHtml, /Cloud workspace \(when the cloud service launches\)/);
  assert.match(privacyHtml, /The cloud service is not running yet\./);
  assert.match(privacyHtml, /Google Cloud in Mumbai, India/);
  assert.match(privacyHtml, /we delete your workspace within 30 days/);
  assert.match(privacyHtml, /Cloud waitlist/);
  assert.match(privacyHtml, /Unconfirmed sign-ups are deleted after 7 days\./);
  // #421: the waitlist keeps link-expiry timestamps and resends only on request.
  assert.match(privacyHtml, /timestamps for sign-up, the last confirmation email, confirmation and link expiry/);
  assert.match(privacyHtml, /a confirmation email \(sent again only if you ask\)/);
  assert.match(privacyHtml, /mailto:founders@jobappagent\.com/);
  assert.match(privacyHtml, /cloud\.google\.com\/terms\/service-terms/);
  assert.doesNotMatch(privacyHtml, /\[DECISION|download your data|GitHub profile|fulfill founding hosted access/i);
  assert.match(termsHtml, /one-time \$49 payment for founding cloud access/);
  assert.match(termsHtml, /credited as 3 months of Pro when cloud access launches/);
  assert.doesNotMatch(termsHtml, /90-day access period|Hosted continuity is open|separate product surfaces|60 days|automatically request a full refund|Activation and refund promise|pre-launch reservation|money-back|money back/i);
  assert.doesNotMatch(privacyHtml, /60-day activation promise|support refunds/i);
});

test("homepage waitlist note and labelled pricing group (#421)", async () => {
  const html = await (await render("/")).text();
  assert.match(html, /<div class="offer-panel" role="group" aria-label="Planned Cloud pricing">/);
  assert.match(html, /We keep only your email address and what we need to confirm it\. A confirmation email \(sent again only if you ask\), then one when Cloud launches\./);
  // The waitlist error is read through the field's aria-describedby, not also as an alert.
  const form = await (await import("node:fs/promises")).readFile(new URL("../app/components/WaitlistForm.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(form, /waitlist-error" role="alert"/);
  // Enter in the field keeps focus there, so a live region speaks the error instead.
  assert.match(form, /<p className="visually-hidden" role="alert">\{announcement\}<\/p>/);
  // Error state is on the page before focus moves or the live region is filled.
  assert.match(form, /flushSync\(\(\) => \{\s*setError\(message\);\s*setAnnouncement\(""\);\s*\}\);/);
  assert.match(form, /aria-describedby=\{error \? errorId : undefined\}/);
});

test("waitlist unsubscribe retry state links back home (#421)", async () => {
  const response = await render("/waitlist/unsubscribe?error=retry");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Your email is still on the list\./);
  assert.match(html, /<a[^>]*href="\/"[^>]*>Back to JobAppAgent<\/a>/);
});

test("waitlist confirmed page says Cloud launches, never opens", async () => {
  const response = await render("/waitlist/confirmed");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /We will email you when Cloud launches\./);
  assert.doesNotMatch(html, /Cloud opens|\bOPEN\b|\bREADY\b/);
});

test("platform guides render usable prompts and publish only known platform routes", async () => {
  const catalog = await (await render("/platforms")).text();
  const sitemap = await (await render("/sitemap.xml")).text();
  for (const platform of ["hermes", "grok", "openclaw"]) {
    assert.match(catalog, new RegExp(`href="/platforms/${platform}"`));
    assert.match(sitemap, new RegExp(`https://jobappagent.com/platforms/${platform}`));
    const response = await render(`/platforms/${platform}`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /id="setup-prompt"/);
    assert.match(html, /review-each/);
    assert.match(html, /npx job-application-agent@latest install --source=platforms/);
    assert.match(html, /visible ATS success/);
    if (platform === "grok") {
      assert.match(html, /class="eyebrow"[^>]*>Grok Bot[\s\S]*?Bot template · review mode[\s\S]*?<h1/i);
      assert.match(html, /class="button"[^>]*href="https:\/\/x\.ai\/bot\/0PNQABev0aiAUlhWI83XH"/);
      assert.match(html, /Open the (?:<!-- -->)?Grok Bot(?:<!-- -->)? template/);
      assert.match(html, /Starts in review mode \(confirm each submit\)\. Auto-apply when you ask\./);
      assert.doesNotMatch(html, /template<\/a>\s*[—-]\s*[Ss]tarts in review mode/);
      assert.doesNotMatch(html, /native share link pending/i);
    }
  }
  const unknown = await render("/platforms/unknown-agent");
  assert.equal(unknown.status, 404);
});

test("server-renders a payment return page that waits for verified status", async () => {
  const response = await render("/checkout/return?purchase_id=11111111-1111-4111-8111-111111111111");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Checking your payment/);
  assert.match(html, /verified webhook/);
});

test("server-renders a design-only checkout success fixture without claiming paid status", async () => {
  const response = await render("/checkout/return?design=success");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Success preview|founding reservation is confirmed/i);
  assert.match(html, /email a reservation confirmation/i);
  // #421: same promise as the homepage and terms.
  assert.match(html, /credited as 3 months of Pro when Cloud launches/i);
  assert.match(html, /The 3 months do not start at payment/i);
  assert.match(html, /no instant self-serve dashboard/i);
  assert.match(html, /Design fixture only/i);
  assert.match(html, /Back home/);
  assert.doesNotMatch(html, /Payment verified/);
  assert.doesNotMatch(html, /Not confirmed|could not verify this payment/i);
});

test("attention missing-token UI includes a Back home recovery CTA", async () => {
  const source = await import("node:fs/promises").then((fs) =>
    fs.readFile(new URL("../app/attention/[id]/page.tsx", import.meta.url), "utf8"),
  );
  assert.match(source, /Back home/);
  assert.match(source, /attention-error-actions/);
  assert.match(source, /needs a secure token/i);
});

test("attention invalid/expired copy avoids jargon and points to the latest email", async () => {
  const source = await import("node:fs/promises").then((fs) =>
    fs.readFile(new URL("../app/attention/[id]/page.tsx", import.meta.url), "utf8"),
  );
  assert.match(source, /This link has expired/);
  assert.match(source, /still paused and waiting for your answer/);
  assert.match(source, /Nothing was submitted from this link/);
  assert.match(source, /Find the newest JobAppAgent email/);
  assert.match(source, /This page cannot open your inbox/);
  assert.match(source, /Open the inbox where you receive JobAppAgent mail/);
  assert.match(source, /button button-secondary[^>]*>Go to JobAppAgent home/);
  assert.match(source, /site-shell/);
  assert.match(source, /SiteHeader/);
  assert.match(source, /SiteFooter/);
  assert.doesNotMatch(source, /Open the latest email from JobAppAgent/);
  assert.doesNotMatch(source, /This attention link is not valid/);
});

test("branded 404 page uses plain recovery copy and site CTAs", async () => {
  const fs = await import("node:fs/promises");
  const entry = await fs.readFile(new URL("../app/not-found.tsx", import.meta.url), "utf8");
  assert.match(entry, /title: "Page not found"/);
  assert.match(entry, /robots: \{ index: false, follow: false \}/);
  assert.match(entry, /<NotFoundView \/>/);
  const source = await fs.readFile(new URL("../app/components/NotFoundView.tsx", import.meta.url), "utf8");
  assert.match(source, /^"use client";/);
  assert.match(source, /We can’t find that page/);
  assert.match(source, /Your agent and applications aren’t affected/);
  assert.match(source, /Go to JobAppAgent home/);
  assert.match(source, /Browse open roles/);
  assert.match(source, /href="\/jobs"/);
  assert.match(source, /SiteHeader/);
  assert.match(source, /SiteFooter/);
  assert.match(source, /site-shell/);
});

// #317: Search Console reported / as a soft 404. vinext serializes the not-found, 403 and
// 401 boundary fallbacks into every page's RSC payload (not-found twice on /), so a 200 page
// must not carry their copy, in the HTML or in the Flight response.
const ERROR_FALLBACK_MARKERS =
  /not-found-(?:page|panel|title|actions)|We can(?:’|'|&#x27;|\\u2019)t find that page|next-error-h1|This page could not be (?:found|accessed)|not authorized to access this page|name=\\?"robots\\?" content=\\?"noindex/;

async function renderRsc(path) {
  const headers = { accept: "text/x-component", rsc: "1" };
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `rsc-${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);
  let url = new URL(path, "http://localhost");
  // vinext sends an RSC request without the canonical _rsc value to one that has it (307).
  for (let hop = 0; hop < 3; hop += 1) {
    const response = await worker.fetch(new Request(url, { headers }), { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } }, { waitUntil() {}, passThroughOnException() {} });
    const location = response.headers.get("location");
    if (!location) return response;
    assert.equal(response.status, 307, `${path}: unexpected redirect status`);
    const next = new URL(location, url);
    assert.equal(next.pathname, url.pathname, `${path}: RSC redirect must stay on the same path`);
    url = next;
  }
  throw new Error(`${path}: RSC request kept redirecting`);
}

test("indexable pages carry no not-found or error fallback in the HTML or RSC payload (#317)", async () => {
  for (const path of ["/", "/jobs", "/open-source", "/compare", "/platforms", "/privacy", "/terms"]) {
    const response = await render(path);
    assert.equal(response.status, 200, path);
    const html = await response.text();
    assert.doesNotMatch(html, ERROR_FALLBACK_MARKERS, `${path} HTML`);

    const rsc = await renderRsc(path);
    assert.equal(rsc.status, 200, `${path} RSC`);
    assert.match(rsc.headers.get("content-type") ?? "", /^text\/x-component/, `${path} RSC`);
    const flight = await rsc.text();
    assert.ok(flight.length > 0, `${path} RSC body`);
    assert.doesNotMatch(flight, ERROR_FALLBACK_MARKERS, `${path} RSC`);
  }
});

test("homepage head has no soft-404 signals (#317)", async () => {
  const html = await (await render("/")).text();
  const head = html.slice(0, html.indexOf("<body"));
  assert.match(head, /<title>JobAppAgent: open-source AI job application agent<\/title>/);
  assert.match(head, /<meta name="description" content="JobAppAgent is an open-source AI job application agent/);
  assert.equal((head.match(/rel="canonical"/g) ?? []).length, 1);
  assert.match(head, /rel="canonical" href="https:\/\/jobappagent\.com\/?"/);
  assert.doesNotMatch(html, /noindex/);
});

test("missing pages still answer 404 with the branded page in the server HTML", async () => {
  for (const path of ["/definitely-missing", "/platforms/unknown-agent"]) {
    const response = await render(path);
    assert.equal(response.status, 404, path);
    const html = await response.text();
    assert.match(html, /<main class="not-found-page">/, path);
    assert.match(html, /<h1 id="not-found-title">We can’t find that page<\/h1>/, path);
    assert.match(html, /href="\/jobs"[^>]*>Browse open roles</, path);
    assert.match(html, /name="robots" content="noindex/, path);
  }
});

test("product SiteHeader nav works from non-home pages", async () => {
  const source = await import("node:fs/promises").then((fs) =>
    fs.readFile(new URL("../app/components/SiteChrome.tsx", import.meta.url), "utf8"),
  );
  assert.match(source, /href=\{community \? "https:\/\/jobappagent\.com" : "\/#top"\}/);
  // Revamp (theme B): nav follows the three pillars; anchors resolve from any page.
  assert.match(source, /<Link href="\/jobs">Job board<\/Link>/);
  assert.match(source, /<Link href="\/open-source">Open source<\/Link>/);
  assert.match(source, /<Link href="\/#cloud">Cloud<\/Link>/);
  assert.match(source, /foundingCta = true/);
  // #414: the header CTA is the free waitlist, not a checkout.
  assert.match(source, /href=\{community \? "https:\/\/jobappagent\.com\/#waitlist" : "\/#waitlist"\}>Join waitlist<\/Link>/);
  assert.doesNotMatch(source, /FoundingCheckout/);
});

test("jobs empty state offers Install JobAppAgent when unfiltered", async () => {
  const source = await import("node:fs/promises").then((fs) =>
    fs.readFile(new URL("../app/jobs/JobsBoard.tsx", import.meta.url), "utf8"),
  );
  assert.match(source, /No open roles right now/);
  assert.match(source, /New listings appear here as maintainers review the community registry/);
  assert.match(source, /Install JobAppAgent/);
  assert.match(source, /jobappagent\.com\/platforms/);
  assert.match(source, /Clear filters/);
});

test("attention design harness and judgment have no operational preview actions", async () => {
  const fs = await import("node:fs/promises");
  const page = await fs.readFile(new URL("../app/attention/[id]/page.tsx", import.meta.url), "utf8");
  const actions = await fs.readFile(new URL("../app/attention/[id]/AttentionActions.tsx", import.meta.url), "utf8");
  const answers = await fs.readFile(new URL("../app/attention/[id]/AttentionAnswerFields.tsx", import.meta.url), "utf8");
  assert.match(page, /resolveAttentionDesignFixture\(query, attentionId\)/);
  assert.ok(page.indexOf("if (fixture)") < page.indexOf("if (!token)"));
  assert.match(actions, /if \(designFixture\) return true/);
  assert.match(actions, /canContinueApplying/);
  assert.doesNotMatch(actions, /\/wake|\/live-session|Open live|Try again|I’ve finished/);
  assert.match(answers, /if \(designFixture\) return;/);
  assert.match(answers, /designFixture \|\| aiAssistanceDiscouraged/);
});

test("homepage keeps the $49 offer and every header CTA is the free waitlist", async () => {
  const [home, community] = await Promise.all([render("/"), render("/community-view")]);
  assert.equal(home.status, 200);
  assert.equal(community.status, 200);
  const homeHtml = await home.text();
  // Design review: the regional note sits only under the offer-panel button, not the header CTA.
  assert.match(homeHtml, /India\/regional founding price \+ GST may appear at checkout/);
  assert.match(homeHtml, /Reserve for \$49/);
  for (const html of [homeHtml, await community.text()]) {
    assert.match(html, />Join waitlist</);
    assert.doesNotMatch(html, /Activate founding access|Unlock activatable|Reserve 90-day access/i);
    assert.doesNotMatch(html, /41\.73/);
  }
});

test("server-renders the branded community dashboard", async () => {
  const response = await render("/community-view");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Aggregate product evidence/);
  assert.match(html, /See the work the agent is doing/);
  // Need-only (design review v2): with no stats in SSR, data sections and cards are absent.
  assert.doesNotMatch(html, /Evidence at a glance|Current adoption and verified execution|lifetime cumulative totals/i);
  assert.doesNotMatch(html, /Live feed resting|is resting|of — verified/);
  assert.doesNotMatch(html, /Active installations · last 30 days|Active installation.*last 30 days/i);
  assert.doesNotMatch(html, /Verified activity over time|Verified submissions by day|Outcome coverage|reported outcome/i);
  assert.doesNotMatch(html, /Where the work is concentrated|Role levels discovered|Waiting for enough privacy-safe data/);
  assert.ok((html.match(/Waiting for verified activity\./g) ?? []).length <= 1);
  assert.match(html, /How the evidence is counted/);
  assert.doesNotMatch(html, /Community job leads|Open job|maintainer-reviewed/i);
  assert.match(html, /Anonymous aggregate telemetry/);
  assert.doesNotMatch(html, /Install agent|Open source on GitHub/i);
  // Decision 2026-10-21: the reported-interviews count is not shown publicly.
  assert.doesNotMatch(html, /interview/i);
});

test("homepage community proof does not show an interviews stat", async () => {
  const response = await render("/");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.doesNotMatch(html, /interview/i);
  const source = await import("node:fs/promises").then((fs) =>
    fs.readFile(new URL("../app/components/CommunityProof.tsx", import.meta.url), "utf8"),
  );
  assert.match(source, /Total installations/);
  assert.match(source, /Verified applications submitted/);
  assert.match(source, /Jobs assessed/);
  assert.match(source, /if \(!hasLifetimeCounters\(data\)\) return null;/);
});

test("publishes crawler guidance and a host-local apex sitemap", async () => {
  const [robots, sitemap, statsSitemap] = await Promise.all([
    render("/robots.txt"),
    render("/sitemap.xml"),
    render("/stats-sitemap.xml"),
  ]);
  assert.equal(robots.status, 200);
  assert.equal(sitemap.status, 200);
  assert.equal(statsSitemap.status, 200);
  const robotsTxt = await robots.text();
  assert.match(robotsTxt, /Disallow: \/api\//);
  assert.match(robotsTxt, /Crawl-delay: 10/);
  const sitemapXml = await sitemap.text();
  assert.match(sitemapXml, /https:\/\/jobappagent\.com\/privacy/);
  assert.match(sitemapXml, /https:\/\/jobappagent\.com\/jobs</);
  assert.match(sitemapXml, /https:\/\/jobappagent\.com\/open-source</);
  assert.match(sitemapXml, /https:\/\/jobappagent\.com\/compare</);
  assert.doesNotMatch(sitemapXml, /stats\.jobappagent\.com/);
  const statsXml = await statsSitemap.text();
  assert.match(statsXml, /https:\/\/stats\.jobappagent\.com\//);
  assert.doesNotMatch(statsXml, /jobappagent\.com\/platforms/);
});

test("open-source and compare pages pair JobAppAgent with open-source job application agent, without pricing", async () => {
  const [openSource, compare] = await Promise.all([render("/open-source"), render("/compare")]);
  assert.equal(openSource.status, 200);
  assert.equal(compare.status, 200);
  const openHtml = await openSource.text();
  const compareHtml = await compare.text();
  assert.match(openHtml, /<title>JobAppAgent: the open-source job application agent<\/title>/);
  assert.match(openHtml, /<h1>JobAppAgent, the <span class="[^"]+">open\u2011source<\/span> job application agent<\/h1>/);
  assert.match(openHtml, /the GitHub repo <code>vaibhavarora14\/job-application-agent<\/code> and the npm package <code>job-application-agent<\/code> are the same project/);
  assert.match(openHtml, /npx job-application-agent@latest install --source=opensource/);
  assert.match(openHtml, /npx job-application-agent@latest status --source=opensource/);
  assert.match(openHtml, /npx job-application-agent@latest updates enable --source=opensource/);
  assert.doesNotMatch(openHtml, /Applications submitted|metric-empty/);
  assert.match(openHtml, />Copy</);
  assert.match(openHtml, />View on GitHub</);
  assert.match(openHtml, /href="\/compare"[^>]*>See how it compares</);
  assert.match(openHtml, /rel="canonical" href="https:\/\/jobappagent\.com\/open-source"/);
  assert.match(openHtml, /"@type":"SoftwareApplication","name":"JobAppAgent","alternateName":"job-application-agent"/);
  assert.match(openHtml, /"codeRepository":"https:\/\/github\.com\/vaibhavarora14\/job-application-agent"/);
  assert.match(compareHtml, /<title>Open-source job application agents compared \| JobAppAgent<\/title>/);
  assert.match(compareHtml, /npx job-application-agent@latest install --source=compare/);
  assert.match(compareHtml, /<h1>How JobAppAgent compares to other <span class="[^"]+">open\u2011source<\/span> job agents<\/h1>/);
  assert.match(compareHtml, /href="\/open-source"[^>]*>About the project</);
  // Mobile cards: same eight projects as the table, with an approval tag each.
  assert.equal((compareHtml.match(/<span class="[^"]+">Approval before submit: /g) ?? []).length, 5);
  // Tools that never make the submit get a neutral "Never submits" tag, never the green yes.
  // Mobile tags and desktop approval cells agree for tools that never make the submit.
  assert.equal((compareHtml.match(/<span class="[^"]+">Never submits: you click Submit</g) ?? []).length, 2);
  assert.equal((compareHtml.match(/<span class="[^"]+">Never submits: you apply yourself</g) ?? []).length, 1);
  assert.equal((compareHtml.match(/<td>Never submits: you click Submit\. /g) ?? []).length, 2);
  assert.equal((compareHtml.match(/<td>Never submits: you apply yourself\. /g) ?? []).length, 1);
  assert.match(compareHtml, /Approval before submit: (?:<!-- -->)?yes</);
  assert.doesNotMatch(openHtml, /The code is on GitHub as/);
  assert.match(compareHtml, /Approval before submit: (?:<!-- -->)?no, by default/);
  assert.match(compareHtml, /Approval before submit: (?:<!-- -->)?not stated/);
  assert.match(compareHtml, /rel="canonical" href="https:\/\/jobappagent\.com\/compare"/);
  assert.match(compareHtml, /Workday is listed but not yet submitted to or tested/);
  // Hosted services section (#403): its own table and cards, a dated check, sources, neutral review tags only.
  assert.match(compareHtml, /<h2>Hosted auto-apply services<\/h2>/);
  assert.match(compareHtml, /aria-label="Comparison of hosted auto-apply services"/);
  // #412: before scripts run, each wide table region is one keyboard stop
  // described by its own visible scroll hint (unique ids, no live region).
  for (const [label, hintId] of [
    ["Comparison of open-source job application agents", "compare-open-source-scroll-hint"],
    ["Comparison of hosted auto-apply services", "compare-hosted-scroll-hint"],
  ]) {
    assert.match(compareHtml, new RegExp(`role="region" aria-label="${label}" aria-describedby="${hintId}" tabindex="0"`));
    assert.match(compareHtml, new RegExp(`<p id="${hintId}"[^>]*>If columns are hidden, scroll sideways or use the left and right arrow keys\\.</p>`));
  }
  assert.equal((compareHtml.match(/If columns are hidden, scroll sideways/g) ?? []).length, 2);
  assert.match(compareHtml, /Last checked 18 Dec 2026/);
  for (const service of ["Tsenta", "myjobb[.]ai"]) assert.match(compareHtml, new RegExp(`<h3>${service}</h3>`));
  assert.equal((compareHtml.match(/<span class="[^"]+">Review before submit: /g) ?? []).length, 2);
  assert.doesNotMatch(compareHtml, /Review before submit: (?:<!-- -->)?yes/);
  assert.equal((compareHtml.match(/<dt>Review<\/dt>/g) ?? []).length, 2, "hosted cards must keep the review detail on phones");
  for (const href of ["https://tsenta.com/pricing", "https://myjobb.ai/privacy"]) assert.match(compareHtml, new RegExp(`href="${href.replaceAll(".", "\\.")}"`));
  assert.doesNotMatch(withoutRscReferences(compareHtml), /[₹$]\s?\d/);
  for (const html of [openHtml, compareHtml]) {
    assert.doesNotMatch(withoutRscReferences(html), /\$49|Reserve for|Founding reservation|COMING SOON|\bbeta\b|"offers"|"price"/i);
    assert.doesNotMatch(html, /interview/i);
  }
});

test("product footer links the open-source and compare pages; platforms and privacy cross-link them", async () => {
  const [home, platforms, privacy] = await Promise.all([render("/"), render("/platforms"), render("/privacy")]);
  const homeHtml = await home.text();
  const footer = homeHtml.slice(homeHtml.lastIndexOf("<footer"));
  assert.match(footer, /href="\/open-source"[^>]*>Open source</);
  assert.match(footer, /href="\/compare"[^>]*>Compare</);
  const navHtml = homeHtml.slice(homeHtml.indexOf('aria-label="Primary navigation"'), homeHtml.indexOf("</nav>"));
  // Design review v2 (P2-F): nav "Open source" goes to /open-source; /compare stays footer-only.
  assert.match(navHtml, /href="\/open-source"[^>]*>Open source</);
  assert.doesNotMatch(navHtml, /\/compare/);
  for (const html of [await platforms.text(), await privacy.text()]) {
    assert.match(html, /href="\/open-source"[^>]*>About the project</);
    assert.match(html, /href="\/compare"[^>]*>See how it compares</);
  }
});

test("homepage head includes apex canonical and schema.org JSON-LD without offers", async () => {
  const response = await render("/");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /rel="canonical" href="https:\/\/jobappagent\.com\/?"/);
  assert.match(html, /type="application\/ld\+json"/);
  assert.match(html, /"@type":"Organization"/);
  assert.match(html, /"@type":"WebSite"/);
  assert.match(html, /"@type":"SoftwareApplication"/);
  assert.doesNotMatch(html, /"@type":"SoftwareApplication"[^<]*"offers"/);
  assert.doesNotMatch(html, /"@type":"Offer"/);

  const ldBlocks = [...html.matchAll(/type="application\/ld\+json"[^>]*>([^<]+)</g)].map((match) => match[1]);
  assert.ok(ldBlocks.length >= 1);
  for (const raw of ldBlocks) {
    const parsed = JSON.parse(raw.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
    const nodes = parsed["@graph"] ?? [parsed];
    for (const node of nodes) {
      assert.equal(typeof node["@type"], "string");
      assert.equal("offers" in node, false);
      assert.equal("price" in node, false);
    }
  }
});

test("platform pages publish BreadcrumbList JSON-LD and apex canonicals", async () => {
  for (const path of ["/platforms", "/platforms/grok"]) {
    const html = await (await render(path)).text();
    assert.match(html, new RegExp(`rel="canonical" href="https://jobappagent.com${path}"`));
    assert.match(html, /"@type":"BreadcrumbList"/);
    assert.match(html, /ListItem/);
  }
});

test("publishes an indexable jobs board with shared site chrome", async () => {
  const previous = process.env.USE_JOBS_BOARD_FIXTURES;
  process.env.USE_JOBS_BOARD_FIXTURES = "1";
  try {
    const response = await render("/jobs");
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /Open roles, reviewed/);
    assert.match(html, /canonical" href="https:\/\/jobappagent\.com\/jobs"/);
    assert.match(html, /og:title" content="Open roles/);
    assert.match(html, /og:url" content="https:\/\/jobappagent\.com\/jobs"/);
    assert.match(html, /twitter:title" content="Open roles/);
    assert.doesNotMatch(html, /name="robots" content="noindex/);
    // Landing client stays opted out on /jobs*; jobs capture is a separate client.
    assert.match(html, /__JAA_JOBS_NO_ANALYTICS__=1/);
    // Shared SiteHeader nav without founding CTA on /jobs* (+ phone Menu toggle).
    assert.match(html, /stats\.jobappagent\.com/);
    assert.match(html, />Job board</);
    assert.match(html, />Open source</);
    assert.match(html, />Cloud</);
    assert.match(html, /site-nav-jobs/);
    assert.match(html, /site-mobile-menu/);
    assert.match(html, /<summary>Menu<\/summary>/);
    // Whole page must stay free of founding pricing (header included).
    assert.doesNotMatch(withoutRscReferences(html), /\$49|Reserve for \$49|Reserve founding|Founding reservation|FOUNDING RESERVATION/i);
    assert.doesNotMatch(html, /contributor_hash|contributorHash/);
    assert.match(html, /Roles reviewed by maintainers/);
    assert.match(html, /Example Labs|Senior Backend Engineer/);
    // Redesign B: each role is one link; no per-row buttons; filters (sheet + sidebar) and count.
    assert.doesNotMatch(html, /Apply with your agent<\/a>/);
    assert.match(html, /<a[^>]+href="\/jobs\/example-labs-senior-backend-engineer-aaaaaaaaaaaaaaaa"/);
    assert.match(html, /5 open roles/);
    assert.match(html, /Newest posted first/);
    assert.match(html, /aria-haspopup="dialog"[^>]*>.*?Filters/);
    assert.match(html, /<legend>Workplace<\/legend>/);
    assert.match(html, /<legend>Minimum pay, per year<\/legend>/);
    assert.match(html, /Include roles without listed pay/);
    assert.match(html, /Compared in USD</);
    assert.doesNotMatch(html, /monthly exchange rates|Only roles where the employer states a level/);
    assert.match(html, /<legend>ATS<\/legend>/);
    assert.match(html, /<legend>ATS<\/legend>[\s\S]*?>Ashby</);
    assert.match(html, /<legend>ATS<\/legend>[\s\S]*?>Greenhouse</);
    assert.match(html, /<legend>ATS<\/legend>[\s\S]*?>Lever</);
    assert.match(html, /<legend>ATS<\/legend>[\s\S]*?>Workable</);
    assert.match(html, /<legend>ATS<\/legend>[\s\S]*?>Other</);
    // Honest pay: employer range with currency in the pay chip; nothing when pay is unknown.
    // The range sits in its own no-wrap span so it never splits; the suffix may wrap under it.
    assert.match(html, /class="_?chip[^"]*_?chipPay[^"]*"><span class="[^"]*payRange[^"]*">\$150K–\$235K<\/span> USD</);
    assert.doesNotMatch(html, /Pay not listed|Not listed/);
    // Workplace, pay, and Agent-ready (title slot + tag-row slot). A role with no pay still has no pay chip.
    const agentReadySlugs = new Set([
      "example-labs-senior-backend-engineer-aaaaaaaaaaaaaaaa",
      "example-pay-platform-engineer-payments-bbbbbbbbbbbbbbbb",
      "example-mark-frontend-engineer-react-cccccccccccccccc",
      "example-pay-design-engineer-ffffffffffffffff",
    ]);
    for (const row of html.match(/<a[^>]+href="\/jobs\/[^"]+"[^>]*>[\s\S]*?<\/a>/g) ?? []) {
      const slug = row.match(/href="\/jobs\/([^"]+)"/)?.[1] ?? "";
      const chips = row.match(/class="_?chip[\s_"]/g) ?? [];
      const ready = agentReadySlugs.has(slug);
      assert.ok(chips.length <= (ready ? 4 : 2), row);
      assert.equal(row.includes("Agent-ready"), ready, slug);
      if (ready) assert.equal((row.match(/Agent-ready/g) ?? []).length, 2, slug);
      if (slug.endsWith("aaaaaaaaaaaaaaaa")) assert.equal(row.includes("chipPay"), false, "no pay chip when pay is unknown");
    }
    assert.match(html, /Showing 5 of 5/);
    assert.doesNotMatch(html, /Show \d+ more/);

    const remote = await (await render("/jobs?workplace=remote")).text();
    assert.match(remote, /3 roles match/);
    assert.match(remote, /aria-label="Remove filter Remote"/);
    assert.doesNotMatch(remote, /Platform Engineer, Payments/);

    const payOnly = await (await render("/jobs?nopay=0")).text();
    assert.match(payOnly, /2 roles match/);
    assert.doesNotMatch(payOnly, /Senior Backend Engineer/);

    const workable = await (await render("/jobs?ats=workable")).text();
    assert.match(workable, /1 role match/);
    assert.match(workable, /Product Designer, Mobile/);
    assert.match(workable, /aria-label="Remove filter Workable"/);
    assert.doesNotMatch(workable, /Senior Backend Engineer|Platform Engineer, Payments/);

    const otherAts = await (await render("/jobs?ats=other")).text();
    assert.match(otherAts, /0 roles match/);
    assert.match(otherAts, /“Other” rules out every match/);

    const zero = await (await render("/jobs?workplace=onsite")).text();
    assert.match(zero, /0 roles match/);
    assert.match(zero, /No roles match these filters/);
    assert.match(zero, /“On-site” rules out every match\. Without it, 5 roles match\./);
    assert.match(zero, /Remove “On-site”/);

    const failed = await (await render("/jobs?design=error")).text();
    assert.match(failed, /We couldn(?:&#x27;|')t load the role list/);
    assert.match(failed, /Try again/);
    assert.match(failed, /Roles did not load/);

    const closed = await render("/jobs/example-mark-product-designer-eeeeeeeeeeeeeeee");
    assert.equal(closed.status, 200);
    const closedHtml = await closed.text();
    assert.match(closedHtml, /This role closed on/);
    assert.match(closedHtml, /Agent-ready/);
    assert.doesNotMatch(closedHtml, /you may need to finish on the employer site/);
    assert.match(closedHtml, /application\/ld\+json/);
    assert.doesNotMatch(closedHtml, /"@type":"JobPosting"|validThrough/);
    assert.doesNotMatch(closedHtml, /npx job-application-agent@latest install/);
    assert.doesNotMatch(withoutRscReferences(closedHtml), /\$49|Reserve for \$49|Founding reservation/i);

    const openNoCountry = await (await render("/jobs/example-mark-frontend-engineer-react-cccccccccccccccc")).text();
    assert.match(openNoCountry, /Frontend Engineer \(React\)/);
    assert.match(openNoCountry, /application\/ld\+json/);
    assert.doesNotMatch(openNoCountry, /"@type":"JobPosting"/);

    const open = await render("/jobs/example-labs-senior-backend-engineer-aaaaaaaaaaaaaaaa");
    assert.equal(open.status, 200);
    const openHtml = await open.text();
    // Apply bar: Copy prompt (primary) + Open posting on <ATS> (secondary), prompt preview, setup disclosure.
    assert.match(openHtml, /Copy prompt/);
    assert.match(openHtml, /Open posting on Greenhouse/);
    assert.match(openHtml, /Preview the prompt/);
    assert.match(openHtml, /Apply to this role with JobAppAgent in review mode/);
    assert.match(openHtml, /URL: https:\/\/boards\.greenhouse\.io\/exampleco\/jobs\/1001/);
    assert.match(openHtml, /npx job-application-agent@latest install --source=jobs/);
    assert.match(openHtml, /Use with your agent/);
    assert.match(openHtml, /aria-label="Use with your agent"/);
    const commandBlocks = [...openHtml.matchAll(/<code>([\s\S]*?)<\/code>/g)]
      .map((match) => match[1])
      .filter((markup) => /class="[^"]*tok/.test(markup))
      .map(commandMarkupText);
    const commandMarkup = [...openHtml.matchAll(/<code>([\s\S]*?)<\/code>/g)]
      .map((match) => match[1])
      .filter((markup) => /class="[^"]*tok/.test(markup));
    assert.ok(commandMarkup.every((markup) => markup.includes('<wbr')));
    assert.deepEqual(commandBlocks, [
      "npx job-application-agent@latest apply https://boards.greenhouse.io/exampleco/jobs/1001 --source=jobs",
      "claude mcp add job-application-agent -- npx -y job-application-agent@latest mcp",
    ]);
    assert.match(commandBlocks[0], /https:\/\/boards\.greenhouse\.io\/exampleco\/jobs\/1001/);
    assert.match(commandBlocks[0], /--source=jobs/);
    const setupDetails = openHtml.match(/<details[^>]*>[\s\S]*?<summary>Set up or use another way[\s\S]*?<\/details>/)?.[0] ?? '';
    assert.match(setupDetails, /href="\/platforms"[^>]*>No agent yet\? Pick one and follow its guide\.<\/a>[\s\S]*?<p class="[^"]*cmdLabel[^"]*">Terminal<\/p>/);
    // Design P1: no helper line in the bar; one-line card lead; CLI folded into a quiet disclosure.
    assert.doesNotMatch(openHtml, /For Cursor, Claude Code or Codex/);
    assert.match(openHtml, /Your agent fills the application and waits for your OK\./);
    assert.match(openHtml, />Agent-ready</);
    assert.doesNotMatch(openHtml, /You may need to finish on the employer site/);
    assert.match(openHtml, /<summary>Preview the prompt/);
    assert.match(openHtml, /<summary>Set up or use another way/);
    assert.match(setupDetails, /<p class="[^"]*cmdLabel[^"]*">Terminal<\/p>[\s\S]*?<p class="[^"]*cmdLabel[^"]*">MCP server \(Claude Code\)<\/p>/);
    assert.doesNotMatch(openHtml, /How applying works/);
    assert.doesNotMatch(openHtml, /Prefer the terminal/);
    assert.doesNotMatch(openHtml, /<details[^>]* open/);
    assert.match(openHtml, /Read the full posting on Greenhouse/);
    assert.doesNotMatch(openHtml, />Apply<\/(a|button)>/);
    assert.doesNotMatch(openHtml, /posting\. Checked /);
    assert.match(openHtml, /og:url" content="https:\/\/jobappagent\.com\/jobs\//);
    assert.match(openHtml, /application\/ld\+json/);
    assert.match(openHtml, /validThrough/);
    assert.match(openHtml, /TELECOMMUTE|applicantLocationRequirements/);
    const jobLdBlocks = [...openHtml.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
    assert.ok(jobLdBlocks.length >= 2);
    for (const raw of jobLdBlocks) {
      assert.equal(raw.includes("<"), false);
      assert.equal(raw.includes(">"), false);
      assert.equal(raw.includes("&"), false);
      JSON.parse(raw);
    }
    const jobPosting = jobLdBlocks.map((raw) => JSON.parse(raw)).find((node) => node["@type"] === "JobPosting");
    assert.equal(jobPosting?.jobLocationType, "TELECOMMUTE");
    assert.deepEqual(jobPosting?.applicantLocationRequirements, { "@type": "Country", name: "India" });
    // Unknown pay: no Pay row and no placeholder text; other unknown facts are omitted too.
    assert.doesNotMatch(openHtml, /<dt>Pay<\/dt>/);
    assert.doesNotMatch(openHtml, /Pay not listed|Not listed/);
    assert.match(openHtml, /<dt>Workplace<\/dt><dd>Remote<\/dd>/);
    assert.match(openHtml, /<dt>Type<\/dt><dd>Full-time<\/dd>/);

    // Design-approved pay bands: muted "Name:" then the bold range as its own unsplittable span.
    const threeBands = await (await render("/jobs/example-pay-platform-engineer-payments-bbbbbbbbbbbbbbbb")).text();
    const hybridLd = [...threeBands.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)]
      .map((match) => {
        assert.equal(match[1].includes("<"), false);
        return JSON.parse(match[1]);
      })
      .find((node) => node["@type"] === "JobPosting");
    assert.deepEqual(hybridLd?.jobLocation, {
      "@type": "Place",
      address: { "@type": "PostalAddress", addressCountry: "IN", addressLocality: "Bengaluru" },
    });
    assert.match(threeBands, /class="_?payBandName[^"]*">Engineer II:<\/span> <span class="_?payBandRange[^"]*">\$150K–\$180K USD<\/span>/);
    assert.match(threeBands, /class="_?payBandRange[^"]*">\$150K–\$250K USD OTE<\/span>/);
    assert.match(threeBands, /<dt>Pay<\/dt>/);
    assert.doesNotMatch(threeBands, /more bands?</);
    const sixBands = await (await render("/jobs/example-health-product-designer-mobile-dddddddddddddddd")).text();
    assert.equal((sixBands.match(/class="_?payBandRange/g) ?? []).length, 4);
    assert.match(sixBands, /<a class="_?payBandMore[^"]*" href="https:\/\/apply\.workable\.com\/examplehealth\/j\/ABCDEF1234"[^>]*>\+2 more bands<\/a>/);
    assert.doesNotMatch(sixBands, />Agent-ready</);
    assert.match(sixBands, /Your agent fills what it can and waits for your OK\. You may need to finish on the employer site\./);
    assert.doesNotMatch(sixBands, /Your agent fills the application and waits for your OK\./);
    assert.doesNotMatch(sixBands, /total comp|£85K/);
    assert.doesNotMatch(withoutRscReferences(openHtml), /\$49|Reserve for \$49|Reserve founding|Founding reservation|FOUNDING RESERVATION/i);
  } finally {
    if (previous === undefined) delete process.env.USE_JOBS_BOARD_FIXTURES;
    else process.env.USE_JOBS_BOARD_FIXTURES = previous;
  }
});

test("reports storage healthy only when the database probe responds", async () => {
  const healthyDb = { prepare: () => ({ first: async () => ({ ok: 1 }) }) };
  const unhealthyDb = { prepare: () => ({ first: async () => { throw new Error("unavailable"); } }) };
  assert.equal(await isStorageHealthy(healthyDb), true);
  assert.equal(await isStorageHealthy(unhealthyDb), false);
});

test("homepage: free path first, free Cloud waitlist next, no dates or scarcity", async () => {
  const response = await render("/");
  assert.equal(response.status, 200);
  const html = await response.text();
  for (const id of ["free", "agent", "jobs", "process", "boundaries", "cloud", "waitlist", "founding"]) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.ok(html.indexOf('id="agent"') < html.indexOf('id="cloud"'));
  assert.match(html, /href="\/jobs"/);
  assert.match(html, /npx job-application-agent@latest install --source=site/);
  assert.match(html, /Available now/);
  assert.doesNotMatch(html, /Coming with Cloud|Launch readiness|designed, not live|One clear loop/);
  assert.match(html, /Try the free agent first/);
  assert.match(html, /When does Cloud launch\?/);
  assert.match(html, /<summary>Menu<\/summary>/);
  assert.match(html, /Reserve for \$49/);
  assert.match(html, /COMING SOON/);
  assert.ok(html.indexOf('id="waitlist"') < html.indexOf('id="founding"'));
  assert.match(html, /type="email"/);
  assert.match(html, /We keep only your email address and what we need to confirm it\./);
  assert.doesNotMatch(html, /countdown timer|lifetime access|spots left/i);
  assert.doesNotMatch(html, /interview/i);
});
