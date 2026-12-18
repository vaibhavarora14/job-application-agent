import type { Metadata } from "next";
import Link from "./components/SiteLink";
import { CommunityProof } from "./components/CommunityProof";
import { CopyCode } from "./components/CopyCode";
import { FoundingCheckout } from "./components/FoundingCheckout";
import { WaitlistForm } from "./components/WaitlistForm";
import { SiteFooter, SiteHeader } from "./components/SiteChrome";

export const metadata: Metadata = {
  title: { absolute: "JobAppAgent: open-source AI job application agent" },
  description: "JobAppAgent is an open-source AI job application agent that discovers, qualifies, applies, pauses for judgment, and keeps a verified record while you are away.",
  alternates: { canonical: "https://jobappagent.com" },
};

const REPO = "https://github.com/vaibhavarora14/job-application-agent";
const INSTALL = "npx job-application-agent@latest install --source=site";

/* One free-first path: run the agent, browse /jobs, then join the free Cloud waitlist (#414). */
const path = [
  { id: "agent", step: "1", name: "Run the open-source agent", tag: "Free · MIT", body: "Install it into Cursor, Claude Code, Codex or another coding agent on your computer.", href: "/#agent", cta: "Install the agent" },
  { id: "jobs", step: "2", name: "Browse the job board", tag: "Free", body: "Reviewed open roles, checked daily. Copy a role’s prompt and your agent applies.", href: "/jobs", cta: "Browse open roles" },
  { id: "cloud", step: "3", name: "Join the Cloud waitlist", tag: "Free waitlist", body: "Smarter agent on cloud: it runs the search for you.", href: "/#waitlist", cta: "Join the free waitlist" },
] as const;

const steps = [
  ["01", "Set the boundaries", "Choose roles, locations, compensation, work mode, and the decisions that always come back to you."],
  ["02", "Let the agent run", "It discovers direct roles, removes weak fits, checks duplicates, and applies with verified facts only."],
  ["03", "Review the record", "Every decision, application, pause, and outcome stays visible so the search improves instead of becoming noise."],
] as const;

/* Dateless build checklist. Facts from the repo only (README, ATTENTION.md, /platforms); no dates. */
const progress = [
  ["done", "Open-source agent released on npm and GitHub"],
  ["done", "Job board live at /jobs"],
  ["done", "Free Cloud waitlist live; founding offer available"],
  ["done", "Optional private cloud state to keep one person’s application history together"],
  ["progress", "Hosted review flow: answer an employer’s question from a secure link"],
  ["next", "Scheduled job discovery"],
  ["next", "Persistent, resumable runs"],
  ["next", "Decision notifications"],
] as const;
const progressLabel = { done: "Done", progress: "In progress", next: "Next" } as const;

export default function Home() {
  return <>
    <SiteHeader />
    <main id="top">
      <header className="hero page-width">
        <div className="hero-copy">
          <h1>Find the role.<span>Let your agent apply.</span></h1>
          <p className="hero-summary">Start free: run the open-source agent and browse reviewed open roles. When you want it running for you, join the free Cloud waitlist.</p>
          <div className="hero-actions"><Link className="button" href="/#agent">Run the agent free</Link><Link className="button button-secondary" href="/jobs">Browse open roles</Link></div>
          <ul className="hero-proof"><li>Verified facts only</li><li>You set the boundaries</li><li>Every action recorded</li></ul>
        </div>
        <ol className="pillar-list" aria-label="Three steps">
          {path.map(item => <li key={item.id} className={`pillar pillar-${item.id}`}>
            <span className="pillar-step" aria-hidden="true">{item.step}</span>
            <div>
              <div className="pillar-head"><h2>{item.name}</h2><span className="pillar-tag">{item.tag}</span></div>
              <p>{item.body}</p>
              <Link className="text-link" href={item.href}>{item.cta} <span aria-hidden="true">→</span></Link>
            </div>
          </li>)}
        </ol>
      </header>

      <section className="section page-width" id="free" aria-labelledby="free-title">
        <div className="section-heading"><p className="eyebrow">Available now · free</p><h2 id="free-title">Start with the free tools.</h2></div>
        <div className="free-grid">
          <article className="free-card" id="agent" aria-labelledby="agent-title">
            <p className="eyebrow">Open-source agent · MIT</p>
            <h3 id="agent-title">Run the agent on your own computer.</h3>
            <p>It finds direct roles, filters weak fits, submits truthful applications, pauses for real decisions, and keeps learning from outcomes.</p>
            <CopyCode code={INSTALL} />
            <p className="free-note">Needs Node.js 20 or newer and a coding agent that can drive a browser: Cursor, Claude Code, Codex, Copilot or Gemini. Guides for Hermes, Grok Bot and OpenClaw too.</p>
            <p className="install-links"><a href={REPO}>View on GitHub</a><Link href="/platforms">Setup guides</Link><Link href="/open-source">About the project</Link></p>
          </article>
          <article className="free-card" id="jobs" aria-labelledby="jobs-title">
            <p className="eyebrow">Job board</p>
            <h3 id="jobs-title">Open roles, reviewed and checked daily.</h3>
            <p>Maintainer-reviewed roles from the community registry. No account needed to browse.</p>
            <p>Filter roles, copy the ready-made prompt, and your agent applies.</p>
            <Link className="button" href="/jobs">Browse open roles</Link>
          </article>
        </div>
      </section>

      {/* Client-only lifetime counters, placed below "Available now" so a late insert never shifts the first screen. */}
      <CommunityProof className="community-section page-width" />

      <section className="section page-width" id="process" aria-labelledby="process-title">
        <div className="section-heading"><h2 id="process-title">How it works</h2></div>
        <ol className="process-grid">{steps.map(([number, title, body]) => <li key={number}><span>{number}</span><h3>{title}</h3><p>{body}</p></li>)}</ol>
        <div className="boundary-columns" id="boundaries">
          <article><span>AGENT HANDLES</span><h3>Repeatable work</h3><ul><li>Discover and verify openings</li><li>Score evidence-backed fit</li><li>Deduplicate applications</li><li>Fill known profile facts</li><li>Maintain the application ledger</li></ul></article>
          <article className="human-card"><span>YOU HANDLE</span><h3>Real decisions</h3><ul><li>Authentication and CAPTCHA</li><li>Sponsorship ambiguity</li><li>Legal or demographic answers</li><li>Sensitive personal information</li><li>Anything outside your rules</li></ul></article>
        </div>
      </section>

      <section className="section page-width cloud-section" id="cloud" aria-label="Cloud waitlist and pricing">
        <div className="founding-card" id="waitlist">
          <div>
            <p className="eyebrow">Cloud · Coming soon</p>
            <h2>Join the free Cloud waitlist</h2>
            <p>Cloud runs the search for you. Leave your email, confirm it, and we write when Cloud launches. Nothing to pay, and no launch date is set yet.</p>
            <p className="founding-limits">You stay in the loop. Some applications pause for a CAPTCHA or an employer question, and the agent waits for a quick step from you before it carries on.</p>
            <WaitlistForm />
            <p className="waitlist-note">We keep only your email address and what we need to confirm it. A confirmation email (sent again only if you ask), then one when Cloud launches. Leave any time. Not ready for Cloud? <Link href="/#agent">Try the free agent first</Link>.</p>
          </div>
          <div className="offer-panel" role="group" aria-label="Planned Cloud pricing">
            <div><span>CLOUD PRO · PLANNED PRICE</span><strong>$29</strong><small>a month, or $69 a quarter · ₹999 a month in India</small></div>
            <ul><li>Up to 300 reviewed applications a month</li><li>Your first 10 cloud applications are free</li><li>Scheduled job discovery</li><li>The agent on your own computer stays free</li></ul>
            <p className="offer-terms">Nothing to pay now. Pro billing starts only after Cloud launches and you choose a plan.</p>
          </div>
        </div>
        <div className="cloud-grid">
          <div className="cloud-card founding-offer" id="founding">
            <div className="cloud-card-head"><h3>Founding offer</h3><span className="founding-credit">$49 = 3 months of Pro</span></div>
            <p>Pay $49 once now and get 3 months of Cloud Pro when it launches. We email a confirmation after payment. Secure checkout by Dodo Payments.</p>
            <FoundingCheckout secondary />
            <p className="offer-terms">A one-time payment, credited as 3 months of Pro when Cloud launches. Not instant access. Not sure yet? <Link href="/#waitlist">Join the free waitlist</Link>.</p>
          </div>
          <div className="cloud-card">
            <div className="cloud-card-head"><h3>Cloud progress</h3><span className="launch-state"><i aria-hidden="true" />COMING SOON</span></div>
            <ul className="progress-list">{progress.map(([state, label]) => <li key={label} className={`progress-${state}`}><span className="progress-state">{progressLabel[state]}</span><span>{label}</span></li>)}</ul>
          </div>
        </div>
      </section>

      <section className="section faq page-width">
        <div className="section-heading"><p className="eyebrow">Straight answers</p><h2>Before you start.</h2></div>
        <details><summary>Is the job board free?</summary><p>Yes. Browsing roles and copying a role’s prompt costs nothing and needs no account.</p></details>
        <details><summary>Do I need Cloud to use the agent?</summary><p>No. The open-source agent runs on your computer today under the MIT licence. Your coding agent’s subscription or model usage may cost extra.</p></details>
        <details><summary>When does Cloud launch?</summary><p>Cloud access is coming soon. Join the free waitlist and we email you when it launches. No launch date is set yet.</p></details>
        <details><summary>How much will Cloud cost?</summary><p>Cloud Pro is planned at $29 a month or $69 a quarter (₹999 a month in India) for up to 300 reviewed applications a month, and your first 10 cloud applications are free. The open-source agent on your own computer stays free.</p></details>
        <details><summary>Is it fully hands-off?</summary><p>Not completely. Some applications stop at a CAPTCHA or a question only you can answer. The agent pauses there until you take a quick step, then keeps going.</p></details>
        <details><summary>Is this a mass-application bot?</summary><p>No. It filters aggressively and applies only inside rules you set. Unclear or sensitive decisions pause for you.</p></details>
        <details><summary>Do I have to pay to join?</summary><p>No. The waitlist is free. The founding offer is optional: $49 now is credited as 3 months of Cloud Pro when it launches. It is not instant access.</p></details>
        <details><summary>How do I get access after paying?</summary><p>After payment we email you a confirmation, and your 3 months of Pro are credited when Cloud launches. There is no instant self-serve dashboard yet.</p></details>
        <details><summary>Does it guarantee a job?</summary><p>No. It reduces repetitive search and application work. Employers make every hiring decision.</p></details>
      </section>
    </main>
    <SiteFooter />
  </>;
}
