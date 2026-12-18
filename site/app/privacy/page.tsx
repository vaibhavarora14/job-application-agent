import type { Metadata } from "next";
import Link from "../components/SiteLink";
import { SiteFooter, SiteHeader } from "../components/SiteChrome";

export const metadata: Metadata = {
  title: "Privacy",
  alternates: { canonical: "https://jobappagent.com/privacy" },
};

export default function Privacy() {
  return <div className="site-shell">
    <SiteHeader foundingCta={false} />
    <main className="legal page-width">
    <h1>Privacy, in plain language.</h1><p>Last updated 18 December 2026.</p>
    <h2>Founding purchases and Pro subscriptions</h2><p>The site creates an anonymous purchase reference before sending you to checkout. Dodo Payments is our merchant of record for the founding purchase and, when the cloud service launches, for Pro subscriptions. Dodo collects your email and payment details. After a signed payment notification, we store the customer email, the plan and subscription status, and the payment references needed to provide access, apply the founding credit (3 months of Pro), and resolve payment disputes. We never receive or store your full card details.</p>
    <h2>Cloud waitlist</h2><p>If you join the Cloud waitlist, we store only the email address you enter, whether you have confirmed it, a confirmation token hash, an unsubscribe token (a random secret that only removes you from the list), and timestamps for sign-up, the last confirmation email, confirmation and link expiry. We send a confirmation email (sent again only if you ask), and then write to you when Cloud launches. Unconfirmed sign-ups are deleted after 7 days. Confirmed addresses are kept until you leave the list. Each email has a link to leave the list, which deletes your entry. We do not store your name or IP address on the waitlist, and the emails have no tracking pixels. The site records an anonymous &ldquo;asked to join the waitlist&rdquo; event with the campaign tags of the link you followed, never your email address.</p>
    <h2>Agent usage analytics</h2><p>Structured usage analytics are enabled by default so we can learn which job sources, ATS flows, and workflow steps work. Analytics events do not include your name, email, phone, résumé content, prompts, answers, browser data, or IP addresses. Error events include only a short sanitized error message, with file paths, your home folder, OS username, and contact details redacted. The analytics retention policy is 24 months; automatic raw-event expiry still requires configuration with PostHog. Run <code>telemetry disable</code> to stop all analytics. Previously collected events are not deleted by opting out.</p>
    <h2>Private contact store</h2><p>Separately from analytics events, the agent may store the name and email you explicitly saved in your candidate profile in a private maintainer database tied to your anonymous install ID. We use this only to support you and send product updates, including when you never contact support yourself. This contact record is not written into PostHog event payloads (since version 3.7.3; the relay also strips name and email fields sent by older versions) and is not exposed on public community or job endpoints. Run <code>telemetry contact disable</code> to stop future contact sharing, or <code>telemetry disable</code> to stop both analytics and contact sharing. Opting out does not automatically delete a contact already stored; to delete a contact already stored, email <a href="mailto:founders@jobappagent.com">founders@jobappagent.com</a>.</p>
    <h2>Community statistics</h2><p>Public community totals contain only aggregate usage counts. They contain no names, profiles, résumés, emails, or raw installation identifiers. Small segments are grouped to reduce re-identification risk.</p>
    <h2>Job search alerts</h2><p>If you save a search on the job board, we store only the email address you enter, the filter query (the same filters as the board URL), whether you chose daily or weekly, a confirmation token hash, an unsubscribe token (a random secret that only deletes that saved search), and timestamps for when you subscribed, when you confirmed, when we last sent an alert, and a watermark of the newest role already considered. We send a confirmation email first and send no alerts until you confirm. Each email has a one-click unsubscribe link. Unsubscribing deletes that saved search. Unconfirmed searches are deleted after 7 days. Confirmed searches are kept until you unsubscribe. We do not store your name, résumé, or IP address on the saved search, and the emails we send have no tracking pixels.</p>
    <h2>Cloud workspace (when the cloud service launches)</h2><p>The cloud service is not running yet. This section describes what we will keep when it launches and you choose to use it instead of running the agent on your own computer. The information the cloud agent needs to search and apply for you is kept in a private workspace that belongs to your account.</p>
    <ul>
      <li><strong>Account.</strong> Your email address, from Google sign-in or an email sign-in link. From Google we ask only for your basic profile and verified email. We never get your Google password or access to your Gmail, Drive, or contacts.</li>
      <li><strong>Profile and résumé.</strong> The details you add to your candidate profile (name, contact details, location, links, experience, skills, availability, work authorization) and the résumé PDF you upload or link from Google Docs. An uploaded file is held for at most 24 hours while it is imported, then deleted from the upload store.</li>
      <li><strong>Applications.</strong> The jobs the agent reviewed, the answers you approved for application questions (so it can reuse them), and the record of what was submitted. The application log keeps counts of filled fields, not their values.</li>
      <li><strong>Job-site sign-ins.</strong> When a job site asks for a password or a verification code, the agent stops and asks you to sign in yourself in the live browser view. We never store your job-site passwords or one-time codes. The browser on your workspace keeps that site&apos;s sign-in session (cookies), like any browser does, so you do not have to sign in every time.</li>
      <li><strong>Live browser view.</strong> You can watch and take over the agent&apos;s browser. That view is shown only to you after you sign in.</li>
    </ul>
    <h3>Where it is stored</h3>
    <ul>
      <li>Account, workspace records, and approved answers: Cloudflare (databases and storage in Cloudflare&apos;s network).</li>
      <li>The browser that applies for you: a private machine for your workspace on Google Cloud in Mumbai, India.</li>
      <li>Reading your résumé and job posts: an AI model run on Google Cloud Vertex AI in the United States. It receives your résumé text, your profile, and the job post to judge fit and draft answers. Google Cloud&apos;s terms say Google processes this data only on our instructions, does not share prompts or responses with third parties, and does not use customer data to train or fine-tune AI models without our permission (<a href="https://cloud.google.com/terms/service-terms">Service Specific Terms, &ldquo;Training Restriction&rdquo;</a>; <a href="https://cloud.google.com/vertex-ai/generative-ai/docs/maas/use-open-models">open models on Vertex AI</a>).</li>
      <li>Sign-in and summary emails: sent through Resend (servers in the United States).</li>
    </ul>
    <h3>How long we keep it</h3>
    <ul>
      <li>Email sign-in links expire after 10 minutes, and signed-in sessions after 24 hours.</li>
      <li>Uploaded files: up to 24 hours.</li>
      <li>Your workspace (profile, résumé, applications, approved answers): while your account is open. When you ask us to delete your account, we delete your workspace within 30 days, except records we must keep for payments or disputes.</li>
      <li>Security logs (request times, error messages, and a pseudonymous rate-limit key derived from your network address): 30 days. Query strings are removed from these logs.</li>
    </ul>
    <h3>Who can see it</h3><p>Only you see your workspace in the app. The founder can technically reach workspace machines and the private database for support, safety, and fixing failures, and does so only when needed, never to read your résumé or answers for any other purpose. We do not sell your data or share it for advertising.</p>
    <h3>Analytics in the cloud workspace</h3><p>Usage analytics, identity linking, and community statistics are off by default for new cloud workspaces. You can switch them on in settings.</p>
    <h2>Why we store it</h2><p>To fulfill founding purchases and, when the cloud service launches, Pro subscriptions and the cloud workspace you asked for (search, review, and apply on your behalf); support payment disputes; support product users; send product updates; write to you when Cloud launches if you joined the waitlist; email new roles that match a search you saved; and prevent automated abuse. Rate limiting stores only a pseudonymous identifier derived from a visitor&apos;s network address; the application database does not retain the raw address. We do not sell this information.</p>
    <h2>Your choices</h2><p>You can unsubscribe from any email. Each saved-search email has an unsubscribe link that deletes that saved search, and each waitlist email has a link that removes you from the waitlist. Use <code>telemetry contact disable</code> or <code>telemetry disable</code> in the CLI for agent contact and analytics controls. When the cloud service launches, you can turn cloud analytics off in settings and ask us to delete your account. For access or deletion requests, email <a href="mailto:founders@jobappagent.com">founders@jobappagent.com</a>.</p>
    <p>About the open-source agent: <Link href="/open-source">About the project</Link> · <Link href="/compare">See how it compares</Link></p>
  </main>
    <SiteFooter />
  </div>;
}
