#!/usr/bin/env node
/**
 * Plan one Workday page (#195). Reads JSON on stdin and prints a plan:
 * what to fill, what to click, when to hand off to the candidate, and the
 * review-each approval message on Review.
 *
 * Local only: no network, no telemetry, no state writes. The agent drives the
 * browser; this script never clicks or submits anything.
 *
 * Input (stdin JSON):
 *   pageUrl, pageHtml            the current Workday page
 *   profile                      candidate profile facts (never invented here)
 *   job                          { company, role, decision, fitSummary } from score
 *   approval                     { reply, reviewFingerprint } once the candidate replied
 *   resolvedBlockers             pauses the candidate already finished on this page
 *   submitClickedAfterApproval   true on every page after an approved Submit click for this job
 */

import { isEntrypoint } from "../entrypoint.mjs";
import { planWorkdayFill } from "./fill-adapters.mjs";

const USAGE = `Usage: node scripts/ats/workday-plan.mjs --stdin

Reads {pageUrl, pageHtml, profile, job, approval, resolvedBlockers,
submitClickedAfterApproval} as JSON on stdin and prints the Workday page plan.

Actions:
  start_application      click Apply Manually (never autofill, LinkedIn, or last application)
  fill                   fill the listed fields, then click Save and Continue
  needs_profile          a required fact is missing: ask the candidate, never guess
  pause                  sign-in, account, email code, CAPTCHA, legal, judgment or
                         voluntary disclosures: hand the page to the candidate
  fix_errors             Workday shows errors: fix them, then plan again
  stop_before_submit     Review: send approval.message and wait for "submit" or "skip"
  submit                 the candidate replied "submit" for this Review page: click Submit once
  skip                   the candidate replied "skip": leave the job unsubmitted
  confirmed              visible confirmation after an approved Submit: record with "APPROVE SUBMIT"
  confirmation_unverified  confirmation text without an approved Submit: record nothing
  submit_clicked_unconfirmed  Submit was clicked but no confirmation shows: never click
                         again, mark the intent sent, send approval.message

Exit codes: 0 plan printed, 2 bad input.`;

/**
 * @param {string[]} argv
 * @param {AsyncIterable<Buffer> | null} [stdin]
 */
export async function runWorkdayPlanCli(argv, stdin = process.stdin) {
  if (argv.includes("--help") || argv.includes("-h")) return { exitCode: 0, output: USAGE };
  if (!argv.includes("--stdin")) return { exitCode: 2, error: "Pass --stdin with the page JSON. See --help." };
  const chunks = [];
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    return { exitCode: 2, error: "stdin is not valid JSON." };
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { exitCode: 2, error: "stdin must be a JSON object." };
  }
  const pageHtml = input.pageHtml ?? input.html;
  if (typeof pageHtml !== "string" || !pageHtml.trim()) {
    return { exitCode: 2, error: "pageHtml is required (the current Workday page HTML)." };
  }
  const plan = planWorkdayFill({
    pageUrl: input.pageUrl ?? input.url ?? "",
    pageHtml,
    profile: input.profile ?? input.facts ?? {},
    job: input.job,
    approval: input.approval,
    resolvedBlockers: input.resolvedBlockers,
    submitClickedAfterApproval: input.submitClickedAfterApproval === true,
  });
  return { exitCode: 0, output: JSON.stringify(plan, null, 2) };
}

if (isEntrypoint(import.meta.url)) {
  runWorkdayPlanCli(process.argv.slice(2)).then((result) => {
    if (result.output) console.log(result.output);
    if (result.error) console.error(`[workday-plan] ${result.error}`);
    process.exitCode = result.exitCode;
  }).catch((error) => {
    console.error(`[workday-plan] ${error instanceof Error ? error.message : error}`);
    process.exitCode = 2;
  });
}
