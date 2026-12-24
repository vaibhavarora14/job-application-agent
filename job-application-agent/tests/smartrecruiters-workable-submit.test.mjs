// #407: SmartRecruiters and Workable submit adapters, tested on owned fixtures only.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { assertApplyUrlAllowed } from "../scripts/ats/apply-url-gate.mjs";
import {
  SMARTRECRUITERS_ADAPTER,
  WORKABLE_ADAPTER,
  buildSubmitProbePlan,
  detectAbsoluteBlockers,
  detectConfirmation,
  resolveAtsAdapter,
} from "../scripts/ats/submit-adapters.mjs";
import { RESUME_EXIT, decideResumeSubmit } from "../scripts/attention-resume-submit.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const FIXTURES = join(ROOT, "job-application-agent/fixtures");
const SITE_FIXTURES = join(ROOT, "site/public/fixtures");
const FILES = {
  smartrecruiters: ["index.html", "questions.html", "confirmation.html"],
  workable: ["index.html", "confirmation.html"],
};
const SR_APPLY = "https://jobappagent.com/fixtures/smartrecruiters/";
const WORKABLE_APPLY = "https://jobappagent.com/fixtures/workable/";
const gateOn = { APPLY_URL_GATE: "1", LIVE_APPLY: "0" };

const read = (ats, name) => readFile(join(FIXTURES, ats, name), "utf8");
/** Rough innerText: one line per element's text, like a browser snapshot. */
const visibleText = (html) => html
  .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "\n")
  .replace(/<[^>]+>/g, "\n")
  .replace(/&[a-z]+;/gi, " ")
  .split("\n")
  .map((line) => line.replace(/\s+/g, " ").trim())
  .filter(Boolean)
  .join("\n");
/** Opening tags of type="submit" buttons, in document order. */
const submitButtons = (html) => [...html.matchAll(/<button\b[^>]*\btype="submit"[^>]*>([^<]*)</gi)]
  .map((m) => ({ tag: m[0], text: m[1].trim() }));
const binding = (jobUrl) => ({
  version: 1,
  attentionId: "attention-407",
  jobUrl,
  browserProfilePath: "/tmp/jaa-chrome",
  display: ":99",
  vncPort: 5900,
  createdAt: "2026-12-18T00:00:00.000Z",
});

test("SmartRecruiters and Workable hosts and owned fixtures get their own adapters", () => {
  for (const url of [
    "https://jobs.smartrecruiters.com/oneclick-ui/company/Acme/publication/1",
    "https://careers.smartrecruiters.com/Acme",
    "https://www.smartr.me/oneclick-ui/company/Acme/publication/1",
    SR_APPLY,
    "http://127.0.0.1:4173/fixtures/smartrecruiters/questions.html",
  ]) assert.equal(resolveAtsAdapter(url).id, "smartrecruiters", url);
  for (const url of [
    "https://apply.workable.com/acme/j/ABC123/apply/",
    "https://jobs.workable.com/view/abc/engineer",
    WORKABLE_APPLY,
  ]) assert.equal(resolveAtsAdapter(url).id, "workable", url);
  // Lookalikes and other fixtures do not match.
  assert.equal(resolveAtsAdapter("https://smartrecruiters.com.evil.example/x").id, "generic");
  assert.equal(resolveAtsAdapter("https://notworkable.com/x").id, "generic");
  assert.equal(resolveAtsAdapter("https://jobappagent.com/fixtures/greenhouse/").id, "generic");
});

test("the probe never points at a bare submit button, and lists what not to click", () => {
  for (const adapter of [SMARTRECRUITERS_ADAPTER, WORKABLE_ADAPTER]) {
    assert.equal(adapter.submitSelectors.includes('button[type="submit"]'), false, adapter.id);
    assert.ok(adapter.avoidSelectors.length >= 2, adapter.id);
  }
  const workable = buildSubmitProbePlan(WORKABLE_APPLY);
  assert.equal(workable.submitSelectors[0], 'button[data-ui="apply-button"]');
  assert.ok(workable.avoidSelectors.includes('button[data-ui="application-form-cancel"]'));
  assert.ok(workable.avoidSelectors.includes('button[data-ui="search-for-jobs-button"]'));
  assert.equal("nextSelectors" in workable, false);
  const sr = buildSubmitProbePlan(SR_APPLY);
  assert.ok(sr.nextSelectors.includes('oc-button[data-test="footer-next"] button'));
  assert.ok(sr.avoidSelectors.includes('button[aria-label="Country code"]'));
  assert.match(sr.notes.join("\n"), /multi-step/i);
  // Other adapters keep their probe shape.
  assert.equal("avoidSelectors" in buildSubmitProbePlan("https://jobappagent.com/fixtures/ashby/"), false);
});

test("Workable fixture: the first submit button is page chrome; the adapter targets Submit application", async () => {
  const html = await read("workable", "index.html");
  const buttons = submitButtons(html);
  // This is the trap a generic `button[type="submit"]` falls into.
  assert.equal(buttons[0].text, "Search for jobs");
  assert.ok(buttons.some((b) => b.text === "Cancel"));
  const target = buttons.filter((b) => /data-ui="apply-button"/.test(b.tag));
  assert.equal(target.length, 1);
  assert.equal(target[0].text, "Submit application");
  for (const avoid of buttons.filter((b) => b.text !== "Submit application")) {
    assert.ok(WORKABLE_ADAPTER.avoidSelectors.some((sel) => avoid.tag.includes(sel.match(/data-ui="([^"]+)"/)?.[1] ?? "\u0000")), avoid.text);
  }
});

test("SmartRecruiters fixture: step 1 has Next and a submit-type country picker; step 2 has Submit", async () => {
  const step1 = await read("smartrecruiters", "index.html");
  const buttons1 = submitButtons(step1);
  assert.match(buttons1[0].tag, /aria-label="Country code"/);
  assert.ok(buttons1.some((b) => b.text === "Next"));
  assert.equal(buttons1.some((b) => /submit/i.test(b.text)), false);
  assert.match(step1, /<oc-button data-test="footer-next"><button type="submit">Next<\/button><\/oc-button>/);
  assert.match(step1, /Apply With Indeed/);
  const step2 = await read("smartrecruiters", "questions.html");
  assert.match(step2, /<oc-button data-test="footer-[a-z-]+"><button type="submit">Submit<\/button><\/oc-button>/);
  assert.match(step2, /action="\.\/confirmation\.html"/);
});

test("Workable's \"Log in / Sign up\" header is not a sign-in blocker; real checks still are", async () => {
  const text = visibleText(await read("workable", "index.html"));
  assert.match(text, /Log in \/ Sign up/);
  for (const mode of ["pause", "resume"]) {
    assert.equal(detectAbsoluteBlockers({ pageUrl: WORKABLE_APPLY, pageText: text }, { mode }).blockers.includes("authentication"), false, mode);
  }
  assert.equal(detectAbsoluteBlockers({ pageUrl: "https://apply.workable.com/acme/j/1/apply/", pageText: "Search for jobs\nLog in / Sign up\nApply" }, { mode: "resume" }).blocked, false);
  assert.equal(detectAbsoluteBlockers({ pageUrl: WORKABLE_APPLY, visibleTexts: ["Search for jobs", " Log in / Sign up ", "Apply"] }, { mode: "resume" }).blocked, false);
  // Only the whole header line is ignored: the same words inside a real wall still block.
  for (const wall of ["Log in / Sign up to apply", "Please LOG IN/SIGN UP to continue"]) {
    assert.deepEqual(detectAbsoluteBlockers({ pageUrl: WORKABLE_APPLY, pageText: `Search for jobs\n${wall}` }, { mode: "resume" }).blockers, ["authentication"], wall);
  }
  // The exported pattern is only used with replace, so repeated calls stay stable.
  for (let i = 0; i < 3; i += 1) {
    assert.equal(detectAbsoluteBlockers({ pageUrl: WORKABLE_APPLY, pageText: "Log in / Sign up" }, { mode: "resume" }).blocked, false);
  }
  // Without the adapter the same header reads as a sign-in wall (the old behaviour).
  assert.deepEqual(detectAbsoluteBlockers({ pageUrl: "https://careers.example.org/apply", pageText: "Log in / Sign up" }, { mode: "resume" }).blockers, ["authentication"]);
  // A real sign-in or CAPTCHA on Workable still blocks.
  assert.ok(detectAbsoluteBlockers({ pageUrl: WORKABLE_APPLY, pageText: `${text}\nPlease sign in to continue` }, { mode: "resume" }).blockers.includes("authentication"));
  assert.ok(detectAbsoluteBlockers({ pageUrl: WORKABLE_APPLY, pageText: "Log in / Sign up\nComplete the hCaptcha" }, { mode: "resume" }).blockers.includes("captcha"));
  assert.ok(detectAbsoluteBlockers({ pageUrl: WORKABLE_APPLY, matchedBlockerSelectors: [".cf-turnstile"] }).blockers.includes("captcha"));
});

test("Workable resume still blocks on login controls below the account header", () => {
  const header = "Log in / Sign up";
  const resume = /** @type {const} */ ({ mode: "resume" });
  for (const control of ["Password", "Continue with Google", "Continue with LinkedIn", "Continue with email"]) {
    for (const snapshot of [{ pageText: `${header}\n${control}` }, { visibleTexts: [header, control] }]) {
      const result = detectAbsoluteBlockers({ pageUrl: WORKABLE_APPLY, ...snapshot }, resume);
      assert.deepEqual(result.blockers, ["authentication"], control);
    }
  }
  // Job descriptions can mention passwords. Only standalone controls are signals.
  assert.equal(detectAbsoluteBlockers({ pageUrl: WORKABLE_APPLY, pageText: "Build password managers" }, resume).blocked, false);
  assert.equal(detectAbsoluteBlockers({ pageUrl: SR_APPLY, pageText: "Password" }, resume).blocked, false);
  assert.equal(detectAbsoluteBlockers({ pageUrl: WORKABLE_APPLY, pageText: "Password" }, { mode: "pause" }).blocked, false);
  // A flattened header cannot be distinguished from a real sign-in prompt.
  assert.ok(detectAbsoluteBlockers({ pageUrl: WORKABLE_APPLY, pageText: `Search ${header} Apply` }, resume).blocked);
});

test("resume on the owned fixtures: ready to submit with Next and never-click guidance", () => {
  const sr = decideResumeSubmit({
    binding: binding(SR_APPLY),
    env: gateOn,
    snapshot: { pageUrl: SR_APPLY, submitEnabled: true, leaseHeld: true },
  });
  assert.equal(sr.action, "ready_to_submit");
  assert.equal(sr.exitCode, RESUME_EXIT.READY_TO_SUBMIT);
  assert.equal(sr.adapterId, "smartrecruiters");
  assert.match(sr.next[0], /^Multi-step form: while the footer button reads Next/);
  assert.ok(sr.next.some((line) => line.startsWith("Never click: ") && line.includes("Country code")));
  const workable = decideResumeSubmit({
    binding: binding(WORKABLE_APPLY),
    env: gateOn,
    snapshot: { pageUrl: WORKABLE_APPLY, pageText: "Search for jobs\nLog in / Sign up\nSubmit application", submitEnabled: true, leaseHeld: true },
  });
  assert.equal(workable.action, "ready_to_submit");
  assert.match(workable.next[0], /^Click first enabled submit control matching: button\[data-ui="apply-button"\]/);
  assert.ok(workable.next.some((line) => line.includes('application-form-cancel')));
  assert.equal(workable.next.some((line) => /^Multi-step/.test(line)), false);
});

test("resume on SmartRecruiters step 1 with no Submit yet: says click Next, stays fail-safe", () => {
  const step1 = decideResumeSubmit({
    binding: binding(SR_APPLY),
    env: gateOn,
    snapshot: { pageUrl: SR_APPLY, submitPresent: false, leaseHeld: true },
  });
  assert.equal(step1.action, "submit_unavailable");
  assert.equal(step1.exitCode, RESUME_EXIT.STILL_BLOCKED);
  assert.match(step1.message, /click it and re-probe/);
  assert.match(step1.next[0], /^Multi-step form: if the footer button reads Next, click oc-button\[data-test="footer-next"\] button/);
  assert.ok(step1.next.some((line) => line.startsWith("Never click: ") && line.includes("Country code")));
  // Sites without a Next step keep the plain message.
  const workable = decideResumeSubmit({
    binding: binding(WORKABLE_APPLY),
    env: gateOn,
    snapshot: { pageUrl: WORKABLE_APPLY, submitPresent: false, leaseHeld: true },
  });
  assert.equal(workable.action, "submit_unavailable");
  assert.equal(workable.next.some((line) => /^Multi-step/.test(line)), false);
  assert.doesNotMatch(workable.message, /Next/);
});

test("fixture confirmation pages count as confirmed; the apply pages do not", async () => {
  for (const ats of ["smartrecruiters", "workable"]) {
    const url = `https://jobappagent.com/fixtures/${ats}/confirmation.html`;
    const confirmed = detectConfirmation({ pageUrl: url, pageText: visibleText(await read(ats, "confirmation.html")) });
    assert.equal(confirmed.confirmed, true, ats);
    assert.equal(confirmed.adapterId, ats);
    const apply = detectConfirmation({ pageUrl: `https://jobappagent.com/fixtures/${ats}/`, pageText: visibleText(await read(ats, "index.html")) });
    assert.equal(apply.confirmed, false, ats);
  }
});

test("fixtures are allowlisted, labelled fixture, and mirrored for the hosted site", async () => {
  for (const url of [SR_APPLY, `${SR_APPLY}questions.html`, WORKABLE_APPLY, "http://127.0.0.1:4173/fixtures/workable/confirmation.html"]) {
    const gate = assertApplyUrlAllowed(url, { liveApply: false });
    assert.equal(gate.allowed, true, url);
    assert.equal(gate.applyKind, "fixture", url);
    // prove-apply keeps its Greenhouse, Lever and Ashby set.
    assert.equal(gate.entry.allowSubmit, false, url);
  }
  for (const [ats, names] of Object.entries(FILES)) {
    for (const name of names) {
      assert.equal(await readFile(join(SITE_FIXTURES, ats, name), "utf8"), await read(ats, name), `${ats}/${name}`);
      assert.match(await read(ats, name), /fixture/i, `${ats}/${name}`);
    }
  }
});
