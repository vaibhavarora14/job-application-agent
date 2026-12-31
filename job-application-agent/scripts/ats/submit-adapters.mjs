/**
 * ATS-agnostic resume submit / confirmation helpers.
 *
 * Pure selector + classification data for the hosted resume→submit loop.
 * Browser automation (Playwright/CDP) stays outside this module — the runner
 * injects a page snapshot; these helpers decide the next action.
 *
 * Prefer submit after resume when the DOM is clear (golden-path submit bias).
 * filled ≠ applied until a visible confirmation surface is observed.
 *
 * Workday is review-each only (#195): Submit is clicked only after the
 * candidate's explicit "submit" for that Review page, and confirmation counts
 * only after that click. Greenhouse, Ashby, and Lever are unchanged.
 *
 * SmartRecruiters and Workable (#407) get their own adapters so the probe never
 * points at a bare `button[type="submit"]`: on both sites that also matches
 * page chrome (Workable's "Search for jobs" and "Cancel", SmartRecruiters'
 * phone country-code picker). Selectors come from public apply pages that were
 * looked at only (nothing filled or sent); confirmation wording is tested on
 * owned fixtures only.
 */

import { FIXTURE_HOSTS } from "./apply-url-gate.mjs";

/** Absolute blockers that must stay paused for a human. */
export const ABSOLUTE_BLOCKER_HINTS = Object.freeze([
  { id: "captcha", patterns: [/recaptcha/i, /hcaptcha/i, /captcha/i, /cf-turnstile/i] },
  { id: "authentication", patterns: [/sign in/i, /log in/i, /sso/i, /single sign-on/i, /verify your identity/i] },
  { id: "mfa", patterns: [/two-factor/i, /2fa/i, /authenticator/i, /enter (the )?code/i, /one-time password/i] },
  { id: "legal-attestation", patterns: [/i agree/i, /terms of use/i, /privacy policy/i, /ai policy/i, /acknowledge/i] },
  { id: "judgment", patterns: [/why (do )?you (want to )?work/i, /cover letter/i, /in your own words/i] },
  { id: "government-id", patterns: [/passport/i, /driver'?s license/i, /government (issued )?id/i] },
  { id: "demographic", patterns: [/gender identity/i, /race\/ethnicity/i, /veteran status/i, /disability status/i] },
]);

/**
 * @typedef {{
 *   id: string,
 *   matchHosts?: RegExp[],
 *   submitSelectors: string[],
 *   confirmationSelectors: string[],
 *   confirmationUrlPatterns: RegExp[],
 *   blockerSelectors?: string[],
 *   avoidSelectors?: string[],
 *   nextSelectors?: string[],
 *   chromeTextPatterns?: RegExp[],
 *   notes?: string[],
 * }} AtsSubmitAdapter
 */

/** @type {AtsSubmitAdapter} */
export const ASHBY_ADAPTER = Object.freeze({
  id: "ashby",
  matchHosts: [/ashbyhq\.com$/i, /jobs\.ashbyhq\.com$/i],
  submitSelectors: [
    'button[type="submit"]',
    'button:has-text("Submit")',
    'button:has-text("Submit application")',
    '[data-testid="submit-application"]',
    'input[type="submit"]',
  ],
  confirmationSelectors: [
    "text=/thank you for applying/i",
    "text=/application (has been )?submitted/i",
    "text=/we.?ve received your application/i",
    '[data-testid="application-submitted"]',
    ".application-submitted",
  ],
  confirmationUrlPatterns: [
    /\/application-submitted\b/i,
    /[?&]submitted=1\b/i,
    /\/confirmation\b/i,
  ],
  blockerSelectors: [
    "iframe[src*='recaptcha']",
    "iframe[src*='hcaptcha']",
    ".g-recaptcha",
    "[data-testid='captcha']",
  ],
});

/** @type {AtsSubmitAdapter} */
export const GENERIC_ADAPTER = Object.freeze({
  id: "generic",
  submitSelectors: [
    'button[type="submit"]',
    'button:has-text("Submit")',
    'button:has-text("Submit application")',
    'input[type="submit"][value*="Submit" i]',
  ],
  confirmationSelectors: [
    "text=/thank you for applying/i",
    "text=/application (has been )?submitted/i",
    "text=/we.?ve received your application/i",
    "text=/successfully submitted/i",
  ],
  confirmationUrlPatterns: [
    /\/thanks?\b/i,
    /\/confirmation\b/i,
    /\/application-submitted\b/i,
    /[?&]submitted=1\b/i,
  ],
  blockerSelectors: [
    "iframe[src*='recaptcha']",
    "iframe[src*='hcaptcha']",
    ".g-recaptcha",
  ],
});

/**
 * Visible Workday confirmation wording. Fixture-only: the live confirmation
 * page was not observed (no real application was sent).
 */
/** "You have already applied" is an old application, never proof of this submit. */
export const WORKDAY_ALREADY_APPLIED = /already applied|previously applied|already submitted an application/i;

export const WORKDAY_CONFIRMATION_TEXT = /application (?:was |has been )?submitted|thank you for applying|successfully submitted|we(?:'|’)?ve received your application|your application has been received/i;

/**
 * Workday phase 2 (#195). Fill and stop-before-Submit are planned by
 * scripts/ats/fill-adapters.mjs. Submit is review-each only: the agent clicks
 * Submit only after the candidate replies "submit" to the approval message for
 * that exact Review page, never under a standing or routine-auto
 * authorization. Tested on owned fixtures only. The public compare page stays
 * "listed but not yet submitted to or tested".
 * @type {AtsSubmitAdapter & { reviewEachOnly: true, matchPaths: RegExp[] }}
 */
export const WORKDAY_ADAPTER = Object.freeze({
  id: "workday",
  reviewEachOnly: true,
  matchHosts: [
    /(^|\.)myworkdayjobs\.com$/i,
    /(^|\.)myworkday\.com$/i,
    /(^|\.)myworkdaysite\.com$/i,
  ],
  matchPaths: [/^\/fixtures\/workday(?:\/|$)/i],
  submitSelectors: [
    'button[data-automation-id="pageFooterNextButton"]:has-text("Submit")',
    'button[data-action="submit"]',
  ],
  confirmationSelectors: [],
  confirmationUrlPatterns: [],
  blockerSelectors: [
    "iframe[src*='recaptcha']",
    "iframe[src*='hcaptcha']",
    ".g-recaptcha",
    "[data-testid='captcha']",
  ],
});

/**
 * SmartRecruiters one-click apply (jobs.smartrecruiters.com/oneclick-ui/...).
 * Multi-step: the footer button reads Next until the last step, which reads
 * Submit. Its form controls sit in custom elements (oc-button / spl-button),
 * and the phone country-code picker is a type="submit" button.
 * @type {AtsSubmitAdapter & { matchPaths: RegExp[] }}
 */
export const SMARTRECRUITERS_ADAPTER = Object.freeze({
  id: "smartrecruiters",
  matchHosts: [/(^|\.)smartrecruiters\.com$/i, /(^|\.)smartr\.me$/i],
  matchPaths: [/^\/fixtures\/smartrecruiters(?:\/|$)/i],
  submitSelectors: [
    'oc-button[data-test^="footer"]:has-text("Submit") button',
    'oc-button[data-test^="footer"]:has-text("Submit")',
    'spl-button:has-text("Submit")',
    'button:has-text("Submit application")',
  ],
  nextSelectors: [
    'oc-button[data-test="footer-next"] button',
    'oc-button[data-test="footer-next"]',
  ],
  avoidSelectors: [
    'button[aria-label="Country code"]',
    'button:has-text("Apply With Indeed")',
    'oc-apply-with-linked-in button',
    'oc-apply-with-indeed button',
  ],
  confirmationSelectors: [
    "text=/thank you for applying/i",
    "text=/application (has been )?submitted/i",
    "text=/we.?ve received your application/i",
  ],
  confirmationUrlPatterns: [/\/confirmation\b/i],
  blockerSelectors: [
    "iframe[src*='recaptcha']",
    "iframe[src*='hcaptcha']",
    "iframe[src*='challenges.cloudflare.com']",
    ".g-recaptcha",
    ".cf-turnstile",
  ],
  notes: [
    "SmartRecruiters apply is multi-step: while the footer button reads Next, click Next (nextSelectors) and re-probe; Submit is only on the last step.",
    "Never click Apply With Indeed or LinkedIn, or the phone country-code picker (avoidSelectors).",
  ],
});

/**
 * Workable apply (apply.workable.com/<company>/j/<id>/apply and the
 * jobs.workable.com job view). One page; the submit button has
 * data-ui="apply-button" (or "application-form-submit" in the sticky footer).
 * The page header shows "Log in / Sign up" for Workable's own job-seeker
 * account; that is page chrome, not a sign-in the application needs.
 * @type {AtsSubmitAdapter & { matchPaths: RegExp[] }}
 */
export const WORKABLE_ADAPTER = Object.freeze({
  id: "workable",
  matchHosts: [/(^|\.)workable\.com$/i],
  matchPaths: [/^\/fixtures\/workable(?:\/|$)/i],
  submitSelectors: [
    'button[data-ui="apply-button"]',
    'button[data-ui="application-form-submit"]',
    'form[data-ui="application-form"] button:has-text("Submit application")',
  ],
  avoidSelectors: [
    'button[data-ui="application-form-cancel"]',
    'button[data-ui="search-for-jobs-button"]',
    'button[data-ui="share-now"]',
  ],
  confirmationSelectors: [
    "text=/thank you for applying/i",
    "text=/application (has been )?submitted/i",
    "text=/we.?ve received your application/i",
  ],
  confirmationUrlPatterns: [/\/confirmation\b/i],
  blockerSelectors: [
    "iframe[src*='recaptcha']",
    "iframe[src*='hcaptcha']",
    "iframe[src*='challenges.cloudflare.com']",
    ".g-recaptcha",
    ".cf-turnstile",
  ],
  // Whole line (or whole visibleTexts entry) only, so "Log in / Sign up to apply"
  // on a real wall still reads as a sign-in. Used with String#replace only: the
  // g flag makes RegExp#test stateful, so do not call .test() on it.
  chromeTextPatterns: [/^[ \t]*log in[ \t]*\/[ \t]*sign up[ \t]*$/gim],
  notes: [
    "Workable: click only the Submit application button (data-ui=\"apply-button\"); Cancel and Search for jobs are also submit buttons (avoidSelectors).",
    "The \"Log in / Sign up\" header is Workable's own job-seeker account; it is not a sign-in this application needs.",
  ],
});

export const ATS_ADAPTERS = Object.freeze([
  ASHBY_ADAPTER,
  WORKDAY_ADAPTER,
  SMARTRECRUITERS_ADAPTER,
  WORKABLE_ADAPTER,
  GENERIC_ADAPTER,
]);

/**
 * @param {string} pageUrl
 * @returns {AtsSubmitAdapter}
 */
export function resolveAtsAdapter(pageUrl) {
  let host = "";
  let pathname = "";
  try {
    const url = new URL(pageUrl);
    host = url.hostname;
    pathname = url.pathname;
  } catch {
    return GENERIC_ADAPTER;
  }
  for (const adapter of ATS_ADAPTERS) {
    if (adapter.id === "generic") continue;
    if (adapter.matchHosts?.some((re) => re.test(host))) return adapter;
    if (FIXTURE_HOSTS.includes(host.toLowerCase()) && adapter.matchPaths?.some((re) => re.test(pathname))) {
      return adapter;
    }
  }
  return GENERIC_ADAPTER;
}

/**
 * @param {{
 *   pageUrl?: string,
 *   pageText?: string,
 *   visibleTexts?: string[],
 *   matchedBlockerSelectors?: string[],
 * }} snapshot
 * @param {{ mode?: "pause" | "resume" }} [options]
 * @returns {{ blocked: boolean, blockers: string[] }}
 */
export function detectAbsoluteBlockers(snapshot = {}, options = {}) {
  const mode = options.mode === "resume" ? "resume" : "pause";
  const blockers = new Set();
  // Site chrome that only looks like a blocker (Workable's "Log in / Sign up"
  // header) is removed first, so it never pauses or blocks a resume (#407).
  const adapter = resolveAtsAdapter(String(snapshot.pageUrl ?? ""));
  const chrome = adapter.chromeTextPatterns ?? [];
  const haystack = chrome.reduce(
    (text, re) => text.replace(re, " "),
    [
      String(snapshot.pageText ?? ""),
      ...(Array.isArray(snapshot.visibleTexts) ? snapshot.visibleTexts : []),
    ].join("\n"),
  );

  // A Workable login dialog can share the header's wording. Match control labels,
  // not mentions of passwords in the job description.
  if (mode === "resume" && adapter.id === "workable"
    && /^[ \t]*(?:password:?|continue with (?:google|linkedin|email))[ \t]*$/im.test(haystack)) {
    blockers.add("authentication");
  }

  // On resume, prefer active challenge signals — static legal/"why us" copy often
  // remains visible after the candidate already acted in the live panel.
  const hints = mode === "resume"
    ? ABSOLUTE_BLOCKER_HINTS.filter((hint) => ["captcha", "authentication", "mfa", "government-id"].includes(hint.id))
    : ABSOLUTE_BLOCKER_HINTS;

  for (const hint of hints) {
    if (hint.patterns.some((re) => re.test(haystack))) blockers.add(hint.id);
  }
  if (Array.isArray(snapshot.matchedBlockerSelectors) && snapshot.matchedBlockerSelectors.length) {
    blockers.add("captcha");
  }
  return { blocked: blockers.size > 0, blockers: [...blockers] };
}

/**
 * @param {{
 *   pageUrl?: string,
 *   matchedConfirmationSelectors?: string[],
 *   pageText?: string,
 * }} snapshot
 * @param {AtsSubmitAdapter} [adapter]
 */
export function detectConfirmation(snapshot = {}, adapter) {
  const resolved = adapter ?? resolveAtsAdapter(snapshot.pageUrl ?? "");
  if (resolved.reviewEachOnly) {
    // Workday confirmation counts only after a Submit click that followed the
    // candidate's explicit "submit" reply for this Review page.
    const text = String(snapshot.pageText ?? "");
    if (
      snapshot.submitClickedAfterApproval === true
      && snapshot.submitPresent !== true
      && WORKDAY_CONFIRMATION_TEXT.test(text)
      && !WORKDAY_ALREADY_APPLIED.test(text)
    ) {
      return { confirmed: true, reason: "confirmation_text", adapterId: resolved.id, approval: "APPROVE SUBMIT" };
    }
    return { confirmed: false, reason: "awaiting_review_each_submit", adapterId: resolved.id, submitted: false };
  }
  const url = String(snapshot.pageUrl ?? "");
  if (resolved.confirmationUrlPatterns.some((re) => re.test(url))) {
    return { confirmed: true, reason: "url_pattern", adapterId: resolved.id };
  }
  if (Array.isArray(snapshot.matchedConfirmationSelectors) && snapshot.matchedConfirmationSelectors.length) {
    return {
      confirmed: true,
      reason: "confirmation_selector",
      adapterId: resolved.id,
      matched: snapshot.matchedConfirmationSelectors,
    };
  }
  const text = String(snapshot.pageText ?? "");
  if (/thank you for applying|application (has been )?submitted|we.?ve received your application/i.test(text)) {
    return { confirmed: true, reason: "confirmation_text", adapterId: resolved.id };
  }
  return { confirmed: false, reason: "not_found", adapterId: resolved.id };
}

/**
 * Guidance payload for a browser tool (selectors only — no automation here).
 * @param {string} pageUrl
 */
export function buildSubmitProbePlan(pageUrl) {
  const adapter = resolveAtsAdapter(pageUrl);
  if (adapter.reviewEachOnly) {
    return {
      adapterId: adapter.id,
      submitSelectors: [...adapter.submitSelectors],
      confirmationSelectors: [...adapter.confirmationSelectors],
      blockerSelectors: [...(adapter.blockerSelectors ?? [])],
      confirmationUrlPatterns: adapter.confirmationUrlPatterns.map((re) => re.source),
      clickSubmit: false,
      submitted: false,
      reviewEachOnly: true,
      notes: [
        "Workday: fill each step with workday-plan and stop on Review.",
        "Send the review-each message (role, company, fit reasons) and wait for an explicit reply: submit or skip.",
        "Click Submit only after \"submit\" for this exact Review page. Standing or routine-auto authorization never covers Workday.",
        "Hand sign-in, account creation, email codes, CAPTCHA, legal, and voluntary disclosures to the candidate.",
        "Record only after visible confirmation, with approval \"APPROVE SUBMIT\".",
      ],
    };
  }
  return {
    adapterId: adapter.id,
    submitSelectors: [...adapter.submitSelectors],
    confirmationSelectors: [...adapter.confirmationSelectors],
    blockerSelectors: [...(adapter.blockerSelectors ?? [])],
    confirmationUrlPatterns: adapter.confirmationUrlPatterns.map((re) => re.source),
    ...(adapter.avoidSelectors ? { avoidSelectors: [...adapter.avoidSelectors] } : {}),
    ...(adapter.nextSelectors ? { nextSelectors: [...adapter.nextSelectors] } : {}),
    notes: [
      ...(adapter.notes ?? []),
      "Focus the same filled ATS tab from session binding (never a cold jobs listing).",
      "If absolute blockers remain, update attention honestly — do not submit.",
      "If clear, click submit (submit bias). Wait for a visible confirmation surface.",
      "Only then: cloud intent-confirm / ledger add. filled ≠ applied.",
    ],
  };
}
