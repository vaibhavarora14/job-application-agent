/**
 * Candidate hand-off messages for sign-in, email/MFA codes and CAPTCHA (#407).
 *
 * These checks are always done by the candidate in the open browser tab. The
 * message says what the site needs, where to do it (wording signed off by
 * JobAppAgent Design), how to resume (reply
 * "done") and how to leave the job for later (reply "skip"). The agent sends
 * `message` as is, never asks for a password, code or CAPTCHA answer in chat,
 * and on "done" re-reads the page before it continues.
 *
 * Pure text helpers: no network, no state, no telemetry.
 */

/** Blockers that get a hand-off message. */
export const HANDOFF_BLOCKERS = Object.freeze(["authentication", "mfa", "captcha"]);

const SITE_NAMES = Object.freeze({
  greenhouse: "Greenhouse",
  ashby: "Ashby",
  lever: "Lever",
  workday: "Workday",
  workable: "Workable",
  smartrecruiters: "SmartRecruiters",
  comeet: "Comeet",
  rippling: "Rippling",
  linkedin: "LinkedIn",
});

/** Stages where the application may already have been sent. */
const AFTER_SUBMIT_STAGES = new Set(["submission", "confirmation", "outcome"]);

const RESUME_LINE = "Then reply **done** and I'll pick up where I left off, or **skip** to leave this job for later.";

/**
 * Display name for an ATS id; unknown sites read as "The job site".
 * @param {string | null | undefined} ats
 */
export function handoffSiteName(ats) {
  return SITE_NAMES[String(ats ?? "").toLowerCase()] ?? "The job site";
}

/**
 * @param {{ blocker?: string, pauseKind?: string }} input
 * @returns {"sign-in" | "account-creation" | "email-verification" | "code" | "captcha" | null}
 */
function handoffKind({ blocker, pauseKind }) {
  // The blocker decides whether there is a hand-off; pauseKind only refines the wording.
  if (!HANDOFF_BLOCKERS.includes(blocker)) return null;
  if (blocker === "authentication" && pauseKind === "account-creation") return "account-creation";
  if (blocker === "mfa" && pauseKind === "email-verification") return "email-verification";
  // A bare "mfa" blocker may be an authenticator-app code, not one the site sent.
  return { authentication: "sign-in", mfa: "code", captcha: "captcha" }[blocker];
}

/**
 * Build the hand-off for a sign-in, code or CAPTCHA pause, or null for any
 * other blocker (legal, judgment and the rest keep their own wording).
 *
 * @param {{ blocker?: string, pauseKind?: string, ats?: string, stage?: string, submitClicked?: boolean }} input
 * @returns {null | { kind: string, message: string, stillBlockedMessage: string, resumeReplies: string[], onDone: string, onSkip: string }}
 */
export function buildHandoff(input = {}) {
  const kind = handoffKind(input);
  if (!kind) return null;
  const site = handoffSiteName(input.ats);
  const mightBeSent = input.submitClicked === true || AFTER_SUBMIT_STAGES.has(String(input.stage ?? "").toLowerCase());
  const tab = "the browser tab I opened";
  // Not after Submit: a sign-in then is a session that expired, not a missing account.
  const workdayAccount = String(input.ats ?? "").toLowerCase() === "workday" && !mightBeSent
    ? " Workday accounts are separate for each employer, so you may need a new one here."
    : "";
  const lead = {
    "sign-in": `${site} needs you to sign in.${workdayAccount} In ${tab}, sign in with your own account, or create one if it asks. Never send me your password.`,
    "account-creation": `${site} needs an account for this job.${workdayAccount} In ${tab}, create one or sign in, and confirm your email if it asks. Never send me your password.`,
    "email-verification": `${site} sent you a code. Type it in ${tab}, not here. If it expired, ask the site for a new one.`,
    code: `${site} is asking for a code. Type it in ${tab}, not here. If it expired, get a new one.`,
    captcha: `${site} wants to check you're a person. Finish the check in ${tab}; I can't do it for you.`,
  }[kind];
  const status = mightBeSent ? "" : " Nothing has been submitted yet.";
  const retry = "then reply **done**, or **skip** to leave this job for later.";
  const stillBlocked = {
    "sign-in": `${site} still shows the sign-in page in ${tab}. Finish signing in there, ${retry}`,
    "account-creation": `${site} still shows the account page in ${tab}. Finish it there, ${retry}`,
    "email-verification": `${site} is still waiting for the code in ${tab}. Type it there, ${retry}`,
    code: `${site} is still waiting for the code in ${tab}. Type it there, ${retry}`,
    captcha: `${site} still shows the check in ${tab}. Finish it there, ${retry}`,
  }[kind];
  return {
    kind,
    message: `${lead} ${RESUME_LINE}${status}`,
    stillBlockedMessage: stillBlocked,
    resumeReplies: ["done", "skip"],
    onDone: "Re-read the same tab. If the check is gone, resolve this attention item and continue filling from the current page; if it is still there, send stillBlockedMessage. Never submit before re-checking the page.",
    onSkip: "Leave the attention item open, record nothing, and move on to the next job.",
  };
}
