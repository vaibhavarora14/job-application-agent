import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { assessmentJobKey } from '../scripts/assessment-guard.mjs';
import {
  MAX_LISTED_FOLLOW_UPS,
  dueFollowUps,
  formatFollowUps,
  instantMs,
  outcomeCommand,
  readDueFollowUps,
  shellArgument,
} from '../scripts/follow-ups.mjs';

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
const due = (applications, extra = {}) => dueFollowUps({ applications, now: NOW, ...extra });
const dueIds = (applications, extra) => due(applications, extra).items.map((item) => item.id);

test('an application is due at exactly 7 full days, not a millisecond before', () => {
  const early = entry({ submittedAt: ago(7 * DAY - 1) });
  const exact = entry({ submittedAt: ago(7 * DAY) });
  const future = entry({ submittedAt: ago(-DAY) });
  const result = due([early, exact, future]);
  assert.deepEqual(result.items.map((item) => item.id), [exact.id]);
  assert.equal(result.items[0].daysWaiting, 7);
});

test('due dates compare instants: an offset is honored and a zone-less time is UTC in every host zone', () => {
  // 2026-11-24T20:00+08:00 is 12:00Z, exactly 7 days before NOW; -08:00 is 16 hours later.
  assert.equal(due([entry({ submittedAt: '2026-11-24T20:00:00+08:00' })]).dueCount, 1);
  assert.equal(due([entry({ submittedAt: '2026-11-24T20:00:00-08:00' })]).dueCount, 0);
  assert.equal(instantMs('2026-11-24T12:00:00'), Date.UTC(2026, 10, 24, 12));
  assert.equal(instantMs('2026-11-24 12:00'), Date.UTC(2026, 10, 24, 12));
  assert.equal(instantMs('2026-11-24'), Date.UTC(2026, 10, 24));
  const probe = `
    import { dueFollowUps } from ${JSON.stringify(new URL('../scripts/follow-ups.mjs', import.meta.url).href)};
    const app = (id, submittedAt) => ({ id, company: id, role: 'Engineer', url: 'https://jobs.example.com/' + id, status: 'submitted', submittedAt });
    const result = dueFollowUps({ now: new Date(${JSON.stringify(NOW.toISOString())}), applications: [
      app('on', '2026-11-24T12:00:00'), app('off', '2026-11-24T12:00:01'), app('dst', '2026-10-25T01:30:00'),
    ] });
    process.stdout.write(JSON.stringify(result.items.map((item) => [item.id, item.daysWaiting, item.submittedAt])));
  `;
  const outputs = ['UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Europe/London', 'Asia/Kolkata'].map((TZ) => {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', env: { ...process.env, TZ } });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  });
  assert.equal(new Set(outputs).size, 1);
  assert.deepEqual(JSON.parse(outputs[0]).map(([id, days]) => [id, days]), [['dst', 37], ['on', 7]]);
});

test('applications with any outcome, withdrawn, skipped or otherwise not awaiting a reply are excluded', () => {
  for (const status of ['interview', 'rejected', 'offer', 'withdrawn', 'response', 'closed']) {
    const app = entry();
    assert.equal(due([app], { outcomes: [{ id: app.id, status, occurredAt: ago(DAY) }] }).dueCount, 0, status);
    assert.equal(due([entry({ status })]).dueCount, 0, `legacy row ${status}`);
  }
  assert.equal(due([entry({ status: 'drafted' }), entry({ status: 'skipped' })]).dueCount, 0);
  assert.equal(due([entry({ submittedAt: 'not a date' }), entry({ submittedAt: undefined }), null, 'row']).dueCount, 0);
  assert.equal(due([entry({ url: 'https://jobappagent.com/fixtures/greenhouse/' })]).dueCount, 0);

  const other = entry();
  assert.deepEqual(dueIds([other], { outcomes: [{ id: 'someone-else', status: 'rejected' }] }), [other.id]);
});

test('jobs score skipped or excluded are not nudged; a blocked score is not a skip', () => {
  const app = entry();
  const skips = (decision, job) => ({ version: 1, jobs: { [assessmentJobKey(job)]: { decision, at: ago(9 * DAY) } } });
  assert.equal(due([app], { skips: skips('skip', { url: app.url }) }).dueCount, 0);
  assert.equal(due([app], { skips: skips('exclude', { company: app.company, title: app.role }) }).dueCount, 0);
  assert.equal(due([app], { skips: skips('blocked', { url: app.url }) }).dueCount, 1);
  assert.equal(due([app], { skips: { jobs: [] } }).dueCount, 1);
});

test('duplicate rows are one application: an outcome on either clears it and the latest send starts the clock', () => {
  const first = entry({ id: 'first', company: 'Dup', submittedAt: ago(30 * DAY) });
  const second = entry({ id: 'second', company: 'Dup', submittedAt: ago(9 * DAY) });
  const result = due([first, second]);
  assert.equal(result.dueCount, 1);
  assert.equal(result.items[0].id, 'second');
  assert.equal(result.items[0].daysWaiting, 9);
  assert.equal(due([first, second], { outcomes: [{ id: 'first', status: 'rejected' }] }).dueCount, 0);
  assert.equal(due([first, { ...second, submittedAt: ago(2 * DAY) }]).dueCount, 0);
});

test('a failed delivery is not nudged and a retried one counts from the retry', () => {
  const app = entry({ source: 'email', applicationChannel: 'email' });
  const failed = {
    version: 1, id: 'delivery-1', applicationId: app.id, attemptId: `initial:${app.id}`, type: 'delivery-failed',
    occurredAt: ago(9 * DAY), evidenceType: 'final-delivery-failure', evidence: 'bounce',
  };
  const retry = (occurredAt) => ({
    version: 1, id: 'delivery-2', applicationId: app.id, attemptId: 'retry-1', type: 'retry-confirmed', channel: 'browser',
    url: app.url, occurredAt, channelVerifiedAt: occurredAt, approval: 'APPROVE SUBMIT', evidenceType: 'browser-confirmation', evidence: 'sent',
  });
  assert.equal(due([app]).dueCount, 1);
  assert.equal(due([app], { deliveryEvents: [failed] }).dueCount, 0);
  assert.equal(due([app], { deliveryEvents: [failed, retry(ago(2 * DAY))] }).dueCount, 0);
  assert.equal(due([app], { deliveryEvents: [failed, retry(ago(8 * DAY))] }).items[0].daysWaiting, 8);
});

test('output lists the longest waits first, caps the list, and counts the rest', () => {
  const apps = Array.from({ length: MAX_LISTED_FOLLOW_UPS + 3 }, (_, index) => entry({ id: `n-${index}`, submittedAt: ago((8 + index) * DAY) }));
  const result = due(apps);
  assert.equal(result.dueCount, MAX_LISTED_FOLLOW_UPS + 3);
  assert.equal(result.items.length, MAX_LISTED_FOLLOW_UPS);
  assert.equal(result.remaining, 3);
  assert.deepEqual(result.items.map((item) => item.daysWaiting), [15, 14, 13, 12, 11]);
  const lines = formatFollowUps(result).split('\n');
  assert.equal(lines.length, MAX_LISTED_FOLLOW_UPS + 3);
  assert.equal(lines[0], '8 applications sent 7+ days ago have no recorded outcome.');
  assert.match(lines[1], /^- Company \d+, Engineer \(15 days\): suggest one short follow-up, or record: node scripts\/job-application\.mjs ledger outcome n-7 --status no-reply$/);
  assert.equal(lines.at(-2), '+3 more.');
  assert.match(lines.at(-1), /Never guess an outcome and never send a message/);
});

test('output is singular for one, drops the follow-up suggestion after 21 days, and is empty when nothing is due', () => {
  const one = due([entry({ id: 'old', company: 'Acme', submittedAt: ago(21 * DAY) })]);
  assert.match(formatFollowUps(one), /^1 application sent 7\+ days ago has no recorded outcome\.\n- Acme, Engineer \(21 days\): record: node /);
  assert.doesNotMatch(formatFollowUps(one), /more\./);
  assert.deepEqual(due([]), { dueCount: 0, items: [], remaining: 0 });
  assert.equal(formatFollowUps(due([])), '');
  assert.equal(formatFollowUps(null), '');
});

test('job text cannot inject terminal controls or shell code into the printed command', () => {
  const hostile = entry({ id: "x'; rm -rf ~ #", company: 'Acme\u001b[31m\nEvil', role: 'R'.repeat(200) });
  const item = due([hostile], { plat: 'linux' }).items[0];
  assert.equal(item.company, 'AcmeEvil');
  assert.equal(item.role.length, 60);
  assert.match(item.nextStep, /ledger outcome 'x'\\''; rm -rf ~ #' --status no-reply$/);
  assert.equal(shellArgument('a-b.c_1', 'linux'), 'a-b.c_1');
  assert.equal(shellArgument('$(id)', 'linux'), "'$(id)'");
  assert.equal(shellArgument('C:\\Users\\A B\\x.mjs', 'win32'), '"C:\\Users\\A B\\x.mjs"');
  // Windows: double quotes only when cmd.exe and PowerShell both read the text literally.
  assert.equal(shellArgument('$(id)', 'win32'), null);
  assert.equal(shellArgument('a&b$c', 'win32'), null);
  assert.equal(shellArgument('50%', 'win32'), null);
  assert.equal(shellArgument("it's", 'win32'), null);
  assert.equal(shellArgument('a & b', 'win32'), '"a & b"');
  // Ids the CLI would read as a flag, help, or JSON fall back to the URL, then to --stdin.
  for (const id of ['--status', '-', 'help', '{"a":1}', 'bad\u0007id', '']) {
    assert.match(outcomeCommand(entry({ id, url: 'https://jobs.example.com/a' }), { plat: 'linux' }), /ledger outcome 'https:|ledger outcome https:/, id);
  }
  assert.equal(outcomeCommand({ id: '--x', url: undefined }), null);
  // A URL-shaped id would be read as a job URL by ledger outcome, so the entry's own URL is used.
  assert.equal(
    outcomeCommand(entry({ id: 'https://ids.example.com/app-1', url: 'https://jobs.example.com/a' }), { plat: 'linux' }),
    'node scripts/job-application.mjs ledger outcome https://jobs.example.com/a --status no-reply',
  );
  assert.equal(outcomeCommand({ id: 'https://ids.example.com/app-1', url: undefined }, { plat: 'linux' }), null);
  // Windows: an id no shell quoting covers falls back to the URL, then to --stdin; never single quotes.
  assert.equal(
    outcomeCommand(entry({ id: 'a&b$c', url: 'https://jobs.example.com/a' }), { plat: 'win32' }),
    'node scripts/job-application.mjs ledger outcome https://jobs.example.com/a --status no-reply',
  );
  assert.equal(outcomeCommand(entry({ id: 'a&b$c', url: 'https://jobs.example.com/a?x=50%25' }), { plat: 'win32' }), null);
  assert.match(due([entry({ id: '--x', url: '' })]).items[0].nextStep, /ledger outcome --stdin$/);
});

async function stateFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'follow-ups-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const ndjson = (rows) => `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;

test('reading state is null when nothing is due, when files are missing, and when a file is unreadable', async (t) => {
  const directory = await stateFixture(t);
  assert.equal(await readDueFollowUps({ dir: directory, now: NOW }), null);
  const app = entry();
  await writeFile(join(directory, 'applications.ndjson'), ndjson([app]));
  assert.equal((await readDueFollowUps({ dir: directory, now: NOW })).dueCount, 1);
  await writeFile(join(directory, 'outcomes.ndjson'), '{"id":"broken\n');
  assert.equal(await readDueFollowUps({ dir: directory, now: NOW }), null);
  await writeFile(join(directory, 'outcomes.ndjson'), ndjson([{ id: app.id, status: 'response' }]));
  assert.equal(await readDueFollowUps({ dir: directory, now: NOW }), null);
});

test('ledger review and updates check list due follow-ups offline, and the printed command clears one', async (t) => {
  const directory = await stateFixture(t);
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({
    version: 1, enabled: true, disclosed: true, graceConsumed: true, installationEventPending: false, contactEnabled: false, contactDisclosed: true,
  }));
  const old = (id, company, days) => entry({ id, company, url: `https://jobs.example.com/${id}`, submittedAt: new Date(Date.now() - days * DAY).toISOString() });
  await writeFile(join(directory, 'applications.ndjson'), ndjson([old('due-1', 'Acme', 9), old('due-2', 'Globex', 8), old('fresh', 'Initech', 6)]));
  const run = (args) => spawnSync(process.execPath, args, {
    encoding: 'utf8',
    input: '',
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      ...process.env,
      JOB_APPLICATION_AGENT_STATE_DIR: directory,
      JOB_APPLICATION_AGENT_HOME: join(directory, 'home'),
      JOB_APPLICATION_AGENT_NO_UPDATE_CHECK: '1',
      JOB_APPLICATION_AGENT_CLOUD_CONFIG: join(directory, 'absent-cloud.json'),
      JOB_APPLICATION_AGENT_SOURCE_COMMUNITY_URL: 'http://127.0.0.1:9',
      JOB_APPLICATION_AGENT_KEYCHAIN_SERVICE: `com.vaibhavarora.job-application-agent.test-${process.pid}-follow-ups`,
    },
  });
  const json = (args) => {
    const result = run([script, ...args]);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  const before = await readdir(directory);
  const check = json(['updates', 'check']);
  assert.equal(check.checked, false);
  assert.deepEqual(check.followUps.items.map((item) => item.id), ['due-1', 'due-2']);
  assert.deepEqual(await readdir(directory), before, 'updates check writes nothing for follow-ups');

  const review = json(['ledger', 'review']);
  assert.deepEqual(review.followUps, check.followUps);
  const queued = await readFile(join(directory, 'telemetry-queue.ndjson'), 'utf8').catch(() => '');
  assert.match(queued, /review_generated/);
  for (const text of ['Acme', 'Globex', 'due-1', 'followUps', 'no-reply']) assert.equal(queued.includes(text), false, text);

  // The command is runnable exactly as printed, from the skill directory.
  const command = review.followUps.items[0].nextStep.split('record: ')[1];
  assert.equal(command, 'node scripts/job-application.mjs ledger outcome due-1 --status no-reply');
  const recorded = run(command.split(' ').slice(1));
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.deepEqual(json(['ledger', 'review']).followUps.items.map((item) => item.id), ['due-2']);
  json(['ledger', 'outcome', 'due-2', '--status', 'rejected']);
  assert.deepEqual(json(['ledger', 'review']).followUps, { dueCount: 0, items: [], remaining: 0 });
  assert.equal(Object.hasOwn(json(['updates', 'check']), 'followUps'), false);
});
