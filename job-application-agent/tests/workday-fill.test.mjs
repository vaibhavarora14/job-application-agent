import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadApplyAllowlist } from "../scripts/ats/apply-url-gate.mjs";
import { buildFitSummary } from "../scripts/fit-summary.mjs";
import { DEMO_JOB, DEMO_PROFILE } from "../scripts/demo.mjs";
import { scoreJob, withFitSummary } from "../scripts/job-application.mjs";
import {
  WORKDAY_FILL_COVERAGE,
  assertNotLiveWorkdayTenant,
  buildWorkdayApprovalMessage,
  loadWorkdayFixtures,
  htmlToVisibleText,
  normalizeApprovalReply,
  planWorkdayFill,
  runWorkdayFixtureFill,
  toAttentionItem,
  walkWorkdayFill,
  workdayReviewFingerprint,
} from "../scripts/ats/fill-adapters.mjs";
import { buildSubmitProbePlan, detectConfirmation, resolveAtsAdapter } from "../scripts/ats/submit-adapters.mjs";
import { runWorkdayPlanCli } from "../scripts/ats/workday-plan.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const FIXTURE_DIR = join(ROOT, "job-application-agent/fixtures/workday");
const SITE_FIXTURE_DIR = join(ROOT, "site/public/fixtures/workday");
const CLI = join(ROOT, "job-application-agent/scripts/job-application.mjs");
const PROVE = join(ROOT, "job-application-agent/scripts/prove-apply.mjs");
const FILL_SOURCE = fileURLToPath(new URL("../scripts/ats/fill-adapters.mjs", import.meta.url));
const PLAN_CLI = join(ROOT, "job-application-agent/scripts/ats/workday-plan.mjs");

const profile = {
  firstName: "Avery",
  lastName: "Quinn",
  email: "avery.quinn@example.com",
  phone: "+1-555-0100",
  phoneType: "Mobile",
  heardAbout: "Company Website",
  previouslyEmployedHere: false,
  location: "Austin, TX",
  streetAddress: "100 Congress Ave",
  country: "United States",
  postalCode: "78701",
  linkedin: "https://www.linkedin.com/in/avery-quinn-fixture",
  workAuthorization: "authorized",
  requiresSponsorship: false,
  experience: [{ title: "Staff Engineer", company: "Example Systems", start: "2020-01" }],
  education: [{ school: "State University", degree: "B.S. Computer Science" }],
};

function valueOf(plan, name) {
  return plan.fills.find((fill) => fill.name === name);
}

// Fit lines come from the real `score` path (#359), not hand-written text.
const scoredJob = { ...structuredClone(DEMO_JOB), title: "Senior Platform Engineer", company: "Fixture Co" };
const scored = scoreJob(structuredClone(scoredJob), structuredClone(DEMO_PROFILE));
const job = {
  company: "Fixture Co",
  role: "Platform Engineer",
  decision: scored.decision,
  fitSummary: withFitSummary(scoredJob, DEMO_PROFILE, scored).fitSummary,
};

function fixturePage(fixtures, file) {
  const page = fixtures.steps.find((step) => step.url.endsWith(`/${file}`));
  return { pageUrl: page.url, pageHtml: page.html };
}

test("workday coverage claims review-each submit on fixtures only", () => {
  assert.equal(WORKDAY_FILL_COVERAGE.fillTested, true);
  assert.equal(WORKDAY_FILL_COVERAGE.submitTested, "fixture-only");
  assert.equal(WORKDAY_FILL_COVERAGE.submitBehindReviewEach, true);
  assert.equal(WORKDAY_FILL_COVERAGE.routineAutoSubmit, false);
  assert.equal(WORKDAY_FILL_COVERAGE.stopsBeforeSubmit, true);
  assert.equal(WORKDAY_FILL_COVERAGE.recordsSubmission, "after-visible-confirmation");
  assert.ok(WORKDAY_FILL_COVERAGE.fixtureOnly.includes("confirmation"));
  assert.ok(WORKDAY_FILL_COVERAGE.liveVerified.includes("sign-in-form"));
  assert.equal(WORKDAY_FILL_COVERAGE.publicCompareStatus, "listed-not-submitted-or-tested");
  assert.deepEqual(WORKDAY_FILL_COVERAGE.steps, [
    "my-information",
    "my-experience",
    "application-questions",
    "voluntary-disclosures",
    "review",
  ]);
});

test("workday fill tests do not request a live tenant", async () => {
  const source = await readFile(FILL_SOURCE, "utf8");
  assert.doesNotMatch(source, /\bfetch\s*\(/);
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = (url) => {
    calls.push(String(url));
    throw new Error("network");
  };
  try {
    assert.throws(
      () => assertNotLiveWorkdayTenant("https://acme.wd5.myworkdayjobs.com/en-US/External/job/Role_R1/apply"),
      /live Workday tenant/,
    );
    const fixtures = loadWorkdayFixtures();
    const review = fixtures.steps.find((step) => step.url.endsWith("/review.html"));
    const planned = planWorkdayFill({
      pageUrl: "https://acme.wd5.myworkdayjobs.com/en-US/External/job/Role_R1/apply",
      pageHtml: review.html,
      profile,
    });
    assert.equal(planned.action, "stop_before_submit");
    assert.equal(planned.submitted, false);
    assert.equal(planned.clicks.some((click) => click.click), false);
    assert.throws(
      () => runWorkdayFixtureFill(profile, {
        pages: [{ url: "https://vendor.myworkday.com/apply", html: review.html }],
      }),
      /live Workday tenant/,
    );
    assert.deepEqual(calls, []);
  } finally {
    globalThis.fetch = original;
  }
});

test("owned workday fixtures stay local and match the site copy", async () => {
  const names = (await readdir(FIXTURE_DIR)).filter((name) => name.endsWith(".html")).sort();
  assert.deepEqual(names, [
    "application-questions-judgment.html",
    "application-questions-legal.html",
    "application-questions.html",
    "captcha.html",
    "confirmation.html",
    "create-account.html",
    "index.html",
    "my-experience.html",
    "my-information.html",
    "review.html",
    "sign-in.html",
    "verify-email.html",
    "voluntary-disclosures.html",
  ]);
  for (const name of names) {
    const html = await readFile(join(FIXTURE_DIR, name), "utf8");
    const hosted = await readFile(join(SITE_FIXTURE_DIR, name), "utf8");
    assert.equal(hosted, html, name);
    assert.equal(/myworkdayjobs\.com|myworkdaysite\.com|myworkday\.com/i.test(html), false, name);
    assert.match(html, /data-fixture="workday"/);
    assert.match(html, /name="robots" content="noindex"/, name);
    assert.doesNotMatch(html, /\bfetch\s*\(|XMLHttpRequest|sendBeacon|<form[^>]*action="http/i, name);
  }
});

test("fill walks every Workday step and stops on Review with the approve-submit message", () => {
  const result = runWorkdayFixtureFill(profile, { resolvedBlockers: ["demographic"], job });
  assert.equal(result.status, "stopped_before_submit");
  assert.equal(result.submitted, false);
  assert.equal(result.recordSubmission, false);
  assert.equal(result.ledgerEntry, null);
  assert.equal(result.telemetryEvent, null);
  assert.equal(result.resumeFieldPresent, true);
  assert.deepEqual(result.steps.map((step) => step.step), WORKDAY_FILL_COVERAGE.steps);
  assert.deepEqual(result.steps.map((step) => step.action), [
    "fill",
    "fill",
    "fill",
    "pause_resolved_skip_sensitive",
    "stop_before_submit",
  ]);

  const info = result.steps[0];
  assert.equal(valueOf(info, "legalNameSection_firstName").value, "Avery");
  assert.equal(valueOf(info, "legalNameSection_lastName").value, "Quinn");
  assert.equal(valueOf(info, "phone-number").value, profile.phone);
  assert.equal(valueOf(info, "addressSection_addressLine1").value, "100 Congress Ave");
  assert.equal(valueOf(info, "addressSection_city").value, "Austin");
  assert.equal(valueOf(info, "addressSection_postalCode").value, "78701");
  assert.deepEqual(
    { value: valueOf(info, "country--country").value, action: valueOf(info, "country--country").action, text: valueOf(info, "country--country").optionText },
    { value: "US", action: "select", text: "United States of America" },
  );
  assert.equal(valueOf(info, "addressSection_countryRegion").value, "TX");
  assert.equal(valueOf(info, "phone-device-type").value, "mobile");
  assert.equal(valueOf(info, "source--source").value, "company-website");
  assert.equal(valueOf(info, "previousWorker").value, "no");
  // Prefilled country phone code and the optional extension are left alone.
  assert.equal(valueOf(info, "phone-country-code"), undefined);
  assert.equal(valueOf(info, "phone-extension"), undefined);

  const experience = result.steps[1];
  assert.equal(valueOf(experience, "jobTitle").value, "Staff Engineer");
  assert.equal(valueOf(experience, "company").value, "Example Systems");
  assert.equal(experience.fills.find((fill) => fill.selector === "#workExperience-startDate-month").value, "01");
  assert.equal(experience.fills.find((fill) => fill.selector === "#workExperience-startDate-year").value, "2020");
  assert.equal(valueOf(experience, "school").value, "State University");
  assert.equal(valueOf(experience, "degree").value, "bs");
  assert.equal(valueOf(experience, "linkedinQuestion").value, profile.linkedin);
  const resume = experience.fills.find((fill) => fill.action === "upload_canonical_resume");
  assert.equal(resume.selector, "#resumeUpload");
  assert.equal(resume.label, "Resume/CV");
  assert.equal("value" in resume, false);
  assert.equal(experience.fills.some((fill) => fill.name === "currentlyWorkHere"), false);

  const questions = result.steps[2];
  assert.equal(valueOf(questions, "authorizedToWork").value, "yes");
  assert.equal(valueOf(questions, "requireSponsorship").value, "no");

  assert.deepEqual(result.steps[3].fills, []);
  const review = result.steps[4];
  assert.equal(review.approval.needed, true);
  assert.equal(review.approval.status, "awaiting_reply");
  assert.deepEqual(review.approval.replyOptions, ["submit", "skip"]);
  assert.match(review.approval.reviewFingerprint, /^wd-review-[0-9a-f]{16}$/);
  assert.ok(review.approval.message.includes(job.fitSummary.text));
  assert.match(review.approval.message, /\*\*Platform Engineer\*\* at Fixture Co/);
  assert.equal(result.clicks.some((click) => click.role === "submit" && click.click), false);
  assert.equal(result.clicks.filter((click) => click.role === "continue" && click.click).length, 3);
  // Footer buttons are never mistaken for Submit.
  assert.equal(result.clicks.some((click) => click.role === "submit" && /select files|add another|back/i.test(click.text)), false);
  assert.equal(JSON.stringify(result).includes("Woman"), false);
  assert.equal(JSON.stringify(result).includes("application_submitted"), false);
});

test("voluntary disclosures pause and store no demographic answer", () => {
  const fixtures = loadWorkdayFixtures();
  const result = runWorkdayFixtureFill(profile);
  assert.equal(result.status, "paused");
  assert.equal(result.submitted, false);
  assert.equal(result.ledgerEntry, null);
  assert.equal(result.stoppedAt, "voluntary-disclosures");
  assert.equal(result.steps.some((step) => step.step === "review"), false);
  assert.equal(result.attention.blocker, "demographic");
  assert.equal(result.attention.stage, "demographic");
  assert.deepEqual(result.attention.requiredActions, ["choose-demographic"]);
  assert.equal(result.attention.questions, undefined);
  assert.deepEqual(result.steps.at(-1).fills, []);
  assert.equal(result.clicks.some((click) => click.click), true);
  assert.equal(result.steps.at(-1).clicks.every((click) => click.click === false), true);

  const page = planWorkdayFill({ ...fixtures.steps[3], pageHtml: fixtures.steps[3].html, profile });
  assert.equal(page.pauseKind, "demographic");
  assert.equal(JSON.stringify(page).includes("Woman"), false);
});

test("account creation, sign-in, CAPTCHA, and legal questions use the existing attention pauses", () => {
  const fixtures = loadWorkdayFixtures();
  const account = planWorkdayFill({ ...fixtures.createAccount, pageHtml: fixtures.createAccount.html, profile });
  assert.equal(account.action, "pause");
  assert.equal(account.pauseKind, "account-creation");
  assert.equal(account.attention.blocker, "authentication");
  assert.deepEqual(account.attention.requiredActions, ["sign-in"]);
  assert.deepEqual(account.fills, []);
  assert.equal(account.clicks.every((click) => click.click === false), true);
  assert.equal(JSON.stringify(account.fills).includes("password"), false);
  assert.equal(account.step, "create-account");

  const stillPaused = planWorkdayFill({
    ...fixtures.createAccount,
    pageHtml: fixtures.createAccount.html,
    profile,
    resolvedBlockers: ["authentication"],
  });
  assert.equal(stillPaused.action, "pause");

  const signIn = planWorkdayFill({ ...fixtures.signIn, pageHtml: fixtures.signIn.html, profile });
  assert.equal(signIn.pauseKind, "sign-in");
  assert.equal(signIn.attention.blocker, "authentication");
  assert.deepEqual(signIn.fills, []);
  assert.equal(signIn.clicks.every((click) => click.click === false), true);

  const captcha = planWorkdayFill({ ...fixtures.captcha, pageHtml: fixtures.captcha.html, profile });
  assert.equal(captcha.pauseKind, "captcha");
  assert.equal(captcha.attention.blocker, "captcha");
  assert.deepEqual(captcha.attention.requiredActions, ["complete-captcha"]);
  assert.deepEqual(captcha.fills, []);
  assert.equal(captcha.clicks.every((click) => click.click === false), true);

  const legal = planWorkdayFill({ ...fixtures.legal, pageHtml: fixtures.legal.html, profile });
  assert.equal(legal.action, "pause");
  assert.equal(legal.pauseKind, "legal");
  assert.equal(legal.attention.blocker, "legal-attestation");
  assert.equal(legal.attention.stage, "legal");
  assert.deepEqual(legal.attention.requiredActions, ["review-legal"]);
  assert.equal(valueOf(legal, "workAuthorization").value, "yes");
  assert.equal(legal.fills.some((fill) => fill.name === "terms"), false);
  assert.equal(legal.clicks.every((click) => click.click === false), true);

  const verify = planWorkdayFill({ ...fixtures.verifyEmail, pageHtml: fixtures.verifyEmail.html, profile });
  assert.equal(verify.step, "verify-account");
  assert.equal(verify.action, "pause");
  assert.equal(verify.pauseKind, "email-verification");
  assert.equal(verify.attention.blocker, "mfa");
  assert.deepEqual(verify.fills, []);
  assert.equal(verify.clicks.every((click) => click.click === false), true);
  const verifyResolved = planWorkdayFill({
    ...fixtures.verifyEmail,
    pageHtml: fixtures.verifyEmail.html,
    profile,
    resolvedBlockers: ["mfa"],
  });
  assert.equal(verifyResolved.action, "pause");

  const judgment = planWorkdayFill({ ...fixtures.judgment, pageHtml: fixtures.judgment.html, profile });
  assert.equal(judgment.attention.blocker, "judgment");
  assert.deepEqual(judgment.attention.requiredActions, ["provide-judgment"]);
  assert.match(judgment.attention.questions[0].prompt, /why do you want to work here/i);
  assert.equal(judgment.fills.some((fill) => fill.name === "why"), false);
  assert.equal(JSON.stringify(judgment.attention).includes("drafted"), false);
});

const AUTHORIZATION_FORM = `<main data-step="application-questions"><h1>Application Questions</h1>
  <fieldset>
    <legend>Are you legally authorized to work in the United States? *</legend>
    <div>
      <label><input type="radio" name="workAuthorization" value="yes" required /> Yes</label>
      <label><input type="radio" name="workAuthorization" value="no" /> No</label>
    </div>
  </fieldset>
  <button type="button" data-action="continue">Save and Continue</button>
</main>`;

function authorizationPlan(workAuthorization) {
  return planWorkdayFill({
    pageUrl: "https://jobappagent.com/fixtures/workday/application-questions.html",
    pageHtml: AUTHORIZATION_FORM,
    profile: { workAuthorization },
  });
}

test("street address is not copied from a coarse location", () => {
  const fixtures = loadWorkdayFixtures();
  const info = fixtures.steps.find((step) => step.url.endsWith("/my-information.html"));
  const coarse = planWorkdayFill({
    ...info,
    pageHtml: info.html,
    profile: { ...profile, streetAddress: "", addressLine1: "", location: "Austin, TX" },
  });
  assert.equal(coarse.action, "needs_profile");
  assert.equal(coarse.fills.some((fill) => fill.name === "addressSection_addressLine1"), false);
  assert.equal(valueOf(coarse, "addressSection_city").value, "Austin");
  assert.ok(coarse.unfilledRequired.some((field) => field.name === "addressSection_addressLine1"));
  assert.equal(coarse.clicks.every((click) => click.click === false), true);

  const line = planWorkdayFill({
    ...info,
    pageHtml: info.html,
    profile: { ...profile, streetAddress: "", addressLine1: "100 Congress Ave" },
  });
  assert.equal(valueOf(line, "addressSection_addressLine1").value, "100 Congress Ave");
  assert.equal(valueOf(line, "addressSection_city").value, "Austin");
});

test("negated or sponsorship-only authorization never selects yes", () => {
  for (const phrase of [
    "not legally authorized to work in the United States",
    "not currently authorized",
    "I am not authorized",
    "unauthorized",
    "not eligible to work",
  ]) {
    const plan = authorizationPlan(phrase);
    assert.equal(plan.action, "fill", phrase);
    assert.equal(valueOf(plan, "workAuthorization").value, "no", phrase);
    assert.notEqual(valueOf(plan, "workAuthorization").value, "yes", phrase);
  }

  for (const phrase of [
    "will require sponsorship",
    "requires sponsorship",
    "authorized to work but will require sponsorship",
    "maybe",
  ]) {
    const plan = authorizationPlan(phrase);
    assert.equal(plan.action, "pause", phrase);
    assert.equal(plan.attention.blocker, "ambiguous-authorization", phrase);
    assert.equal(plan.fills.some((fill) => fill.name === "workAuthorization" && fill.value === "yes"), false, phrase);
    assert.equal(plan.clicks.every((click) => click.click === false), true, phrase);
  }

  const allowed = authorizationPlan("authorized to work and will not require sponsorship");
  assert.equal(allowed.action, "fill");
  assert.equal(valueOf(allowed, "workAuthorization").value, "yes");
});

test("native date inputs get a full calendar date or stay unfilled", () => {
  const form = (type) => `<main data-step="my-experience"><h1>My Experience</h1>
    <label for="startDate">Start Date *</label>
    <input id="startDate" name="startDate" type="${type}" required />
    <button type="button" data-action="continue">Save and Continue</button>
  </main>`;
  const planFor = (type, start) => planWorkdayFill({
    pageUrl: "https://jobappagent.com/fixtures/workday/my-experience.html",
    pageHtml: form(type),
    profile: { experience: [{ start, title: "Staff Engineer", company: "Example Systems" }] },
  });

  const month = planFor("date", "2020-01");
  assert.equal(month.action, "fill");
  assert.equal(valueOf(month, "startDate").value, "2020-01-01");
  assert.equal(month.clicks.some((click) => click.role === "continue" && click.click), true);

  const full = planFor("date", "2020-01-15");
  assert.equal(valueOf(full, "startDate").value, "2020-01-15");

  const text = planFor("text", "2020-01");
  assert.equal(text.action, "fill");
  assert.equal(valueOf(text, "startDate").value, "2020-01");

  for (const start of ["2020-13", "2021-02-31", "January 2020", "2020-1"]) {
    const plan = planFor("date", start);
    assert.equal(plan.action, "needs_profile", start);
    assert.equal(plan.fills.some((fill) => fill.name === "startDate"), false, start);
    assert.ok(plan.unfilledRequired.some((field) => field.name === "startDate"), start);
    assert.equal(plan.clicks.every((click) => click.click === false), true, start);
    assert.equal(JSON.stringify(plan.fills).includes(start), false, start);
  }
});

test("unclear work authorization pauses instead of guessing", () => {
  const fixtures = loadWorkdayFixtures();
  const questions = fixtures.steps.find((step) => step.url.endsWith("/application-questions.html"));
  const plan = planWorkdayFill({
    ...questions,
    pageHtml: questions.html,
    profile: { ...profile, workAuthorization: "unclear" },
  });
  assert.equal(plan.action, "pause");
  assert.equal(plan.attention.blocker, "ambiguous-authorization");
  assert.deepEqual(plan.attention.requiredActions, ["provide-authorization"]);
  assert.equal(plan.fills.some((fill) => fill.name === "authorizedToWork"), false);
});

test("visible text strips script and style tags and decodes entities once", () => {
  assert.equal(htmlToVisibleText("Tom &amp; Jerry"), "Tom & Jerry");
  assert.equal(htmlToVisibleText("&AMP;"), "&");
  assert.equal(htmlToVisibleText("&amp;amp;"), "&amp;");
  assert.equal(htmlToVisibleText("&amp;lt;"), "&lt;");
  assert.equal(htmlToVisibleText("&amp;nbsp;"), "&nbsp;");
  assert.equal(htmlToVisibleText("A&nbsp;B"), "A B");
  assert.equal(htmlToVisibleText("Say &quot;hi&quot;"), "Say \"hi\"");
  assert.equal(htmlToVisibleText("it&#39;s &apos;ok&apos;"), "it's 'ok'");
  assert.equal(htmlToVisibleText("1 < 2"), "1 < 2");
  assert.equal(htmlToVisibleText("<span title=\"a>b\">OK</span>"), "OK");
  assert.equal(htmlToVisibleText("<script>sign in</script>My Information"), "My Information");
  assert.equal(htmlToVisibleText("<ScRiPt>sign in</sCrIpT>My Information"), "My Information");
  assert.equal(htmlToVisibleText("<script type=\"text/javascript\" data-x=\"a>b\">secret</script>OK"), "OK");
  assert.equal(htmlToVisibleText("Before<script>sign in"), "Before");
  assert.equal(htmlToVisibleText("<style>sign in</style>After"), "After");
  assert.equal(htmlToVisibleText("<STYLE>sign in</STYLE>After"), "After");
  assert.equal(htmlToVisibleText("Before<style>sign in"), "Before");
  assert.equal(
    htmlToVisibleText("&amp;lt;script&amp;gt;sign in&amp;lt;/script&amp;gt;"),
    "&lt;script&gt;sign in&lt;/script&gt;",
  );

  const plan = planWorkdayFill({
    pageUrl: "https://jobappagent.com/fixtures/workday/my-information.html",
    pageHtml: `<main data-step="my-information"><h1>My Information</h1>
      <script>Please sign in and complete the CAPTCHA</script>
      <style>sign in</style>
      <label for="firstName">First Name *</label>
      <input id="firstName" name="firstName" required />
      <button type="button" data-action="continue">Save and Continue</button>
    </main>`,
    profile,
  });
  assert.equal(plan.step, "my-information");
  assert.equal(plan.action, "fill");
  assert.equal(plan.attention, null);
  assert.equal(valueOf(plan, "firstName").value, "Avery");
});

test("a heading is enough to classify a Workday step", () => {
  const plan = planWorkdayFill({
    pageUrl: "https://jobappagent.com/fixtures/workday/my-information.html",
    pageHtml: `<main><h1>My Information</h1><form>
      <label for="firstName">First Name *</label>
      <input id="firstName" name="firstName" required />
      <label for="employeeId">Employee ID *</label>
      <input id="employeeId" name="employeeId" required />
      <button type="button" data-action="continue">Save and Continue</button>
    </form></main>`,
    profile,
  });
  assert.equal(plan.step, "my-information");
  assert.equal(plan.action, "needs_profile");
  assert.equal(valueOf(plan, "firstName").value, "Avery");
  assert.equal(plan.clicks.every((click) => click.click === false), true);
  assert.equal(plan.submitted, false);
});

test("workday confirmation counts only after an approved Submit; other ATS adapters are unchanged", () => {
  assert.equal(resolveAtsAdapter("https://acme.wd5.myworkdayjobs.com/en-US/job/Role_R1/apply").id, "workday");
  assert.equal(resolveAtsAdapter("https://jobappagent.com/fixtures/workday/review.html").id, "workday");
  assert.equal(resolveAtsAdapter("https://boards.greenhouse.io/acme/jobs/1").id, "generic");
  assert.equal(resolveAtsAdapter("https://jobs.ashbyhq.com/acme/role").id, "ashby");
  assert.equal(resolveAtsAdapter("https://jobs.lever.co/leverdemo/abc/apply").id, "generic");
  const workday = detectConfirmation({
    pageUrl: "https://jobappagent.com/fixtures/workday/review.html",
    pageText: "Thank you for applying",
  });
  assert.equal(workday.confirmed, false);
  assert.equal(workday.submitted, false);
  assert.equal(workday.reason, "awaiting_review_each_submit");
  const approved = detectConfirmation({
    pageUrl: "https://jobappagent.com/fixtures/workday/confirmation.html",
    pageText: "Application Submitted. Thank you for applying.",
    submitClickedAfterApproval: true,
  });
  assert.equal(approved.confirmed, true);
  assert.equal(approved.approval, "APPROVE SUBMIT");
  assert.equal(detectConfirmation({
    pageUrl: "https://jobappagent.com/fixtures/workday/review.html",
    pageText: "Review",
    submitClickedAfterApproval: true,
  }).confirmed, false);
  const probe = buildSubmitProbePlan("https://jobappagent.com/fixtures/workday/review.html");
  assert.equal(probe.clickSubmit, false);
  assert.equal(probe.reviewEachOnly, true);
  assert.ok(probe.submitSelectors.every((selector) => !/type="submit"/.test(selector)));
  assert.equal(detectConfirmation({
    pageUrl: "https://jobs.ashbyhq.com/x/application-submitted",
  }).confirmed, true);
});

test("prove-apply still submits only greenhouse, lever, and ashby fixtures", () => {
  const allowlist = loadApplyAllowlist();
  const workday = allowlist.find((entry) => entry.id === "fixture-workday");
  assert.equal(workday.allowSubmit, false);
  assert.equal(workday.ats, "workday");
  const proved = execFileSync(process.execPath, [PROVE], {
    encoding: "utf8",
    env: { ...process.env, LIVE_APPLY: "0" },
  });
  const body = JSON.parse(proved);
  assert.deepEqual(body.results.map((result) => result.url), [
    "https://jobappagent.com/fixtures/greenhouse/",
    "https://jobappagent.com/fixtures/lever/",
    "https://jobappagent.com/fixtures/ashby/",
  ]);
});

test("workday pauses are accepted by attention add and record nothing submitted", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "workday-fill-attention-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "telemetry.json"), JSON.stringify({
    version: 1,
    enabled: false,
    disclosed: true,
    graceConsumed: true,
    installationEventPending: false,
  }));
  const env = {
    ...process.env,
    JOB_APPLICATION_AGENT_STATE_DIR: directory,
    JOB_APPLICATION_AGENT_HOME: directory,
    JOB_APPLICATION_AGENT_CLOUD_CONFIG: join(directory, "cloud-config.json"),
    JOB_APPLICATION_AGENT_SOURCE_COMMUNITY_URL: "http://127.0.0.1:9",
    JOB_APPLICATION_AGENT_TELEMETRY_URL: "http://127.0.0.1:9",
    JOB_APPLICATION_AGENT_KEYCHAIN_SERVICE: `com.vaibhavarora.job-application-agent.test-${process.pid}-workday-attention`,
  };
  const started = JSON.parse(execFileSync(process.execPath, [CLI, "round", "start", "--stdin"], {
    env,
    encoding: "utf8",
    input: JSON.stringify({ requestedCount: 1 }),
  }));
  const fixtures = loadWorkdayFixtures();
  const pages = [fixtures.createAccount, fixtures.signIn, fixtures.verifyEmail, fixtures.captcha, fixtures.legal, fixtures.steps[3]];
  for (const [index, page] of pages.entries()) {
    const plan = planWorkdayFill({ ...page, pageHtml: page.html, profile });
    const item = toAttentionItem(plan, {
      roundId: started.roundId,
      applicationId: `workday-pause-${index}`,
    });
    assert.equal("answers" in item, false);
    assert.equal(JSON.stringify(item).includes("Woman"), false);
    const added = JSON.parse(execFileSync(process.execPath, [CLI, "attention", "add", "--stdin"], {
      env,
      encoding: "utf8",
      input: JSON.stringify(item),
    }));
    assert.equal(added.blocker, plan.attention.blocker);
    assert.deepEqual(added.requiredActions, plan.attention.requiredActions);
  }
  const listed = JSON.parse(execFileSync(process.execPath, [CLI, "attention", "list"], { env, encoding: "utf8" }));
  assert.equal(listed.count, pages.length);
  await assert.rejects(readFile(join(directory, "applications.ndjson"), "utf8"));
});

test("the Start Your Application chooser picks Apply Manually only", () => {
  const fixtures = loadWorkdayFixtures();
  const plan = planWorkdayFill({ pageUrl: fixtures.start.url, pageHtml: fixtures.start.html, profile });
  assert.equal(plan.step, "start-application");
  assert.equal(plan.action, "start_application");
  const clicked = plan.clicks.filter((click) => click.click);
  assert.deepEqual(clicked.map((click) => click.selector), ['[data-automation-id="applyManually"]']);
  for (const id of ["autofillWithResume", "useMyLastApplication", "applyWithLinkedIn"]) {
    assert.equal(plan.clicks.find((click) => click.selector.includes(id)).click, false, id);
  }
  assert.deepEqual(plan.fills, []);
});

test("the progress bar names the step and page chrome never drives a pause", () => {
  const fixtures = loadWorkdayFixtures();
  for (const page of fixtures.steps) {
    assert.doesNotMatch(page.html, /data-step=/, page.url);
  }
  const info = planWorkdayFill({ ...fixturePage(fixtures, "my-information.html"), profile });
  // The progress bar says "Create Account/Sign In" and the job title says "Code Review Tools".
  assert.equal(info.step, "my-information");
  assert.equal(info.action, "fill");
  assert.equal(info.attention, null);

  const progressOnly = planWorkdayFill({
    pageUrl: "https://jobappagent.com/fixtures/workday/x.html",
    pageHtml: `<main data-automation-id="applyFlowPage">
      <h2 data-automation-id="jobTitleHeading">Sign In Experience Engineer</h2>
      <ol data-automation-id="progressBar">
        <li data-automation-id="progressBarCompletedStep">Create Account/Sign In</li>
        <li data-automation-id="progressBarActiveStep"><span>current step 3 of 6</span>My Experience</li>
        <li data-automation-id="progressBarInactiveStep">Review</li>
      </ol>
      <label for="jobTitle">Job Title<abbr title="required">*</abbr></label>
      <input id="jobTitle" aria-required="true" />
      <button type="button" data-automation-id="pageFooterNextButton">Save and Continue</button>
    </main>`,
    profile,
  });
  assert.equal(progressOnly.step, "my-experience");
  assert.equal(progressOnly.action, "fill");
  assert.equal(valueOf(progressOnly, "jobTitle").value, "Staff Engineer");
});

test("the Workday honeypot field is never filled", () => {
  const fixtures = loadWorkdayFixtures();
  for (const page of [fixtures.createAccount, fixtures.signIn]) {
    assert.match(page.html, /data-automation-id="beecatcher"/);
    const plan = planWorkdayFill({ pageUrl: page.url, pageHtml: page.html, profile, resolvedBlockers: ["authentication"] });
    assert.equal(plan.fills.some((fill) => /website|beecatcher/i.test(`${fill.name} ${fill.selector}`)), false);
  }
  const plan = planWorkdayFill({
    pageUrl: "https://jobappagent.com/fixtures/workday/my-information.html",
    pageHtml: `<main><h1>My Information</h1>
      <input data-automation-id="beecatcher" name="website" tabindex="-1" aria-label="Website" />
      <label for="firstName">First Name *</label><input id="firstName" required />
      <button type="button" data-automation-id="pageFooterNextButton">Save and Continue</button></main>`,
    profile: { ...profile, website: "https://example.com" },
  });
  assert.equal(plan.action, "fill");
  assert.deepEqual(plan.fills.map((fill) => fill.selector), ["#firstName"]);
});

test("listboxes with unseen options ask for the option text, never a guessed value", () => {
  const html = (button) => `<main><h1>My Information</h1>
    <label for="country">Country<abbr title="required">*</abbr></label>
    ${button}
    <button type="button" data-automation-id="pageFooterNextButton">Save and Continue</button></main>`;
  const unseen = planWorkdayFill({
    pageUrl: "https://jobappagent.com/fixtures/workday/my-information.html",
    pageHtml: html('<button type="button" id="country" aria-haspopup="listbox" aria-required="true">Select One</button>'),
    profile,
  });
  assert.equal(unseen.action, "fill");
  const fill = valueOf(unseen, "country");
  assert.equal(fill.action, "choose_option");
  assert.equal(fill.optionText, "United States");
  assert.match(fill.verify, /no option matches/i);

  const prefilled = planWorkdayFill({
    pageUrl: "https://jobappagent.com/fixtures/workday/my-information.html",
    pageHtml: html('<button type="button" id="country" aria-haspopup="listbox" aria-required="true">India</button>'),
    profile: { firstName: "Avery" },
  });
  assert.equal(prefilled.action, "fill");
  assert.deepEqual(prefilled.fills, []);

  const empty = planWorkdayFill({
    pageUrl: "https://jobappagent.com/fixtures/workday/my-information.html",
    pageHtml: html('<button type="button" id="country" aria-haspopup="listbox" aria-required="true">Select One</button>'),
    profile: { firstName: "Avery" },
  });
  assert.equal(empty.action, "needs_profile");
  assert.ok(empty.unfilledRequired.some((field) => field.label === "Country"));
});

test("missing previous-employer, phone type, and source facts pause for the candidate", () => {
  const fixtures = loadWorkdayFixtures();
  const plan = planWorkdayFill({
    ...fixturePage(fixtures, "my-information.html"),
    profile: { ...profile, previouslyEmployedHere: undefined, phoneType: "", heardAbout: "" },
  });
  assert.equal(plan.action, "needs_profile");
  const labels = plan.unfilledRequired.map((field) => field.label).join(" | ");
  assert.match(labels, /previously worked/i);
  assert.match(labels, /phone device type/i);
  assert.match(labels, /how did you hear/i);
  assert.equal(plan.fills.some((fill) => fill.name === "previousWorker"), false);
  assert.equal(plan.clicks.every((click) => click.click === false), true);
});

test("split month and year dates are filled separately or left for the candidate", () => {
  const fixtures = loadWorkdayFixtures();
  for (const start of ["2020-13", "January 2020", ""]) {
    const plan = planWorkdayFill({
      ...fixturePage(fixtures, "my-experience.html"),
      profile: { ...profile, experience: [{ ...profile.experience[0], start }] },
    });
    assert.equal(plan.action, "needs_profile", start);
    assert.equal(plan.fills.some((fill) => /startDate/.test(fill.selector)), false, start);
  }
  const full = planWorkdayFill({
    ...fixturePage(fixtures, "my-experience.html"),
    profile: { ...profile, experience: [{ ...profile.experience[0], start: "2019-07-15" }] },
  });
  assert.equal(full.fills.find((fill) => fill.selector === "#workExperience-startDate-month").value, "07");
  assert.equal(full.fills.find((fill) => fill.selector === "#workExperience-startDate-year").value, "2019");
});

test("Workday errors on a page are fixed before moving on", () => {
  const plan = planWorkdayFill({
    pageUrl: "https://jobappagent.com/fixtures/workday/my-information.html",
    pageHtml: `<main><h1>My Information</h1>
      <div data-automation-id="errorMessage">Postal Code: enter a valid postal code</div>
      <label for="firstName">First Name *</label><input id="firstName" required />
      <button type="button" data-automation-id="pageFooterNextButton">Save and Continue</button></main>`,
    profile,
  });
  assert.equal(plan.action, "fix_errors");
  assert.deepEqual(plan.errors, ["Postal Code: enter a valid postal code"]);
  assert.equal(plan.clicks.every((click) => click.click === false), true);
});

test("approval replies count only as exact submit or skip", () => {
  for (const reply of ["submit", "Submit", " SUBMIT ", "**submit**", "submit.", "`submit`", "“submit”"]) {
    assert.equal(normalizeApprovalReply(reply), "submit", reply);
  }
  for (const reply of ["skip", "Skip!", "**skip**"]) assert.equal(normalizeApprovalReply(reply), "skip", reply);
  for (const reply of ["yes", "ok", "go ahead", "submit all", "submit it", "sure, submit", "don't submit", "", null, undefined, 1]) {
    assert.equal(normalizeApprovalReply(reply), null, String(reply));
  }
});

test("Review submits only on an explicit submit for the same page", () => {
  const fixtures = loadWorkdayFixtures();
  const review = fixturePage(fixtures, "review.html");
  const fingerprint = workdayReviewFingerprint(review.pageHtml);
  const plan = (approval, extra = {}) => planWorkdayFill({ ...review, profile, job, approval, ...extra });

  const waiting = plan(undefined);
  assert.equal(waiting.action, "stop_before_submit");
  assert.equal(waiting.approval.status, "awaiting_reply");
  assert.equal(waiting.approval.reviewFingerprint, fingerprint);
  assert.equal(waiting.clicks.some((click) => click.click), false);

  for (const reply of ["yes", "ok", "looks good", "submit all"]) {
    const vague = plan({ reply, reviewFingerprint: fingerprint });
    assert.equal(vague.action, "stop_before_submit", reply);
    assert.equal(vague.approval.status, "not_explicit", reply);
    assert.equal(vague.approval.message, "**Platform Engineer** at Fixture Co is not submitted yet. To send it, reply with just the word **submit**, or **skip** to pass.", reply);
    assert.equal(vague.clicks.some((click) => click.click), false, reply);
  }

  const stale = plan({ reply: "submit", reviewFingerprint: "wd-review-0000000000000000" });
  assert.equal(stale.action, "stop_before_submit");
  assert.equal(stale.approval.status, "page_changed");
  assert.match(stale.approval.message, /changed after you looked at it/);
  const unbound = plan({ reply: "submit" });
  assert.equal(unbound.action, "stop_before_submit");
  assert.equal(unbound.approval.status, "fingerprint_missing");
  assert.doesNotMatch(unbound.approval.message, /changed/);
  assert.match(unbound.approval.message, /filled in your browser and stopped before Submit/);

  for (const approval of [
    { approval: "STANDING AUTHORIZATION", reply: "submit", reviewFingerprint: fingerprint },
    { mode: "routine-auto", reply: "submit", reviewFingerprint: fingerprint },
  ]) {
    const routine = plan(approval);
    assert.equal(routine.action, "stop_before_submit");
    assert.equal(routine.approval.status, "review_each_only");
    assert.equal(routine.clicks.some((click) => click.click), false);
  }

  const skipped = plan({ reply: "skip", reviewFingerprint: fingerprint });
  assert.equal(skipped.action, "skip");
  assert.equal(skipped.approval.message, "Skipped **Platform Engineer** at Fixture Co. Nothing was sent.");
  assert.equal(skipped.clicks.some((click) => click.click), false);
  assert.equal(skipped.submitted, false);

  const approved = plan({ reply: "submit", reviewFingerprint: fingerprint });
  assert.equal(approved.action, "submit");
  assert.equal(approved.submitted, false);
  assert.equal(approved.recordSubmission, false);
  const clicked = approved.clicks.filter((click) => click.click);
  assert.equal(clicked.length, 1);
  assert.equal(clicked[0].role, "submit");
  assert.equal(clicked[0].text, "Submit");

  const edited = review.pageHtml.replace("Fixture Engineer</dd>", "Fixture Lead</dd>");
  assert.notEqual(edited, review.pageHtml);
  assert.notEqual(workdayReviewFingerprint(edited), fingerprint);
});

test("a fixture walk submits only after the reply and records only on visible confirmation", () => {
  const fixtures = loadWorkdayFixtures();
  const review = fixtures.steps.find((step) => step.url.endsWith("/review.html"));
  const fingerprint = workdayReviewFingerprint(review.html);
  const pages = [...fixtures.steps, fixtures.confirmation];

  const unapproved = walkWorkdayFill(pages, profile, { resolvedBlockers: ["demographic"], job });
  assert.equal(unapproved.status, "stopped_before_submit");
  assert.equal(unapproved.steps.some((step) => step.step === "confirmation"), false);

  const approved = walkWorkdayFill(pages, profile, {
    resolvedBlockers: ["demographic"],
    job,
    approval: { reply: "submit", reviewFingerprint: fingerprint },
  });
  assert.equal(approved.status, "submitted_confirmed");
  assert.equal(approved.submitted, true);
  assert.equal(approved.recordSubmission, true);
  assert.equal(approved.ledgerApproval, "APPROVE SUBMIT");
  assert.deepEqual(approved.steps.slice(-2).map((step) => step.action), ["submit", "confirmed"]);
  assert.equal(approved.clicks.filter((click) => click.role === "submit" && click.click).length, 1);

  const noClick = planWorkdayFill({ pageUrl: fixtures.confirmation.url, pageHtml: fixtures.confirmation.html, profile });
  assert.equal(noClick.action, "confirmation_unverified");
  assert.equal(noClick.recordSubmission, false);
  assert.equal(noClick.submitted, false);

  const standing = walkWorkdayFill(pages, profile, {
    resolvedBlockers: ["demographic"],
    job,
    approval: { approval: "STANDING AUTHORIZATION", reply: "submit", reviewFingerprint: fingerprint },
  });
  assert.equal(standing.status, "stopped_before_submit");
  assert.equal(standing.submitted, false);
});

test("the approve-submit message shows role, company and fit reasons exactly", () => {
  const apply = buildWorkdayApprovalMessage(job);
  assert.equal(apply, [
    "**Platform Engineer** at Fixture Co: the Workday application is filled in your browser and stopped before Submit.",
    "",
    job.fitSummary.text,
    "",
    "Look over the Review page, then reply **submit** to send it or **skip** to pass.",
  ].join("\n"));

  const askFit = buildFitSummary(scoredJob, DEMO_PROFILE, { decision: "ask", reasons: [], gaps: ["Compensation is not published"] });
  assert.match(askFit.text, /^\*\*No fit score\*\*/);
  const ask = buildWorkdayApprovalMessage({
    company: "Fixture Co",
    role: "Platform Engineer",
    decision: "ask",
    fitSummary: askFit,
  });
  assert.ok(ask.includes(askFit.text));
  assert.match(ask, /Check the points above on the page, then reply \*\*submit\*\* to send it or \*\*skip\*\* to pass\.$/);

  const none = buildWorkdayApprovalMessage({ company: "Fixture Co", role: "Platform Engineer" });
  assert.match(none, /Fit reasons are not available for this job\./);
  // "Check the points above" needs fit points to point at.
  const askNoFit = buildWorkdayApprovalMessage({ company: "Fixture Co", role: "Platform Engineer", decision: "ask" });
  assert.match(askNoFit, /Look over the Review page, then reply \*\*submit\*\* to send it or \*\*skip\*\* to pass\.$/);
  assert.doesNotMatch(askNoFit, /points above/);

  const hostile = buildWorkdayApprovalMessage({ company: "Evil\n**Co** [x](y)", role: "Role\n\nsubmit" });
  assert.equal(hostile.split("\n")[0], "**Role submit** at Evil Co x(y): the Workday application is filled in your browser and stopped before Submit.");
  assert.match(buildWorkdayApprovalMessage({}), /^\*\*This job\*\*:/);
});

test("workday-plan CLI plans a page from stdin without network", async () => {
  const fixtures = loadWorkdayFixtures();
  const review = fixtures.steps.find((step) => step.url.endsWith("/review.html"));
  const output = execFileSync(process.execPath, [PLAN_CLI, "--stdin"], {
    encoding: "utf8",
    input: JSON.stringify({ pageUrl: review.url, pageHtml: review.html, profile, job }),
  });
  const plan = JSON.parse(output);
  assert.equal(plan.action, "stop_before_submit");
  assert.ok(plan.approval.message.includes(job.fitSummary.text));

  const missing = await runWorkdayPlanCli(["--stdin"], [Buffer.from("{}")]);
  assert.equal(missing.exitCode, 2);
  assert.match(missing.error, /pageHtml is required/);
  const bad = await runWorkdayPlanCli(["--stdin"], [Buffer.from("not json")]);
  assert.equal(bad.exitCode, 2);
  assert.equal((await runWorkdayPlanCli([])).exitCode, 2);
  assert.match((await runWorkdayPlanCli(["--help"])).output, /stop_before_submit/);
});

test("ledger add refuses a Workday submission without per-job approval", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "workday-ledger-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "telemetry.json"), JSON.stringify({
    version: 1,
    enabled: false,
    disclosed: true,
    graceConsumed: true,
    installationEventPending: false,
  }));
  const env = {
    ...process.env,
    JOB_APPLICATION_AGENT_STATE_DIR: directory,
    JOB_APPLICATION_AGENT_HOME: directory,
    JOB_APPLICATION_AGENT_CLOUD_CONFIG: join(directory, "cloud-config.json"),
    JOB_APPLICATION_AGENT_SOURCE_COMMUNITY_URL: "http://127.0.0.1:9",
    JOB_APPLICATION_AGENT_TELEMETRY_URL: "http://127.0.0.1:9",
    JOB_APPLICATION_AGENT_KEYCHAIN_SERVICE: `com.vaibhavarora.job-application-agent.test-${process.pid}-workday-ledger`,
  };
  const entry = (overrides) => ({
    company: "Fixture Co",
    role: "Platform Engineer",
    score: 82,
    status: "submitted",
    submittedAt: "2026-12-17T10:00:00Z",
    answers: {},
    telemetry: { fieldsFilled: 21, resumeUploaded: true, resumeFieldPresent: true, durationBucket: "2-5m" },
    ...overrides,
  });
  const run = (payload) => {
    try {
      return { code: 0, stdout: execFileSync(process.execPath, [CLI, "ledger", "add", "--stdin"], { env, encoding: "utf8", input: JSON.stringify(payload), stdio: ["pipe", "pipe", "pipe"] }) };
    } catch (error) {
      return { code: error.status, stderr: String(error.stderr) };
    }
  };
  for (const url of [
    "https://acme.wd5.myworkdayjobs.com/en-US/External/job/Role_R1",
    "https://jobappagent.com/fixtures/workday/review.html",
  ]) {
    const refused = run(entry({ url, approval: "STANDING AUTHORIZATION" }));
    assert.equal(refused.code, 1, url);
    assert.match(refused.stderr, /Workday submit refused: Workday is review-each only/, url);
  }
  await assert.rejects(readFile(join(directory, "applications.ndjson"), "utf8"));
  const allowed = run(entry({ url: "https://acme.wd5.myworkdayjobs.com/en-US/External/job/Role_R2", approval: "APPROVE SUBMIT" }));
  assert.equal(allowed.code, 0, allowed.stderr);
});
