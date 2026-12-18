import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { HANDOFF_BLOCKERS, buildHandoff, handoffSiteName } from '../scripts/ats/handoff.mjs';
import { loadWorkdayFixtures, planWorkdayFill } from '../scripts/ats/fill-adapters.mjs';
import { inferAtsSourceFromUrl, pauseAts, telemetryApplicationPaused } from '../scripts/job-application.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLI = join(ROOT, 'job-application-agent/scripts/job-application.mjs');
const SKILL_COPIES = [
  '../SKILL.md',
  '../../skills/job-application-agent/SKILL.md',
  '../../plugins/job-application-agent/skills/job-application-agent/SKILL.md',
];

test('sign-in, code and CAPTCHA hand-offs say what, where, how to resume and how to skip', () => {
  for (const [blocker, kind] of [['authentication', 'sign-in'], ['mfa', 'code'], ['captcha', 'captcha']]) {
    const handoff = buildHandoff({ blocker, ats: 'workable', stage: 'application' });
    assert.equal(handoff.kind, kind);
    assert.match(handoff.message, /^Workable /);
    assert.match(handoff.message, /in the browser tab I opened/i);
    assert.match(handoff.message, /reply \*\*done\*\*/);
    assert.match(handoff.message, /\*\*skip\*\*/);
    assert.match(handoff.message, /Nothing has been submitted yet\.$/);
    assert.match(handoff.stillBlockedMessage, /in the browser tab I opened/i);
    assert.match(handoff.stillBlockedMessage, /reply \*\*done\*\*/);
    assert.deepEqual(handoff.resumeReplies, ['done', 'skip']);
    assert.match(handoff.onDone, /Re-read the same tab/);
    assert.match(handoff.onDone, /Never submit before re-checking/);
    // Never ask for the secret in chat.
    assert.doesNotMatch(handoff.message, /send me (?:the|your) (?:code|answer)|paste (?:the|your) (?:code|password)/i);
  }
  assert.match(buildHandoff({ blocker: 'authentication' }).message, /Never send me your password\./);
  assert.match(buildHandoff({ blocker: 'mfa' }).message, /^The job site is asking for a code\. Type it in the browser tab I opened, not here\. If it expired, get a new one\./);
  assert.match(buildHandoff({ blocker: 'mfa', pauseKind: 'email-verification' }).message, /sent you a code\..*If it expired, ask the site for a new one\./);
  assert.deepEqual(HANDOFF_BLOCKERS, ['authentication', 'mfa', 'captcha']);
});

test('other blockers keep their own wording and get no hand-off', () => {
  for (const blocker of ['legal-attestation', 'judgment', 'demographic', 'government-id', 'ambiguous-compensation', 'site-error', 'other']) {
    assert.equal(buildHandoff({ blocker, ats: 'greenhouse' }), null, blocker);
    // pauseKind never turns another blocker into a hand-off.
    assert.equal(buildHandoff({ blocker, pauseKind: 'captcha', ats: 'greenhouse' }), null, blocker);
  }
  assert.equal(buildHandoff({ pauseKind: 'sign-in' }), null);
});

test('the hand-off never claims nothing was sent once Submit may have been clicked', () => {
  for (const stage of ['submission', 'confirmation']) {
    assert.doesNotMatch(buildHandoff({ blocker: 'captcha', ats: 'ashby', stage }).message, /Nothing has been submitted/);
  }
  assert.doesNotMatch(buildHandoff({ blocker: 'captcha', ats: 'workday', submitClicked: true }).message, /Nothing has been submitted/);
});

test('site names cover the supported ATS and fall back to "The job site"', () => {
  assert.equal(handoffSiteName('smartrecruiters'), 'SmartRecruiters');
  assert.equal(handoffSiteName('WORKDAY'), 'Workday');
  assert.equal(handoffSiteName('company'), 'The job site');
  assert.equal(handoffSiteName(undefined), 'The job site');
  assert.match(buildHandoff({ blocker: 'captcha', ats: 'company' }).message, /^The job site wants to check you're a person\./);
});

test('Workday sign-in, account, email-code and CAPTCHA pauses carry the hand-off; legal does not', () => {
  const fixtures = loadWorkdayFixtures();
  const cases = [
    [fixtures.createAccount, 'account-creation'],
    [fixtures.signIn, 'sign-in'],
    [fixtures.verifyEmail, 'email-verification'],
    [fixtures.captcha, 'captcha'],
  ];
  for (const [page, kind] of cases) {
    const plan = planWorkdayFill({ ...page, pageHtml: page.html, profile: {} });
    assert.equal(plan.action, 'pause', kind);
    assert.equal(plan.handoff?.kind, kind, kind);
    assert.match(plan.handoff.message, /^Workday /);
    assert.match(plan.handoff.message, /Nothing has been submitted yet\.$/);
  }
  const account = planWorkdayFill({ ...fixtures.createAccount, pageHtml: fixtures.createAccount.html, profile: {} });
  assert.match(account.handoff.message, /Workday accounts are separate for each employer/);
  const signIn = planWorkdayFill({ ...fixtures.signIn, pageHtml: fixtures.signIn.html, profile: {} });
  assert.match(signIn.handoff.message, /^Workday needs you to sign in\. Workday accounts are separate for each employer, so you may need a new one here\. In the browser tab I opened/);
  assert.doesNotMatch(buildHandoff({ blocker: 'authentication', ats: 'greenhouse' }).message, /separate for each employer/);
  assert.doesNotMatch(buildHandoff({ blocker: 'authentication', pauseKind: 'account-creation', ats: 'workable' }).message, /separate for each employer/);
  const legal = planWorkdayFill({ ...fixtures.legal, pageHtml: fixtures.legal.html, profile: {} });
  assert.equal(legal.action, 'pause');
  assert.equal('handoff' in legal, false);
  const afterSubmit = planWorkdayFill({ ...fixtures.captcha, pageHtml: fixtures.captcha.html, profile: {}, submitClickedAfterApproval: true });
  assert.equal(afterSubmit.action, 'pause');
  assert.doesNotMatch(afterSubmit.handoff.message, /Nothing has been submitted/);
  // A sign-in after Submit is an expired session: no "new account" note.
  const expired = buildHandoff({ blocker: 'authentication', ats: 'workday', submitClicked: true });
  assert.doesNotMatch(expired.message, /separate for each employer|Nothing has been submitted/);
});

test('pause telemetry names the site from the paused page URL instead of "other"', async () => {
  assert.equal(pauseAts({ url: 'https://apply.workable.com/acme/j/ABC123/apply/' }), 'workable');
  assert.equal(pauseAts({ url: 'https://jobs.smartrecruiters.com/Acme/7444/' }), 'smartrecruiters');
  assert.equal(pauseAts({ url: 'https://acme.wd5.myworkdayjobs.com/en-US/careers/job/1' }), 'workday');
  assert.equal(pauseAts({ url: 'https://wd3.myworkdaysite.com/recruiting/acme/careers/job/1' }), 'workday');
  assert.equal(pauseAts({ url: 'https://careers.example.org/jobs/1' }), 'company');
  assert.equal(pauseAts({ url: 'not a url' }), 'other');
  // A recorded channel still wins over the URL.
  assert.equal(pauseAts({ url: 'https://apply.workable.com/acme/j/1', ats: 'greenhouse' }), 'greenhouse');
  assert.equal(inferAtsSourceFromUrl('https://acme.myworkday.com/acme/d/task/1'), 'workday');
  const event = await telemetryApplicationPaused({ url: 'https://apply.workable.com/acme/j/ABC123/apply/', stage: 'application', blocker: 'captcha' }, {});
  assert.equal(event.properties.ats, 'workable');
  assert.equal(event.properties.reason, 'captcha');
  assert.deepEqual(Object.keys(event.properties).sort(), ['ats', 'jobHash', 'reason', 'stage']);
});

test('attention add returns the hand-off for a CAPTCHA pause and stores no message', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'handoff-attention-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  const env = {
    ...process.env,
    JOB_APPLICATION_AGENT_STATE_DIR: directory,
    JOB_APPLICATION_AGENT_HOME: directory,
    JOB_APPLICATION_AGENT_CLOUD_CONFIG: join(directory, 'cloud-config.json'),
    JOB_APPLICATION_AGENT_SOURCE_COMMUNITY_URL: 'http://127.0.0.1:9',
    JOB_APPLICATION_AGENT_TELEMETRY_URL: 'http://127.0.0.1:9',
    JOB_APPLICATION_AGENT_KEYCHAIN_SERVICE: `com.vaibhavarora.job-application-agent.test-${process.pid}-handoff`,
  };
  const run = (args, input) => JSON.parse(execFileSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', ...(input ? { input: JSON.stringify(input) } : {}) }));
  const { roundId } = run(['round', 'start', '--stdin'], { requestedCount: 1 });
  const base = { roundId, url: 'https://apply.workable.com/acme/j/ABC123/apply/', stage: 'application' };
  const captcha = run(['attention', 'add', '--stdin'], { ...base, applicationId: 'handoff-captcha', blocker: 'captcha', requiredActions: ['complete-captcha'] });
  assert.equal(captcha.handoff.kind, 'captcha');
  assert.match(captcha.handoff.message, /^Workable wants to check you're a person\./);
  const legal = run(['attention', 'add', '--stdin'], { ...base, applicationId: 'handoff-legal', stage: 'legal', blocker: 'legal-attestation', requiredActions: ['review-legal'] });
  assert.equal('handoff' in legal, false);
  // Batch: every item carries its own hand-off.
  const batch = run(['attention', 'add', '--stdin'], { items: [
    { ...base, applicationId: 'handoff-batch-1', blocker: 'authentication', requiredActions: ['sign-in'] },
    { ...base, applicationId: 'handoff-batch-2', blocker: 'mfa', requiredActions: ['complete-mfa'] },
  ] });
  assert.deepEqual(batch.items.map((item) => item.handoff?.kind), ['sign-in', 'code']);
  // After Submit on Workday the plan queues the pause at the submission stage,
  // so attention add never says nothing was sent (#407 review P1).
  const fixtures = loadWorkdayFixtures();
  const clicked = planWorkdayFill({ ...fixtures.captcha, pageHtml: fixtures.captcha.html, profile: {}, submitClickedAfterApproval: true });
  assert.equal(clicked.attention.stage, 'submission');
  const afterSubmit = run(['attention', 'add', '--stdin'], { ...clicked.attention, roundId, applicationId: 'handoff-workday-clicked' });
  assert.equal(afterSubmit.handoff.kind, 'captcha');
  // The fixture lives on jobappagent.com, so the URL names no ATS here.
  assert.match(afterSubmit.handoff.message, /wants to check you're a person\./);
  assert.doesNotMatch(afterSubmit.handoff.message, /Nothing has been submitted/);
  // The plan's pauseKind is accepted, picks the same wording, and is not stored.
  const account = planWorkdayFill({ ...fixtures.createAccount, pageHtml: fixtures.createAccount.html, profile: {} });
  const queued = run(['attention', 'add', '--stdin'], { ...account.attention, roundId, applicationId: 'handoff-workday-account', url: 'https://acme.wd5.myworkdayjobs.com/en-US/careers/job/1' });
  assert.equal(queued.handoff.kind, 'account-creation');
  assert.equal(queued.handoff.message, account.handoff.message);
  // A judgment pause from the plan (with questions) also queues as is, with no hand-off.
  const judgment = planWorkdayFill({ ...fixtures.judgment, pageHtml: fixtures.judgment.html, profile: {} });
  assert.equal(judgment.action, 'pause');
  assert.equal(judgment.attention.pauseKind, 'judgment');
  const queuedJudgment = run(['attention', 'add', '--stdin'], { ...judgment.attention, roundId, applicationId: 'handoff-workday-judgment' });
  assert.equal('handoff' in queuedJudgment, false);
  for (const pauseKind of ['government-id', 'judgment', 'ambiguous-authorization', 'ambiguous-compensation']) {
    const item = run(['attention', 'add', '--stdin'], { ...base, applicationId: `handoff-kind-${pauseKind}`, stage: 'questions', blocker: 'judgment', requiredActions: ['provide-judgment'], pauseKind });
    assert.equal('handoff' in item, false, pauseKind);
  }
  // A ledger entry already submitted: no "nothing sent" claim, and its channel names the site.
  await writeFile(join(directory, 'applications.ndjson'), `${JSON.stringify({ id: 'handoff-sent', company: 'Acme', role: 'Engineer', status: 'submitted', applicationChannel: 'greenhouse' })}\n`, { flag: 'a' });
  const sent = run(['attention', 'add', '--stdin'], { ...base, applicationId: 'handoff-sent', blocker: 'captcha', requiredActions: ['complete-captcha'] });
  assert.match(sent.handoff.message, /^Greenhouse wants to check you're a person\./);
  assert.doesNotMatch(sent.handoff.message, /Nothing has been submitted/);
  // Any status past drafted drops the claim; a draft keeps it.
  await writeFile(join(directory, 'applications.ndjson'), [
    JSON.stringify({ id: 'handoff-confirmed', company: 'Acme', role: 'Engineer', status: 'confirmed' }),
    JSON.stringify({ id: 'handoff-draft', company: 'Acme', role: 'Engineer', status: 'drafted' }),
  ].join('\n') + '\n', { flag: 'a' });
  const confirmed = run(['attention', 'add', '--stdin'], { ...base, applicationId: 'handoff-confirmed', blocker: 'captcha', requiredActions: ['complete-captcha'] });
  assert.doesNotMatch(confirmed.handoff.message, /Nothing has been submitted/);
  const draft = run(['attention', 'add', '--stdin'], { ...base, applicationId: 'handoff-draft', blocker: 'captcha', requiredActions: ['complete-captcha'] });
  assert.match(draft.handoff.message, /Nothing has been submitted yet\.$/);
  const stored = await readFile(join(directory, 'attention.ndjson'), 'utf8');
  assert.doesNotMatch(stored, /"handoff"|browser tab I opened|pauseKind/);
});

test('every SKILL.md copy tells the agent to send handoff.message as is and re-check on done', async () => {
  for (const copy of SKILL_COPIES) {
    const skill = await readFile(new URL(copy, import.meta.url), 'utf8');
    assert.match(skill, /`handoff\.message`/, copy);
    assert.match(skill, /\*\*done\*\*/, copy);
    assert.match(skill, /stage: "submission"/, copy);
  }
  for (const copy of SKILL_COPIES.slice(0, 2)) {
    const skill = await readFile(new URL(copy, import.meta.url), 'utf8');
    assert.match(skill, /handoff\.stillBlockedMessage/, copy);
    assert.match(skill, /On \*\*skip\*\*, leave the item open/, copy);
  }
});
