// #405: the round-end outcome check-in and the one-step close for applications with no reply
// after 21 days. Both are local: outcome_recorded and every other event are unchanged.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CHECK_IN_ANSWERS,
  MAX_LISTED_FOLLOW_UPS,
  NO_REPLY_DAYS,
  dueFollowUps,
  formatFollowUps,
  outcomeCheckIn,
  readOutcomeCheckIn,
  staleApplications,
} from '../scripts/follow-ups.mjs';
import { asLegacyRound } from './support/legacy-round.mjs';

const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
const DAY = 86_400_000;
const NOW = new Date('2026-12-01T12:00:00.000Z');
const ago = (ms) => new Date(NOW.getTime() - ms).toISOString();

let next = 0;
function entry(overrides = {}) {
  next += 1;
  return {
    id: `app-${next}`, company: `Company ${next}`, role: 'Engineer', url: `https://jobs.example.com/${next}`,
    source: 'company', score: 90, status: 'submitted', submittedAt: ago(10 * DAY), approval: 'APPROVE SUBMIT', answers: {},
    ...overrides,
  };
}
const checkIn = (applications, extra = {}) => outcomeCheckIn({ applications, now: NOW, plat: 'linux', ...extra });

test('the check-in is null when nothing is due', () => {
  assert.equal(checkIn([]), null);
  assert.equal(checkIn([entry({ submittedAt: ago(6 * DAY) })]), null);
  const answered = entry();
  assert.equal(checkIn([answered], { outcomes: [{ id: answered.id, status: 'rejected' }] }), null);
});

test('one question, with the exact command for each answer and skip recording nothing', () => {
  const app = entry({ id: 'acme-1', company: 'Acme' });
  const result = checkIn([app]);
  assert.equal(result.question, 'Any news on this application? Say interview, rejected, no reply (close it), or skip (still waiting).');
  assert.deepEqual(result.answers, CHECK_IN_ANSWERS);
  assert.deepEqual(CHECK_IN_ANSWERS, ['interview', 'rejected', 'no-reply', 'skip']);
  assert.equal(result.dueCount, 1);
  assert.equal(result.remaining, 0);
  assert.deepEqual(result.items, [{
    id: 'acme-1', company: 'Acme', role: 'Engineer', daysWaiting: 10, stale: false,
    record: {
      interview: 'node scripts/job-application.mjs ledger outcome acme-1 --status interview',
      rejected: 'node scripts/job-application.mjs ledger outcome acme-1 --status rejected',
      'no-reply': 'node scripts/job-application.mjs ledger outcome acme-1 --status no-reply',
    },
  }]);
  assert.equal(Object.hasOwn(result, 'staleCount'), false);
  assert.equal(Object.hasOwn(result, 'closeStale'), false);
  assert.match(result.instruction, /one question/);
  assert.match(result.instruction, /skip records nothing/);
  assert.match(result.instruction, /In an unattended run, do not ask/);
  assert.doesNotMatch(result.instruction, /closeStale once/);
});

test('the check-in lists the longest waits first, caps the list, and offers the one-step close only for 21+ days', () => {
  const apps = Array.from({ length: MAX_LISTED_FOLLOW_UPS + 2 }, (_, index) => entry({ id: `n-${index}`, submittedAt: ago((17 + index) * DAY) }));
  const result = checkIn(apps);
  assert.equal(result.question, 'Any news on these applications? For each: interview, rejected, no reply (close it), or skip (still waiting).');
  assert.equal(result.dueCount, MAX_LISTED_FOLLOW_UPS + 2);
  assert.equal(result.items.length, MAX_LISTED_FOLLOW_UPS);
  assert.equal(result.remaining, 2);
  assert.deepEqual(result.items.map((item) => item.daysWaiting), [23, 22, 21, 20, 19]);
  assert.deepEqual(result.items.map((item) => item.stale), [true, true, true, false, false]);
  assert.equal(result.staleCount, 3);
  assert.equal(result.closeStale, 'node scripts/job-application.mjs ledger close-stale');
  assert.match(result.instruction, /none of the 3 sent 21\+ days ago got a reply, run closeStale once/);
  assert.match(result.instruction, /never run closeStale without their say-so/);
  assert.match(result.instruction, /If they skip \(still waiting\) any of those, do not run closeStale/);
});

test('job text cannot inject shell code into a check-in command, and an unprintable target falls back to --stdin', () => {
  const hostile = checkIn([entry({ id: "x'; rm -rf ~ #", company: 'Acme\u001b[31m\nEvil' })]).items[0];
  assert.equal(hostile.company, 'AcmeEvil');
  assert.equal(hostile.record.interview, "node scripts/job-application.mjs ledger outcome 'x'\\''; rm -rf ~ #' --status interview");
  const blank = checkIn([entry({ id: '--x', url: '' })]).items[0];
  assert.equal(Object.hasOwn(blank, 'record'), false);
  assert.equal(blank.recordWith, 'node scripts/job-application.mjs ledger outcome --stdin');
});

test('stale means exactly 21 full days with no outcome, and duplicates, skips and failed sends are excluded as for nudges', () => {
  const edge = entry({ submittedAt: ago(NO_REPLY_DAYS * DAY - 1) });
  const exact = entry({ submittedAt: ago(NO_REPLY_DAYS * DAY) });
  const older = entry({ submittedAt: ago(40 * DAY) });
  const answered = entry({ submittedAt: ago(40 * DAY) });
  const drafted = entry({ submittedAt: ago(40 * DAY), status: 'drafted' });
  const stale = staleApplications({ applications: [edge, exact, older, answered, drafted], outcomes: [{ id: answered.id, status: 'closed' }], now: NOW });
  assert.deepEqual(stale.map((item) => item.entry.id), [older.id, exact.id]);
  assert.deepEqual(stale.map((item) => item.daysWaiting), [40, 21]);
});

test('the nudge offers the one-step close only when something waited 21+ days', () => {
  const fresh = dueFollowUps({ applications: [entry({ submittedAt: ago(20 * DAY) })], now: NOW });
  assert.equal(Object.hasOwn(fresh, 'staleCount'), false);
  assert.doesNotMatch(formatFollowUps(fresh), /close-stale/);
  assert.doesNotMatch(fresh.instruction, /closeStale/);
  const one = dueFollowUps({ applications: [entry({ submittedAt: ago(21 * DAY) })], now: NOW });
  assert.equal(one.staleCount, 1);
  assert.equal(one.closeStale, 'node scripts/job-application.mjs ledger close-stale');
  assert.match(one.instruction, /Run closeStale only if they say none of the 1 sent 21\+ days ago got a reply\. If they are still waiting on any of those, do not run closeStale: run the no-reply command for each one they want closed\. Never guess an outcome and never send a message for them\.$/);
  const lines = formatFollowUps(one).split('\n');
  assert.equal(lines.at(-2), '1 of these was sent 21+ days ago. If it got no reply, close it in one step: node scripts/job-application.mjs ledger close-stale');
  const two = dueFollowUps({ applications: [entry({ submittedAt: ago(30 * DAY) }), entry({ submittedAt: ago(25 * DAY) })], now: NOW, cli: 'node /x/cli.mjs' });
  assert.doesNotMatch(two.instruction, /not listed here/);
  const many = dueFollowUps({ applications: Array.from({ length: MAX_LISTED_FOLLOW_UPS + 2 }, (_, index) => entry({ submittedAt: ago((30 + index) * DAY) })), now: NOW });
  assert.equal(many.staleCount, MAX_LISTED_FOLLOW_UPS + 2);
  assert.match(many.instruction, /; first tell them it also closes 2 not listed here\. /);
  assert.match(formatFollowUps(two), /\n2 of these were sent 21\+ days ago\. If none got a reply, close them in one step: node \/x\/cli\.mjs ledger close-stale\n/);
});

test('a printed CLI that may predate close-stale is not offered it', () => {
  const old = dueFollowUps({ applications: [entry({ submittedAt: ago(30 * DAY) })], now: NOW, offerCloseStale: false });
  assert.equal(old.dueCount, 1);
  assert.equal(Object.hasOwn(old, 'staleCount'), false);
  assert.equal(Object.hasOwn(old, 'closeStale'), false);
  assert.doesNotMatch(old.instruction, /closeStale/);
  assert.doesNotMatch(formatFollowUps(old), /close-stale/);
});

test('a row without an id is never counted or closed as stale', () => {
  const noId = entry({ id: undefined, submittedAt: ago(30 * DAY) });
  const emptyId = entry({ id: '', submittedAt: ago(30 * DAY) });
  const real = entry({ submittedAt: ago(30 * DAY) });
  assert.deepEqual(staleApplications({ applications: [noId, emptyId, real], now: NOW }).map((item) => item.entry.id), [real.id]);
  assert.equal(checkIn([noId, emptyId, real]).staleCount, 1);
  assert.equal(Object.hasOwn(checkIn([noId]), 'staleCount'), false);
  assert.deepEqual(Object.fromEntries(checkIn([noId, real]).items.map((item) => [item.id, item.stale])), { '': false, [real.id]: true });
  const nudge = dueFollowUps({ applications: [noId, emptyId, real], now: NOW });
  assert.equal(nudge.dueCount, 3);
  assert.equal(nudge.staleCount, 1, 'the nudge offers to close only what close-stale will close');
  assert.equal(Object.hasOwn(dueFollowUps({ applications: [noId], now: NOW }), 'closeStale'), false);
});

test('the unlisted count is exactly what close-stale closes beyond the list, even with id-less rows listed', () => {
  const listed = Array.from({ length: MAX_LISTED_FOLLOW_UPS }, (_, index) => entry({ id: index % 2 ? `l-${index}` : undefined, submittedAt: ago((60 - index) * DAY) }));
  const beyond = [entry({ submittedAt: ago(30 * DAY) }), entry({ id: undefined, submittedAt: ago(29 * DAY) }), entry({ submittedAt: ago(28 * DAY) })];
  const result = checkIn([...listed, ...beyond]);
  const closable = staleApplications({ applications: [...listed, ...beyond], now: NOW }).length;
  assert.equal(result.staleCount, closable);
  assert.equal(result.items.filter((item) => item.stale).length + 2, closable);
  assert.match(result.instruction, /it also closes 2 not listed here/);
});

test('when the one-step close also covers unlisted applications, the agent must say so first', () => {
  const fresh = Array.from({ length: MAX_LISTED_FOLLOW_UPS }, (_, index) => entry({ submittedAt: ago((60 - index) * DAY), id: `long-${index}` }));
  const extra = [entry({ submittedAt: ago(22 * DAY) }), entry({ submittedAt: ago(21 * DAY) })];
  const result = checkIn([...fresh, ...extra]);
  assert.equal(result.items.length, MAX_LISTED_FOLLOW_UPS);
  assert.equal(result.staleCount, MAX_LISTED_FOLLOW_UPS + 2);
  assert.match(result.instruction, /; first tell them it also closes 2 not listed here\. /);
  assert.doesNotMatch(checkIn(fresh).instruction, /not listed here/);
});

test('on Windows the check-in commands are quoted for cmd and PowerShell, not sh', () => {
  const item = checkIn([entry({ id: 'acme 1' })], { plat: 'win32' }).items[0];
  assert.match(item.record.interview, /ledger outcome "acme 1" --status interview$/);
});

async function stateFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'outcome-check-in-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
const ndjson = (rows) => `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;

test('reading the check-in never throws: missing files are empty and a broken file gives null', async (t) => {
  const directory = await stateFixture(t);
  assert.equal(await readOutcomeCheckIn({ dir: directory, now: NOW }), null);
  await writeFile(join(directory, 'applications.ndjson'), ndjson([entry()]));
  assert.equal((await readOutcomeCheckIn({ dir: directory, now: NOW })).dueCount, 1);
  await writeFile(join(directory, 'outcomes.ndjson'), '{"id":"broken\n');
  assert.equal(await readOutcomeCheckIn({ dir: directory, now: NOW }), null);
});

test('round complete asks once about due applications, and ledger close-stale closes the 21+ day ones locally in one step', async (t) => {
  const directory = await stateFixture(t);
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({
    version: 1, enabled: true, disclosed: true, graceConsumed: true, installationEventPending: false, contactEnabled: false, contactDisclosed: true,
  }));
  const daysAgo = (days) => new Date(Date.now() - days * DAY).toISOString();
  const earlier = (id, company, days) => entry({ id, company, url: `https://jobs.example.com/${id}`, submittedAt: daysAgo(days) });
  await writeFile(join(directory, 'applications.ndjson'), ndjson([earlier('stale-1', 'Zyxcorp', 30), earlier('due-1', 'Qwvlabs', 10), earlier('fresh-1', 'Jklmno', 3)]));
  const env = {
    ...process.env,
    JOB_APPLICATION_AGENT_STATE_DIR: directory,
    JOB_APPLICATION_AGENT_HOME: join(directory, 'home'),
    JOB_APPLICATION_AGENT_NO_UPDATE_CHECK: '1',
    JOB_APPLICATION_AGENT_CLOUD_CONFIG: join(directory, 'absent-cloud.json'),
    JOB_APPLICATION_AGENT_SOURCE_COMMUNITY_URL: 'http://127.0.0.1:9',
    JOB_APPLICATION_AGENT_KEYCHAIN_SERVICE: `com.vaibhavarora.job-application-agent.test-${process.pid}-check-in`,
  };
  const run = (args, input) => {
    const result = spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8', input: input === undefined ? '' : JSON.stringify(input) });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  const { roundId } = run(['round', 'start', '--stdin'], { requestedCount: 1 });
  await asLegacyRound(directory, roundId);
  run(['round', 'lead', '--stdin'], {
    id: 'lead-1', roundId, sourceId: 'indeed', company: 'Example', role: 'Senior Engineer', url: 'https://example.test/jobs/1',
    disposition: 'qualified', evidence: 'Meets the evidenced target requirements.', applicationId: 'round-app', observedAt: new Date().toISOString(),
  });
  for (const sourceId of ['indeed', 'linkedin-jobs-feed', 'hacker-news-who-is-hiring']) run(['round', 'source', '--stdin'], { roundId, sourceId, status: 'searched', evidence: 'Actual synthetic search' });
  run(['ledger', 'add', '--stdin'], {
    id: 'round-app', company: 'Example', role: 'Senior Engineer', url: 'https://example.test/jobs/1', source: 'email', discoverySourceId: 'indeed',
    score: 90, status: 'submitted', submittedAt: new Date().toISOString(), approval: 'APPROVE SUBMIT', roundId, answers: {},
    telemetry: { durationBucket: '2-5m', fieldsFilled: 6, resumeUploaded: true },
  });

  const completion = { roundId, concentrationReason: 'stronger-fit', concentrationEvidence: 'Only this source had a qualified role.' };
  const completed = run(['round', 'complete', '--stdin'], completion);
  assert.equal(completed.completionRecorded, true);
  const { outcomeCheckIn: asked } = completed;
  assert.deepEqual(asked.items.map((item) => [item.id, item.stale]), [['stale-1', true], ['due-1', false]]);
  assert.equal(asked.staleCount, 1);
  assert.match(asked.closeStale, /ledger close-stale$/);
  // Asked once: a repeated completion records nothing and does not ask again.
  const repeated = run(['round', 'complete', '--stdin'], completion);
  assert.equal(repeated.completionRecorded, false);
  assert.equal(Object.hasOwn(repeated, 'outcomeCheckIn'), false);

  const queue = () => readFile(join(directory, 'telemetry-queue.ndjson'), 'utf8').catch(() => '');
  const queuedAfterRound = await queue();
  assert.match(queuedAfterRound, /round_completed/);
  for (const text of ['Zyxcorp', 'Qwvlabs', 'stale-1', 'due-1', 'outcomeCheckIn', 'close-stale']) assert.equal(queuedAfterRound.includes(text), false, text);

  // An interview answer runs the printed command exactly; it emits the existing outcome_recorded event.
  const answer = asked.items[1].record.interview;
  assert.equal(answer, 'node scripts/job-application.mjs ledger outcome due-1 --status interview');
  assert.equal(run(answer.split(' ').slice(2)).recorded, true);
  assert.equal((await queue()).match(/"outcome_recorded"/g)?.length, 1);

  const closed = run(['ledger', 'close-stale']);
  assert.equal(closed.closedCount, 1);
  assert.deepEqual(closed.closed.map((item) => [item.id, item.company, item.daysWaiting]), [['stale-1', 'Zyxcorp', 30]]);
  const rows = (await readFile(join(directory, 'outcomes.ndjson'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const closeRow = rows.find((row) => row.id === 'stale-1');
  assert.deepEqual(closeRow, { id: 'stale-1', status: 'closed', occurredAt: closed.occurredAt, reasons: [{ category: 'closed-stale', evidence: 'inferred' }] });
  assert.equal(run(['ledger', 'list', '--json']).entries.find((row) => row.id === 'stale-1').status, 'closed');

  // Idempotent, and closing sends nothing: outcome_recorded stays at the one interview.
  const again = run(['ledger', 'close-stale']);
  assert.equal(again.closedCount, 0);
  assert.match(again.message, /^Nothing to close\. No application sent 21\+ days ago is missing an outcome\.$/);
  const queued = await queue();
  assert.equal(queued.match(/"outcome_recorded"/g)?.length, 1);
  for (const text of ['Zyxcorp', 'stale-1', 'closed-stale']) assert.equal(queued.includes(text), false, text);
  assert.equal(run(['ledger', 'review']).followUps.dueCount, 0);
});

test('ledger close-stale fails closed and writes nothing when the skip list cannot be read', async (t) => {
  const directory = await stateFixture(t);
  await writeFile(join(directory, 'applications.ndjson'), ndjson([entry({ id: 'stale-2', submittedAt: new Date(Date.now() - 30 * DAY).toISOString() })]));
  const env = {
    ...process.env,
    JOB_APPLICATION_AGENT_STATE_DIR: directory,
    JOB_APPLICATION_AGENT_HOME: join(directory, 'home'),
    JOB_APPLICATION_AGENT_NO_UPDATE_CHECK: '1',
    JOB_APPLICATION_AGENT_CLOUD_CONFIG: join(directory, 'absent-cloud.json'),
    JOB_APPLICATION_AGENT_TELEMETRY: '0',
  };
  // Unparseable, and valid JSON of the wrong shape, which must not read as "no skips".
  for (const broken of ['{"broken', '"x"', '[]', '{"jobs":[]}']) {
    await writeFile(join(directory, 'assessment-skips.json'), broken);
    const result = spawnSync(process.execPath, [script, 'ledger', 'close-stale'], { env, encoding: 'utf8', input: '' });
    assert.notEqual(result.status, 0, broken);
    assert.equal(await readFile(join(directory, 'outcomes.ndjson'), 'utf8').catch(() => ''), '', broken);
  }
});

test('ledger review lists due follow-ups but does not offer close-stale while the skip list is unreadable; an empty one is no skips', async (t) => {
  const directory = await stateFixture(t);
  await writeFile(join(directory, 'applications.ndjson'), ndjson([entry({ id: 'stale-3', submittedAt: new Date(Date.now() - 30 * DAY).toISOString() })]));
  await writeFile(join(directory, 'assessment-skips.json'), '{"broken');
  const env = {
    ...process.env,
    JOB_APPLICATION_AGENT_STATE_DIR: directory,
    JOB_APPLICATION_AGENT_HOME: join(directory, 'home'),
    JOB_APPLICATION_AGENT_NO_UPDATE_CHECK: '1',
    JOB_APPLICATION_AGENT_CLOUD_CONFIG: join(directory, 'absent-cloud.json'),
    JOB_APPLICATION_AGENT_TELEMETRY: '0',
  };
  const run = (args) => spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8', input: '' });
  const broken = JSON.parse(run(['ledger', 'review']).stdout).followUps;
  assert.equal(broken.dueCount, 1);
  assert.equal(Object.hasOwn(broken, 'closeStale'), false);
  await writeFile(join(directory, 'assessment-skips.json'), '');
  assert.equal(JSON.parse(run(['ledger', 'review']).stdout).followUps.staleCount, 1);
  const closed = run(['ledger', 'close-stale']);
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(JSON.parse(closed.stdout).closedCount, 1);
});
