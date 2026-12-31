import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  LAST_RUN_FILE,
  MAX_LISTED_NEW_ROLES,
  NEW_ROLES_MAX_PAGES,
  appliedKeys,
  formatSince,
  newMatchingRoles,
  newRolesLine,
  readNewRoles,
  roleFitsProfile,
  titleSeniorities,
} from '../scripts/new-roles.mjs';
import { SourceCommunityClient } from '../scripts/source-community-client.mjs';
import { validateCommunityJobList } from '../scripts/source-community-schema.mjs';
import { ROLE_FAMILY_ALIASES } from '../scripts/job-application.mjs';

const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
const NOW = new Date('2026-12-18T12:00:00.000Z');
const LAST = '2026-12-12T09:00:00.000Z';
const PROFILE = { roleFamilies: ['backend', 'ai'], seniority: ['senior', 'staff'], excludedCompanies: ['Initech'] };

// The relay stores firstSeenAt and lastSeenAt as a UTC day (midnight), so the fixtures do too.
let next = 0;
function row(overrides = {}) {
  next += 1;
  const at = overrides.firstSeenAt ?? '2026-12-15T00:00:00.000Z';
  return {
    jobId: `community-job-${String(next).padStart(16, '0')}`,
    url: `https://boards.greenhouse.io/acme/jobs/${1000 + next}`,
    company: `Company ${next}`,
    role: 'Senior Backend Engineer',
    applicationChannel: 'greenhouse',
    providerUrl: 'https://boards.greenhouse.io/acme',
    firstSeenAt: at,
    lastSeenAt: overrides.lastSeenAt ?? at,
    contributionCount: 1,
    ...overrides,
  };
}

async function stateDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'jaa-new-roles-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A fake feed: pages of rows, newest lastSeenAt first, like the relay. */
function feed(pages, { fail = false, failFrom = Infinity } = {}) {
  const calls = [];
  return {
    calls,
    lastJobRead: { ok: false },
    async listJobs({ limit, cursor }) {
      calls.push({ limit, cursor });
      const index = cursor === null ? 0 : Number(cursor);
      if (fail || index >= failFrom) { this.lastJobRead = { ok: false }; return { version: 1, jobs: [], nextCursor: null }; }
      this.lastJobRead = { ok: true };
      return { version: 1, jobs: pages[index] ?? [], nextCursor: index + 1 < pages.length ? String(index + 1) : null };
    },
  };
}

const options = (dir, community, extra = {}) => ({
  dir, community, aliases: ROLE_FAMILY_ALIASES, readProfile: async () => PROFILE, now: () => NOW, timeZone: 'UTC', ...extra,
});

test('a title fits on role family and seniority; an excluded company or another level does not', () => {
  const fits = (role, company = 'Acme', profile = PROFILE) => roleFitsProfile({ role, company }, profile, { aliases: ROLE_FAMILY_ALIASES });
  assert.equal(fits('Senior Backend Engineer'), true);
  assert.equal(fits('Back-end Engineer'), true, 'no seniority word passes');
  assert.equal(fits('Staff Machine Learning Engineer'), true, '"ai" is an alias for ai-ml');
  assert.equal(fits('Sr. ML Engineer'), true);
  assert.equal(fits('Junior Backend Engineer'), false, 'a level outside the profile is left out');
  assert.equal(fits('Backend Engineering Intern'), false);
  assert.equal(fits('Senior Frontend Engineer'), false, 'another role family is left out');
  assert.equal(fits('Account Executive'), false);
  assert.equal(fits('Senior Backend Engineer', 'initech'), false, 'excluded company, case-insensitive');
  assert.equal(fits('Senior Backend Engineer', 'Initech Labs'), false, 'excluded name inside the company name, like score');
  assert.equal(fits('Senior Product Manager', 'Acme', { roleFamilies: ['product manager'], seniority: ['senior'] }), true, 'free-text family matches as a phrase');
  assert.equal(fits('Senior Backend Engineer', 'Acme', { roleFamilies: ['other'], seniority: ['senior'] }), false);
  assert.deepEqual(titleSeniorities('Senior Staff Engineer'), ['senior', 'staff']);
  assert.deepEqual(titleSeniorities('Member of Technical Staff'), [], '"technical staff" is not the staff level');
  assert.deepEqual(titleSeniorities('Founding Engineer'), ['founding']);
  assert.deepEqual(titleSeniorities('Engineering Manager, Platform'), ['manager']);
  const managers = { roleFamilies: ['engineering-management'], seniority: ['manager'] };
  assert.equal(fits('Engineering Manager, Platform', 'Acme', managers), true);
  assert.equal(fits('Senior Staff Engineering Manager', 'Acme', { roleFamilies: ['engineering-management'], seniority: ['junior'] }), false);
  assert.equal(fits('Founding Engineer, AI', 'Acme', { roleFamilies: ['ai'], seniority: ['founding'] }), true);
  assert.equal(fits('Member of Technical Staff', 'Acme', { roleFamilies: ['product-engineering'], seniority: ['mid'] }), true, 'no level word: passes');
  const broad = { roleFamilies: ['ai', 'data', 'security', 'platform'], seniority: [] };
  for (const title of ['Account Executive, AI', 'Data Entry Specialist', 'Security Officer', 'Platform Marketing Manager', 'AI Product Manager', 'Technical Recruiter, Data', 'Customer Support Lead, Platform']) {
    assert.equal(fits(title, 'Acme', broad), false, `${title} is not an engineering role`);
  }
  for (const title of ['Data Engineer', 'Security Engineer', 'Platform Engineer', 'AI Research Scientist', 'Head of Data']) {
    assert.equal(fits(title, 'Acme', broad), true, title);
  }
});

test('only rows first seen since the last run count, newest first, without jobs already applied to', () => {
  const old = row({ firstSeenAt: '2026-12-11T00:00:00.000Z', lastSeenAt: '2026-12-16T00:00:00.000Z' });
  const applied = row({ firstSeenAt: '2026-12-16T00:00:00.000Z' });
  const appliedByName = row({ firstSeenAt: '2026-12-16T00:00:00.000Z', company: 'Globex', role: 'Staff Backend Engineer' });
  const fresh = row({ firstSeenAt: '2026-12-14T00:00:00.000Z' });
  const newest = row({ firstSeenAt: '2026-12-17T00:00:00.000Z' });
  const sameDay = row({ firstSeenAt: '2026-12-12T00:00:00.000Z' });
  const countedSameDay = row({ firstSeenAt: '2026-12-12T00:00:00.000Z' });
  // The ledger link has another host case, a trailing slash, tracking parameters and a hash.
  const ledgerUrl = `${applied.url.replace('boards.greenhouse.io', 'Boards.Greenhouse.io')}/?utm_source=linkedin&gh_src=abc#app`;
  const keys = appliedKeys([{ url: ledgerUrl }, { company: 'Globex', role: 'Staff Backend Engineer', url: 'https://jobs.example.com/9' }]);
  const result = newMatchingRoles([old, applied, appliedByName, fresh, newest, { ...newest }, sameDay, countedSameDay], {
    since: LAST, profile: PROFILE, aliases: ROLE_FAMILY_ALIASES, applied: keys, counted: new Set([countedSameDay.jobId]),
  });
  assert.deepEqual(result.map((item) => item.url), [newest.url, fresh.url, sameDay.url], 'a job first seen on the day of the last run counts unless it was already counted');
});

test('the line uses the Design-approved wording', () => {
  assert.equal(newRolesLine(3, LAST, { now: NOW, timeZone: 'UTC' }), '3 new jobs match your target roles since your last run on Dec 12. Ask to see them.');
  assert.equal(newRolesLine(1, LAST, { now: NOW, timeZone: 'UTC' }), '1 new job matches your target roles since your last run on Dec 12. Ask to see it.');
  assert.equal(newRolesLine(200, LAST, { atLeast: true, now: NOW, timeZone: 'UTC' }), '200+ new jobs match your target roles since your last run on Dec 12. Ask to see them.');
  assert.equal(formatSince('2025-12-12T09:00:00.000Z', NOW, 'UTC'), 'on Dec 12, 2025');
  assert.equal(formatSince('2026-12-18T01:00:00.000Z', NOW, 'UTC'), 'earlier today');
  assert.equal(formatSince('2026-12-17T20:00:00.000Z', NOW, 'Asia/Kolkata'), 'earlier today', 'local day, not UTC');
});

test('new roles since the stored last run, then the last run moves forward', async (t) => {
  const dir = await stateDir(t);
  await writeFile(join(dir, LAST_RUN_FILE), JSON.stringify({ version: 1, lastRunAt: LAST }));
  const rows = Array.from({ length: 7 }, (_, i) => row({ firstSeenAt: `2026-12-1${3 + (i % 5)}T00:00:00.000Z` }));
  const community = feed([[...rows, row({ role: 'Designer' }), row({ firstSeenAt: '2026-12-01T00:00:00.000Z' })]]);
  const result = await readNewRoles(options(dir, community));
  assert.equal(result.count, 7);
  assert.equal(result.line, '7 new jobs match your target roles since your last run on Dec 12. Ask to see them.');
  assert.equal(result.items.length, MAX_LISTED_NEW_ROLES);
  assert.equal(result.remaining, 2);
  assert.deepEqual(Object.keys(result.items[0]).sort(), ['company', 'role', 'url'], 'public feed fields only');
  assert.match(result.instruction, /title only/);
  assert.deepEqual(JSON.parse(await readFile(join(dir, LAST_RUN_FILE), 'utf8')), { version: 1, lastRunAt: NOW.toISOString() }, 'no job first seen today, so no IDs kept');
  if (process.platform !== 'win32') assert.equal((statSync(join(dir, LAST_RUN_FILE)).mode & 0o777).toString(8), '600');
  assert.equal(await readNewRoles(options(dir, feed([rows]))), null, 'the same rows are not new on the next run');
});

test('a job the feed first sees later on the same day as the last run still counts, once', async (t) => {
  const dir = await stateDir(t);
  const today = '2026-12-18T00:00:00.000Z';
  const morning = row({ firstSeenAt: today });
  await writeFile(join(dir, LAST_RUN_FILE), JSON.stringify({ version: 1, lastRunAt: '2026-12-18T08:00:00.000Z', seenJobIds: [morning.jobId] }));
  const afternoon = row({ firstSeenAt: today });
  const result = await readNewRoles(options(dir, feed([[afternoon, morning, row({ firstSeenAt: '2026-12-17T00:00:00.000Z' })]])));
  assert.equal(result.count, 1);
  assert.equal(result.items[0].url, afternoon.url);
  assert.equal(result.line, '1 new job matches your target roles since your last run earlier today. Ask to see it.');
  const stored = JSON.parse(await readFile(join(dir, LAST_RUN_FILE), 'utf8'));
  assert.deepEqual(stored.seenJobIds.sort(), [afternoon.jobId, morning.jobId].sort(), 'only public job IDs first seen today are kept');
  assert.equal(await readNewRoles(options(dir, feed([[afternoon, morning]]))), null, 'not shown again later the same day');
  const tomorrow = () => new Date('2026-12-19T09:00:00.000Z');
  const next = row({ firstSeenAt: '2026-12-19T00:00:00.000Z' });
  assert.equal((await readNewRoles(options(dir, feed([[next, afternoon, morning]]), { now: tomorrow }))).count, 1, 'yesterday\'s IDs are not needed once the day has passed');
  assert.deepEqual(JSON.parse(await readFile(join(dir, LAST_RUN_FILE), 'utf8')).seenJobIds, [next.jobId]);
});

test('silent when the profile is missing or the feed is unreachable, and the last run does not move', async (t) => {
  const dir = await stateDir(t);
  await writeFile(join(dir, LAST_RUN_FILE), JSON.stringify({ version: 1, lastRunAt: LAST }));
  const community = feed([[row()]]);
  assert.equal(await readNewRoles(options(dir, community, { readProfile: async () => { throw new Error('missing'); } })), null);
  assert.equal(community.calls.length, 0, 'no feed read without a profile');
  assert.equal(await readNewRoles(options(dir, feed([[row()]], { fail: true }))), null);
  assert.equal(JSON.parse(await readFile(join(dir, LAST_RUN_FILE), 'utf8')).lastRunAt, LAST);
  assert.equal(await readNewRoles(options(dir, { listJobs: async () => { throw new Error('boom'); } })), null);
  assert.equal((await readNewRoles(options(dir, feed([[row()]])))).count, 1, 'the roles are still shown after the outage');
});

test('first run on this version: the newest local activity is the baseline; a fresh machine only records the run', async (t) => {
  const fresh = await stateDir(t);
  assert.equal(await readNewRoles(options(fresh, feed([[row()]]))), null);
  assert.equal(JSON.parse(await readFile(join(fresh, LAST_RUN_FILE), 'utf8')).lastRunAt, NOW.toISOString());

  const returning = await stateDir(t);
  await writeFile(join(returning, 'applications.ndjson'), `${JSON.stringify({ id: 'a', company: 'Globex', role: 'Staff Backend Engineer', url: 'https://jobs.example.com/1' })}\n`);
  await utimes(join(returning, 'applications.ndjson'), new Date(LAST), new Date(LAST));
  const result = await readNewRoles(options(returning, feed([[row(), row({ company: 'Globex', role: 'Staff Backend Engineer' }), row({ firstSeenAt: '2026-12-11T00:00:00.000Z' })]])));
  assert.equal(result.count, 1);
  assert.equal(result.since, LAST);
});

test('pages stop at the last run, and a capped read says N+', async (t) => {
  const dir = await stateDir(t);
  await writeFile(join(dir, LAST_RUN_FILE), JSON.stringify({ version: 1, lastRunAt: LAST }));
  const page = (day) => [row({ firstSeenAt: `2026-12-${day}T00:00:00.000Z` })];
  const stops = feed([page(16), page(10), page(9)]);
  assert.equal((await readNewRoles(options(dir, stops))).count, 1);
  assert.equal(stops.calls.length, 2, 'the second page is past the last run, so reading stops');

  await writeFile(join(dir, LAST_RUN_FILE), JSON.stringify({ version: 1, lastRunAt: LAST }));
  const capped = feed([page(17), page(16), page(15), page(14)]);
  const result = await readNewRoles(options(dir, capped));
  assert.equal(capped.calls.length, NEW_ROLES_MAX_PAGES);
  assert.equal(result.atLeast, true);
  assert.match(result.line, /^3\+ new jobs match/);

  await writeFile(join(dir, LAST_RUN_FILE), JSON.stringify({ version: 1, lastRunAt: LAST }));
  const boundary = feed([page(12), page(12), page(11)]);
  assert.equal((await readNewRoles(options(dir, boundary))).count, 2, 'pages on the day of the last run are still read');
  assert.equal(boundary.calls.length, 3);

  await writeFile(join(dir, LAST_RUN_FILE), JSON.stringify({ version: 1, lastRunAt: LAST }));
  const partial = await readNewRoles(options(dir, feed([page(17), page(16)], { failFrom: 1 })));
  assert.equal(partial.count, 1);
  assert.equal(partial.atLeast, true, 'a failed later page makes the count a lower bound');
  assert.match(partial.line, /^1\+ new jobs match/);
});

test('updates check returns newRoles from a local feed, sends nothing private, and stays quiet when the feed is down', async (t) => {
  const dir = await stateDir(t);
  const requests = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, body });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ version: 1, jobs: [row({ firstSeenAt: '2026-12-15T00:00:00.000Z' }), row({ role: 'Junior Backend Engineer' })], nextCursor: null }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  await writeFile(join(dir, 'cloud.json'), JSON.stringify({ version: 2 }));
  await writeFile(join(dir, 'cloud-profile-cache.json'), JSON.stringify({ ...PROFILE, name: 'Private Person', email: 'private@example.com' }));
  await writeFile(join(dir, LAST_RUN_FILE), JSON.stringify({ version: 1, lastRunAt: LAST }));
  const run = (endpoint) => new Promise((resolve) => {
    const child = spawn(process.execPath, [script, 'updates', 'check'], {
      env: {
        ...process.env,
        JOB_APPLICATION_AGENT_STATE_DIR: dir,
        JOB_APPLICATION_AGENT_HOME: join(dir, 'home'),
        JOB_APPLICATION_AGENT_NO_UPDATE_CHECK: '1',
        JOB_APPLICATION_AGENT_CLOUD_CONFIG: join(dir, 'cloud.json'),
        JOB_APPLICATION_AGENT_SOURCE_COMMUNITY_URL: endpoint,
        JOB_APPLICATION_AGENT_TELEMETRY_URL: endpoint,
        JOB_APPLICATION_AGENT_KEYCHAIN_SERVICE: `com.vaibhavarora.job-application-agent.test-${process.pid}-new-roles`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

  const down = await run('http://127.0.0.1:9');
  assert.equal(down.status, 0, down.stderr);
  assert.equal(Object.hasOwn(JSON.parse(down.stdout), 'newRoles'), false);
  assert.equal(down.stderr, '');

  const { port } = server.address();
  const up = await run(`http://127.0.0.1:${port}`);
  assert.equal(up.status, 0, up.stderr);
  const output = JSON.parse(up.stdout);
  assert.equal(output.newRoles.count, 1);
  assert.match(output.newRoles.line, /^1 new job matches your target roles since your last run on Dec 1[12](?:, 2026)?\. Ask to see it\.$/);
  assert.deepEqual(requests.map(({ method, url, body }) => ({ method, path: url.split('?')[0], body })), [{ method: 'GET', path: '/v1/jobs', body: '' }], 'one public GET, no body, no install registration or telemetry');
  assert.equal(requests[0].url.includes('Private'), false);
  assert.deepEqual((await readdir(dir)).sort(), ['cloud-profile-cache.json', 'cloud.json', LAST_RUN_FILE].sort(), 'only the last-run time is written');
});

test('publication day wins over an old contribution, with strict legacy fields and safe date fallback', () => {
  const late = row({ firstSeenAt: '2026-09-01T00:00:00.000Z', publishedAt: '2026-12-18T00:00:00.000Z' });
  const fresh = row({ publishedAt: '2026-09-01T00:00:00.000Z' });
  const jobs = [fresh, late, row({ publishedAt: '2026-02-30T00:00:00.000Z' }), row({ publishedAt: null })];
  const page = validateCommunityJobList({ version: 1, jobs });
  assert.deepEqual(page.jobs.map(job => job.publishedAt), [fresh.publishedAt, late.publishedAt, undefined, undefined]);
  assert.deepEqual(newMatchingRoles(page.jobs, { since: LAST, profile: PROFILE }).map(job => job.jobId),
    [late.jobId, fresh.jobId, jobs[2].jobId, jobs[3].jobId]);
  assert.throws(() => validateCommunityJobList({ version: 1, jobs: [{ ...late, reviewedAt: LAST }] }), /Unknown/);
});

test('late reviews span three pages, including an empty withheld page, without same-day repeats', async (t) => {
  const dir = await stateDir(t);
  await writeFile(join(dir, LAST_RUN_FILE), JSON.stringify({ version: 1, lastRunAt: LAST }));
  const late = () => row({ firstSeenAt: '2026-09-01T00:00:00.000Z', publishedAt: '2026-12-18T00:00:00.000Z' });
  let pages = Array.from({ length: 3 }, () => Array.from({ length: 100 }, late));
  const client = new SourceCommunityClient({ stateDir: dir, fetch: async (url, init) => {
    if (init.headers['x-job-order'] !== 'publication') return new Response(null, { status: 400 });
    const i = Number(new URL(url).searchParams.get('cursor'));
    return Response.json({ version: 1, jobs: pages[i], nextCursor: pages[i+1] ? String(i+1) : null },
      { headers: { 'x-job-order': 'publication' } });
  } });
  const result = await readNewRoles(options(dir, client));
  assert.equal(result.count, 300);
  assert.equal(await readNewRoles(options(dir, client)), null);
  const next = late();
  pages = [[], [next, pages[0][0]]];
  assert.equal((await readNewRoles(options(dir, client))).items[0].url, next.url);
});

test('on a publication relay, a job reported and published before the last run is not new, and reading stops at the last run by available day', async (t) => {
  const dir = await stateDir(t);
  await writeFile(join(dir, LAST_RUN_FILE), JSON.stringify({ version: 1, lastRunAt: LAST }));
  const at = (first, published) => row({ firstSeenAt: `2026-${first}T00:00:00.000Z`, publishedAt: `2026-${published}T00:00:00.000Z` });
  const pages = [
    [at('12-01', '12-16'), at('12-01', '12-14')],
    // The same day as the last run still counts; days before it do not, even when published late.
    [at('11-01', '12-12'), at('12-05', '12-11'), at('11-20', '12-10')],
    [at('12-09', '12-09')],
  ];
  const calls = [];
  const client = new SourceCommunityClient({ stateDir: dir, fetch: async (url) => {
    const i = Number(new URL(url).searchParams.get('cursor'));
    calls.push(i);
    return Response.json({ version: 1, jobs: pages[i], nextCursor: pages[i + 1] ? String(i + 1) : null },
      { headers: { 'x-job-order': 'publication' } });
  } });
  const result = await readNewRoles(options(dir, client));
  assert.deepEqual(result.items.map((item) => item.url), [pages[0][0], pages[0][1], pages[1][0]].map((job) => job.url));
  assert.equal(result.count, 3);
  // Every row was first seen before the last run, so a last-sighting stop rule would have ended after page 1.
  assert.deepEqual(calls, [0, 1], 'the second page ends before the last run, so the third is never read');
});

test('an older relay that ignores the header keeps the first-sighting rule, and a stale page never counts as a read', async (t) => {
  const dir = await stateDir(t);
  await writeFile(join(dir, LAST_RUN_FILE), JSON.stringify({ version: 1, lastRunAt: LAST }));
  const fresh = row({ firstSeenAt: '2026-12-16T00:00:00.000Z' });
  const resighted = row({ firstSeenAt: '2026-12-01T00:00:00.000Z', lastSeenAt: '2026-12-15T00:00:00.000Z' });
  const older = row({ firstSeenAt: '2026-12-09T00:00:00.000Z' });
  const pages = [[fresh, resighted], [older], [row({ firstSeenAt: '2026-12-08T00:00:00.000Z' })]];
  let lastGood = false;
  const seen = [];
  const client = new SourceCommunityClient({ stateDir: dir, fetch: async (url, init) => {
    seen.push(init.headers['x-job-order'] ?? null);
    const i = Number(new URL(url).searchParams.get('cursor'));
    // An older relay: no header echo, no publishedAt, order by last sighting.
    return Response.json({ version: 1, jobs: pages[i], nextCursor: pages[i + 1] ? String(i + 1) : null },
      { headers: lastGood ? { 'x-last-good': '1' } : {} });
  } });
  const result = await readNewRoles(options(dir, client));
  assert.equal(client.lastJobRead.byPublication, undefined);
  assert.deepEqual(result.items.map((item) => item.url), [fresh.url]);
  assert.deepEqual(seen, ['publication', 'publication'], 'the header is sent, and reading stops by last sighting');

  // During a database outage an older relay serves a remembered page marked x-last-good. The
  // new-roles check treats it as unavailable, so nothing shows and the last run stays put.
  await writeFile(join(dir, LAST_RUN_FILE), JSON.stringify({ version: 1, lastRunAt: LAST }));
  lastGood = true;
  assert.equal(await readNewRoles(options(dir, client)), null);
  assert.equal(JSON.parse(await readFile(join(dir, LAST_RUN_FILE), 'utf8')).lastRunAt, LAST);
  // Other feed readers keep accepting that page, as before.
  const legacy = await new SourceCommunityClient({ stateDir: dir, fetch: client.fetch }).listJobs({ limit: 5 });
  assert.equal(legacy.jobs.length, 2);
});
