import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FIRST_RUN_QUERY, MIN_INSTALLS_FOR_ALERT, SITE_QUERY, firstRunFunnel, isTestInstall, main, reportBody, runQuery, siteSuccess, versionAtLeast } from '../funnel-report.mjs';
import { setGhRunner } from '../lib/alert.mjs';

const install = (id, steps = {}, extra = {}) => ({ distinct_id: id, skillVersion: '3.8.21', installSource: 'npx-latest', installed: 1, ranCommand: 0, profile: 0, assessed: 0, submitted: 0, ...steps, ...extra });
const firstRun = [
  install('real-aaaaaaaa-1', { ranCommand: 3, profile: 1, assessed: 2, submitted: 1 }),
  install('real-bbbbbbbb-2', { ranCommand: 1, profile: 1 }),
  install('real-cccccccc-3', { ranCommand: 2 }),
  install('real-dddddddd-4'),
  install('internal-qa-5', { ranCommand: 1, profile: 1, assessed: 1, submitted: 1 }),
  install('real-eeeeeeee-6', { ranCommand: 1 }, { installSource: 'npx-test' }),
  { distinct_id: 'real-ffffffff-7', installed: 0, ranCommand: 4 },
];
const row = (event, ats, n, extra = {}) => ({ distinct_id: 'real-aaaaaaaa-1', event, ats, skillVersion: '3.8.21', installSource: 'npx-latest', startTrigger: null, entryOrigin: null, reason: null, errorCode: null, testDomain: 0, n, ...extra });
const sites = [
  row('application_started', 'ashby', 20, { startTrigger: 'form' }),
  row('application_submitted', 'ashby', 18),
  row('application_started', 'workday', 4, { startTrigger: 'form' }),
  row('application_started', 'workday', 4, { startTrigger: 'form', distinct_id: 'real-bbbbbbbb-2' }),
  row('application_started', 'workday', 4, { startTrigger: 'form', distinct_id: 'real-cccccccc-3' }),
  row('application_submitted', 'workday', 3),
  row('application_submitted', 'workday', 2, { entryOrigin: 'logged' }),
  row('application_paused', 'workday', 4, { reason: 'captcha' }),
  row('application_paused', 'workday', 1, { reason: 'login' }),
  row('skill_error', 'workday', 2, { errorCode: 'upload_failed' }),
  row('skill_error', null, 50, { errorCode: 'invalid_input' }),
  row('application_started', 'greenhouse', 40), // pre-3.8.19 start without startTrigger
  row('application_started', 'lever', 30, { skillVersion: '3.8.18', startTrigger: 'form' }),
  row('application_submitted', 'lever', 30, { skillVersion: '3.8.18' }),
  row('application_started', 'ashby', 9, { startTrigger: 'form', distinct_id: 'fixture-runner' }),
  row('application_submitted', 'ashby', 7, { testDomain: 1 }),
  row('application_started', 'lever', 2, { startTrigger: 'form' }),
  row('application_submitted', 'lever', 5),
];

test('versionAtLeast compares numeric semver parts', () => {
  assert.equal(versionAtLeast('3.8.19', '3.8.19'), true);
  assert.equal(versionAtLeast('3.8.21', '3.8.19'), true);
  assert.equal(versionAtLeast('3.10.0', '3.8.19'), true);
  assert.equal(versionAtLeast('3.8.9', '3.8.19'), false);
  assert.equal(versionAtLeast('dev-build', '3.8.19'), false);
  assert.equal(versionAtLeast(undefined, '3.8.19'), false);
});

test('first-run funnel counts each install at every step it reached and drops test installs', () => {
  assert.deepEqual(firstRunFunnel(firstRun), { excluded: 3, installed: 4, ranCommand: 3, profile: 2, assessed: 1, submitted: 1, capped: false });
});

test('a test marker on any of an install\'s events excludes it, not only the first event (#413)', () => {
  const later = install('real-gggggggg-8', { ranCommand: 2, assessed: 1, submitted: 1 }, { installSources: ['npx-latest', 'npx-test'], skillVersions: ['3.8.21'] });
  const devBuild = install('real-hhhhhhhh-9', { ranCommand: 1 }, { installSources: ['npx-latest'], skillVersions: ['3.8.21', '3.8.22-dev'] });
  const clean = install('real-iiiiiiii-10', { ranCommand: 1 }, { installSources: ['npx-latest', 'local-checkout'], skillVersions: ['3.8.21'] });
  assert.equal(isTestInstall(later), true);
  assert.equal(isTestInstall(devBuild), true);
  assert.equal(isTestInstall(clean), false);
  const funnel = firstRunFunnel([later, devBuild, clean]);
  assert.equal(funnel.installed, 1);
  assert.equal(funnel.excluded, 2);
});

test('first-run submitted step drops fixture/test domains (#413)', () => {
  assert.match(FIRST_RUN_QUERY, /countIf\(event = 'application_submitted' AND coalesce\(properties\.entryOrigin, ''\) != 'logged' AND NOT match\(lower\(coalesce\(properties\.domain, ''\)\), 'example\|localhost\|127\\\\\.0\\\\\.0\\\\\.1\|fixture\|test'\)\) AS submitted/);
  assert.match(FIRST_RUN_QUERY, /groupUniqArray\(properties\.installSource\) AS installSources/);
  assert.doesNotMatch(FIRST_RUN_QUERY, /event IN \(/, 'markers are read from all of an install\'s events');
});

test('one heavy install cannot raise the site alert, and repeated jobs count once (#413)', () => {
  // Shape of the 17 Dec 2026 data: one local checkout opened many forms in a batch and submitted once.
  const heavy = [
    row('application_started', 'company', 130, { startTrigger: 'form', installSource: 'local-checkout', skillVersion: '3.8.19', jobs: 124 }),
    row('application_submitted', 'company', 1, { installSource: 'local-checkout', skillVersion: '3.8.19', jobs: 1 }),
    row('application_started', 'ashby', 37, { startTrigger: 'form', installSource: 'local-checkout', skillVersion: '3.8.19', jobs: 37 }),
  ];
  const result = siteSuccess(heavy);
  const company = result.sites.find(s => s.ats === 'company');
  assert.deepEqual([company.formsOpened, company.submitted, company.installs], [124, 1, 1]);
  assert.deepEqual(result.low, []);
  assert.deepEqual(result.fewInstalls.map(s => s.ats), ['company', 'ashby']);
  const body = reportBody(firstRunFunnel(firstRun), result);
  assert.match(body, new RegExp(`Not alerted, fewer than ${MIN_INSTALLS_FOR_ALERT} installs: company \\(1%, 1 install\\), ashby \\(0%, 1 install\\)`));
  assert.doesNotMatch(body, /Below 50% success/);
});

test('a test marker on one row excludes every row of that install', () => {
  const rows = [
    row('application_started', 'greenhouse', 12, { startTrigger: 'form', distinct_id: 'real-jjjjjjjj-11' }),
    row('application_started', 'greenhouse', 1, { startTrigger: 'form', distinct_id: 'real-jjjjjjjj-11', installSource: 'npx-test' }),
  ];
  const result = siteSuccess(rows);
  assert.equal(result.sites.length, 0);
  assert.equal(result.excluded, 13);
});

test('site success uses form opens from 3.8.19+, skips logged and test submits, and flags low sites', () => {
  const result = siteSuccess(sites);
  const byAts = Object.fromEntries(result.sites.map(s => [s.ats, s]));
  assert.deepEqual([byAts.ashby.formsOpened, byAts.ashby.submitted], [20, 18]);
  assert.deepEqual([byAts.workday.formsOpened, byAts.workday.submitted], [12, 3]);
  assert.deepEqual(byAts.workday.paused, { captcha: 4, login: 1 });
  assert.deepEqual(byAts.workday.errors, { upload_failed: 2 });
  assert.equal(byAts.greenhouse, undefined, 'pre-form starts are not comparable');
  assert.equal(byAts.lever.rate, 1, 'rate is capped at 100%');
  assert.equal(result.excluded, 16);
  assert.deepEqual(result.low.map(s => s.ats), ['workday']);
  assert.equal(result.sites[0].ats, 'ashby');
});

test('report is aggregate-only markdown', () => {
  const body = reportBody(firstRunFunnel(firstRun), siteSuccess(sites));
  assert.match(body, /\| Set up profile or résumé \| 2 \| 50% \|/);
  assert.match(body, /\| workday \| 12 \| 3 \| 25% \| 3 \| captcha 4, login 1 \| upload_failed 2 \|/);
  assert.match(body, /Below 50% success with 10\+ jobs opened from 3\+ installs: workday \(25%\)/);
  assert.doesNotMatch(body, /real-|aaaaaaaa|internal-qa|fixture-runner/);
});

test('queries read only aggregate-safe columns from the expected events', () => {
  assert.match(FIRST_RUN_QUERY, /HAVING installed > 0/);
  assert.match(SITE_QUERY, /properties\.startTrigger/);
  // jobHash is only counted (uniq), never selected.
  assert.match(SITE_QUERY, /uniq\(properties\.jobHash\) AS jobs/);
  for (const q of [FIRST_RUN_QUERY, SITE_QUERY.replace('uniq(properties.jobHash)', '')]) assert.doesNotMatch(q, /jobHash|company|title|email/);
});

test('runQuery maps column arrays to keyed rows', async () => {
  let sent;
  const rows = await runQuery('SELECT 1', { apiKey: 'k', fetcher: async (url, init) => { sent = { url, init }; return { ok: true, json: async () => ({ columns: ['distinct_id', 'properties.ats', 'n'], results: [['x', 'ashby', 3]] }) }; } });
  assert.deepEqual(rows, [{ distinct_id: 'x', ats: 'ashby', n: 3 }]);
  assert.match(sent.url, /\/api\/projects\/556627\/query\/$/);
  await assert.rejects(runQuery('SELECT 1', { apiKey: 'k', fetcher: async () => ({ ok: false, status: 403 }) }), /HTTP 403/);
});

test('missing PostHog key skips cleanly', async () => {
  const old = process.env.POSTHOG_PERSONAL_API_KEY;
  delete process.env.POSTHOG_PERSONAL_API_KEY;
  let output = ''; const orig = console.log; console.log = value => { output += value; };
  try { assert.equal(await main([], { apiKey: '' }), 0); } finally { console.log = orig; if (old) process.env.POSTHOG_PERSONAL_API_KEY = old; }
  assert.match(output, /SKIPPED: POSTHOG_PERSONAL_API_KEY not configured/);
});

test('rows-file dry run prints the alert without network or issue changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'funnel-report-'));
  const file = join(dir, 'rows.json');
  writeFileSync(file, JSON.stringify({ firstRun, sites }));
  const calls = [];
  setGhRunner(args => { calls.push(args); throw new Error('gh used'); });
  let output = ''; const orig = console.log; const origWrite = process.stdout.write;
  console.log = value => { output += `${value}\n`; };
  process.stdout.write = chunk => { output += chunk; return true; };
  try { assert.equal(await main(['--dry-run', '--rows-file', file], { fetcher: () => { throw new Error('network used'); }, now: new Date('2026-12-21T05:00:00Z') }), 0); }
  finally { console.log = orig; process.stdout.write = origWrite; setGhRunner(null); }
  assert.equal(calls.length, 0);
  assert.match(output, /ops-alert: funnel-report 2026-12-21/);
});

test('scheduled run opens one alert when a site is below the success threshold', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'funnel-report-'));
  const file = join(dir, 'rows.json');
  writeFileSync(file, JSON.stringify({ firstRun, sites }));
  const calls = [];
  setGhRunner(args => { calls.push(args); return args[1] === 'list' ? '[]' : ''; });
  const orig = console.log; console.log = () => {};
  const oldRepo = process.env.GITHUB_REPOSITORY; process.env.GITHUB_REPOSITORY = 'owner/repo';
  try { assert.equal(await main(['--rows-file', file], { now: new Date('2026-12-21T05:00:00Z') }), 0); }
  finally { console.log = orig; setGhRunner(null); if (oldRepo === undefined) delete process.env.GITHUB_REPOSITORY; else process.env.GITHUB_REPOSITORY = oldRepo; }
  const create = calls.find(args => args[0] === 'issue' && args[1] === 'create');
  assert.ok(create, 'issue create called');
  assert.equal(create[create.indexOf('--title') + 1], 'ops-alert: funnel-report 2026-12-21');
  assert.match(create[create.indexOf('--body') + 1], /<!-- ops-check:funnel-report -->$/);
});

test('healthy sites produce no alert', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'funnel-report-'));
  const file = join(dir, 'rows.json');
  writeFileSync(file, JSON.stringify({ firstRun, sites: sites.filter(r => r.ats !== 'workday') }));
  const calls = [];
  setGhRunner(args => { calls.push(args); return '[]'; });
  const orig = console.log; console.log = () => {};
  try { assert.equal(await main(['--rows-file', file]), 0); } finally { console.log = orig; setGhRunner(null); }
  assert.equal(calls.length, 0);
});
