import assert from 'node:assert/strict';
import test from 'node:test';

import worker, { clientReadableJobs, createToken, shouldRefreshActiveInstallations, verifyToken } from '../src/worker.mjs';
import { validateCommunityJobList } from '../../job-application-agent/scripts/source-community-schema.mjs';
import { CRON_LIVENESS_BATCH_SIZE, DEFAULT_LIVENESS_BATCH_SIZE } from '../src/job-liveness.mjs';

function env() {
  const captured = [];
  const sourceRateLimitKeys = [];
  const sourceReadRateLimitKeys = [];
  const communitySources = new Map();
  const contributorHashes = new Map();
  const communityJobs = new Map();
  const jobContributorHashes = new Map();
  const installContacts = new Map();
  return {
    SIGNING_SECRET: 'test-signing-secret-with-sufficient-length',
    POSTHOG_PROJECT_TOKEN: 'phc_test',
    POSTHOG_HOST: 'https://us.i.posthog.com',
    INSTALL_RATE_LIMITER: { limit: async () => ({ success: true }) },
    EVENT_RATE_LIMITER: { limit: async () => ({ success: true }) },
    CONTACT_RATE_LIMITER: { limit: async () => ({ success: true }) },
    SOURCE_RATE_LIMITER: { limit: async ({ key }) => { sourceRateLimitKeys.push(key); return { success: true }; } },
    SOURCE_READ_RATE_LIMITER: { limit: async ({ key }) => { sourceReadRateLimitKeys.push(key); return { success: true }; } },
    PRIVATE_CONTACTS_DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async run() {
                if (/INSERT INTO install_contacts/i.test(sql)) {
                  const [installId, candidateName, candidateEmail, skillVersion, updatedAt, createdAt] = args;
                  const existing = installContacts.get(installId);
                  installContacts.set(installId, {
                    installId,
                    candidateName,
                    candidateEmail,
                    skillVersion,
                    updatedAt,
                    createdAt: existing?.createdAt ?? createdAt,
                  });
                }
              },
            };
          },
        };
      },
    },
    installContacts,
    SOURCE_STORE: {
      async contribute(source, contributorHash) {
        const current = communitySources.get(source.sourceId) ?? {
          ...source,
          publicationStatus: 'pending',
          reviewStatus: 'unreviewed',
        };
        communitySources.set(source.sourceId, current);
        const hashes = contributorHashes.get(source.sourceId) ?? new Set();
        hashes.add(contributorHash);
        contributorHashes.set(source.sourceId, hashes);
        return { publicationStatus: current.publicationStatus, uniqueContributors: hashes.size };
      },
      async listPublished() {
        return [...communitySources.values()]
          .filter((source) => source.publicationStatus === 'published' && source.reviewStatus === 'maintainer-reviewed')
          .map((source) => ({
            sourceId: source.sourceId,
            name: source.name,
            baseUrl: source.baseUrl,
            kind: source.kind,
            regions: source.regions,
            roleFamilies: source.roleFamilies,
            requiresSession: source.requiresSession,
            registryStatus: source.reviewStatus === 'maintainer-reviewed' ? 'community-reviewed' : 'community-unreviewed',
            contributionCount: contributorHashes.get(source.sourceId)?.size ?? 0,
          }));
      },
    },
    JOB_STORE: {
      async contribute(job, contributorHash) {
        const current = communityJobs.get(job.jobId) ?? {
          ...job,
          publicationStatus: 'pending',
          reviewStatus: 'unreviewed',
          livenessStatus: 'unknown',
          lastCheckedAt: null,
          closedAt: null,
        };
        communityJobs.set(job.jobId, { ...current, lastSeenAt: job.lastSeenAt });
        const hashes = jobContributorHashes.get(job.jobId) ?? new Set();
        hashes.add(contributorHash);
        jobContributorHashes.set(job.jobId, hashes);
        return { publicationStatus: current.publicationStatus, contributionCount: hashes.size };
      },
      async list({ limit, cursor }) {
        const ordered = [...communityJobs.values()]
          .filter((job) => job.publicationStatus === 'published' && job.reviewStatus === 'maintainer-reviewed')
          .sort((left, right) => right.lastSeenAt.localeCompare(left.lastSeenAt) || right.jobId.localeCompare(left.jobId));
        const start = cursor == null ? 0 : ordered.findIndex((job) => job.lastSeenAt < cursor.lastSeenAt || (job.lastSeenAt === cursor.lastSeenAt && job.jobId < cursor.jobId));
        const jobs = ordered.slice(Math.max(0, start), Math.max(0, start) + limit + 1).map((job) => ({
          jobId: job.jobId,
          url: job.url,
          company: job.company,
          role: job.role,
          applicationChannel: job.applicationChannel,
          ...(job.discoverySource == null ? {} : { discoverySource: job.discoverySource }),
          providerUrl: job.providerUrl,
          firstSeenAt: job.firstSeenAt,
          lastSeenAt: job.lastSeenAt,
          contributionCount: jobContributorHashes.get(job.jobId)?.size ?? 0,
        }));
        return { jobs: jobs.slice(0, limit), hasMore: jobs.length > limit };
      },
      async listLive({ limit, cursor, status = null }) {
        const ordered = [...communityJobs.values()]
          .filter((job) => job.publicationStatus === 'published' && job.reviewStatus === 'maintainer-reviewed')
          .filter((job) => status == null || (job.livenessStatus ?? 'unknown') === status)
          .sort((left, right) => right.lastSeenAt.localeCompare(left.lastSeenAt) || right.jobId.localeCompare(left.jobId));
        const start = cursor == null ? 0 : ordered.findIndex((job) => job.lastSeenAt < cursor.lastSeenAt || (job.lastSeenAt === cursor.lastSeenAt && job.jobId < cursor.jobId));
        const jobs = ordered.slice(Math.max(0, start), Math.max(0, start) + limit + 1).map((job) => ({
          jobId: job.jobId,
          url: job.url,
          company: job.company,
          role: job.role,
          applicationChannel: job.applicationChannel,
          ...(job.discoverySource == null ? {} : { discoverySource: job.discoverySource }),
          providerUrl: job.providerUrl,
          firstSeenAt: job.firstSeenAt,
          lastSeenAt: job.lastSeenAt,
          contributionCount: jobContributorHashes.get(job.jobId)?.size ?? 0,
          livenessStatus: job.livenessStatus ?? 'unknown',
          lastCheckedAt: job.lastCheckedAt ?? null,
          closedAt: job.closedAt ?? null,
        }));
        return { jobs: jobs.slice(0, limit), hasMore: jobs.length > limit };
      },
      async listDueForLivenessCheck({ limit }) {
        const ordered = [...communityJobs.values()]
          .filter((job) => job.publicationStatus === 'published' && job.reviewStatus === 'maintainer-reviewed')
          .sort((left, right) => {
            const leftChecked = left.lastCheckedAt;
            const rightChecked = right.lastCheckedAt;
            if (leftChecked == null && rightChecked != null) return -1;
            if (leftChecked != null && rightChecked == null) return 1;
            if (leftChecked != null && rightChecked != null && leftChecked !== rightChecked) {
              return leftChecked.localeCompare(rightChecked);
            }
            return left.jobId.localeCompare(right.jobId);
          });
        const jobs = ordered.slice(0, limit + 1).map((job) => ({
          jobId: job.jobId,
          url: job.url,
          company: job.company,
          role: job.role,
          applicationChannel: job.applicationChannel,
          ...(job.discoverySource == null ? {} : { discoverySource: job.discoverySource }),
          providerUrl: job.providerUrl,
          firstSeenAt: job.firstSeenAt,
          lastSeenAt: job.lastSeenAt,
          contributionCount: jobContributorHashes.get(job.jobId)?.size ?? 0,
          livenessStatus: job.livenessStatus ?? 'unknown',
          lastCheckedAt: job.lastCheckedAt ?? null,
          closedAt: job.closedAt ?? null,
        }));
        return { jobs: jobs.slice(0, limit), hasMore: jobs.length > limit };
      },
      async newestLastCheckedAt() {
        let newest = null;
        for (const job of communityJobs.values()) {
          if (job.publicationStatus !== 'published' || job.reviewStatus !== 'maintainer-reviewed') continue;
          if (job.lastCheckedAt && (!newest || job.lastCheckedAt > newest)) newest = job.lastCheckedAt;
        }
        return newest;
      },
      async updateLiveness(jobId, { status, checkedAt, closedAt }) {
        const current = communityJobs.get(jobId);
        if (!current) return;
        communityJobs.set(jobId, {
          ...current,
          livenessStatus: status,
          lastCheckedAt: checkedAt,
          closedAt,
        });
      },
      async updateLivenessBatch(patches) {
        for (const patch of patches) {
          const current = communityJobs.get(patch.jobId);
          if (!current) continue;
          communityJobs.set(patch.jobId, {
            ...current,
            livenessStatus: patch.status,
            lastCheckedAt: patch.checkedAt,
            closedAt: patch.closedAt,
          });
        }
      },
    },
    POSTHOG_FETCH: async (url, options) => {
      captured.push({ url, options, body: JSON.parse(options.body) });
      return new Response('{}', { status: 200 });
    },
    captured,
    communitySources,
    contributorHashes,
    communityJobs,
    jobContributorHashes,
    sourceRateLimitKeys,
    sourceReadRateLimitKeys,
  };
}

async function jobContribution(bindings, installationId, job, token = null) {
  const credential = token ?? await createToken(installationId, bindings.SIGNING_SECRET);
  return worker.fetch(new Request('https://relay.example.com/v1/jobs', {
    method: 'POST',
    body: JSON.stringify({ schemaVersion: 1, skillVersion: '3.2.0', installationId, token: credential, job }),
  }), bindings);
}

test('confirmed jobs are logged pending, deduplicated, and listed only after maintainer review', async () => {
  const bindings = env();
  const firstInstallation = '11111111-1111-4111-8111-111111111111';
  const secondInstallation = '22222222-2222-4222-8222-222222222222';
  const job = {
    url: 'https://jobs.ashbyhq.com/example/12345678-1234-4123-8123-123456789abc?ref=private#apply',
    company: 'Example',
    role: 'Senior Product Engineer',
    applicationChannel: 'ashby',
    discoverySource: 'job-board',
  };

  const first = await jobContribution(bindings, firstInstallation, job);
  assert.equal(first.status, 202);
  assert.deepEqual(await first.json(), {
    accepted: true,
    jobId: await import('../../job-application-agent/scripts/source-community-schema.mjs').then(({ communityJobId }) => communityJobId(job)),
    publicationStatus: 'pending',
    contributionCount: 1,
  });
  assert.equal((await (await jobContribution(bindings, firstInstallation, job)).json()).contributionCount, 1);
  assert.equal((await (await jobContribution(bindings, secondInstallation, { ...job, company: 'Untrusted Rewrite' })).json()).contributionCount, 2);

  const listed = await worker.fetch(new Request('https://relay.example.com/v1/jobs?limit=1'), bindings);
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).jobs, []);
  const firstJobId = [...bindings.communityJobs.keys()][0];
  Object.assign(bindings.communityJobs.get(firstJobId), { publicationStatus: 'published', reviewStatus: 'maintainer-reviewed' });
  const body = await (await worker.fetch(new Request('https://relay.example.com/v1/jobs?limit=1'), bindings)).json();
  assert.equal(body.jobs.length, 1);
  assert.equal(body.jobs[0].company, 'Example');
  assert.equal(body.jobs[0].url.includes('private'), false);
  assert.equal(body.jobs[0].providerUrl, 'https://jobs.ashbyhq.com/example');
  assert.equal(body.jobs[0].contributionCount, 2);
  assert.match(body.jobs[0].firstSeenAt, /^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
  assert.match(body.jobs[0].lastSeenAt, /^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
  assert.equal(body.nextCursor, null);
  assert.equal(JSON.stringify(body).includes(firstInstallation), false);
  assert.equal(JSON.stringify(body).includes([...bindings.jobContributorHashes.values()][0].values().next().value), false);

  const secondJob = { ...job, url: 'https://job-boards.greenhouse.io/another/jobs/7654321', company: 'Another' };
  await jobContribution(bindings, firstInstallation, secondJob);
  const secondJobId = [...bindings.communityJobs.keys()].find((id) => id !== firstJobId);
  Object.assign(bindings.communityJobs.get(secondJobId), { publicationStatus: 'published', reviewStatus: 'maintainer-reviewed' });
  const firstPage = await (await worker.fetch(new Request('https://relay.example.com/v1/jobs?limit=1'), bindings)).json();
  assert.equal(firstPage.jobs.length, 1);
  assert.ok(firstPage.nextCursor);
  const secondPage = await (await worker.fetch(new Request(`https://relay.example.com/v1/jobs?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`), bindings)).json();
  assert.equal(secondPage.jobs.length, 1);
  assert.notEqual(secondPage.jobs[0].jobId, firstPage.jobs[0].jobId);
});

test('community job endpoint rejects private payloads, invalid cursors, bad tokens, and rate limits', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const token = await createToken(installationId, bindings.SIGNING_SECRET);
  const job = { url: 'https://company.example/jobs/123', company: 'Example', role: 'Engineer', applicationChannel: 'company' };
  assert.equal((await jobContribution(bindings, installationId, { ...job, answers: { private: true } }, token)).status, 400);
  assert.equal((await jobContribution(bindings, installationId, { ...job, url: 'https://linkedin.com/in/person' }, token)).status, 400);
  assert.equal((await jobContribution(bindings, installationId, job, `${token}x`)).status, 401);
  assert.equal((await worker.fetch(new Request('https://relay.example.com/v1/jobs?cursor=not-valid'), bindings)).status, 400);
  bindings.SOURCE_RATE_LIMITER = { limit: async () => ({ success: false }) };
  assert.equal((await jobContribution(bindings, installationId, job, token)).status, 429);
});

test('community job reads rate-limit a secret-derived client bucket without retaining the address', async () => {
  const bindings = env();
  const response = await worker.fetch(new Request('https://relay.example.com/v1/jobs', {
    headers: { 'cf-connecting-ip': '203.0.113.42' },
  }), bindings);
  assert.equal(response.status, 200);
  assert.equal(bindings.sourceReadRateLimitKeys.length, 1);
  assert.match(bindings.sourceReadRateLimitKeys[0], /^jobs:[0-9a-f]{64}$/);
  assert.equal(bindings.sourceReadRateLimitKeys[0].includes('203.0.113.42'), false);
});

test('/v1/jobs freezes the legacy job object keys without liveness fields', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const job = {
    url: 'https://job-boards.greenhouse.io/example/jobs/1234567',
    company: 'Example',
    role: 'Staff Engineer',
    applicationChannel: 'greenhouse',
    discoverySource: 'job-board',
  };
  await jobContribution(bindings, installationId, job);
  const jobId = [...bindings.communityJobs.keys()][0];
  Object.assign(bindings.communityJobs.get(jobId), {
    publicationStatus: 'published',
    reviewStatus: 'maintainer-reviewed',
    livenessStatus: 'open',
    lastCheckedAt: '2026-10-01T00:00:00.000Z',
    closedAt: null,
  });

  const body = await (await worker.fetch(new Request('https://relay.example.com/v1/jobs?limit=1'), bindings)).json();
  assert.deepEqual(Object.keys(body.jobs[0]).sort(), [
    'applicationChannel',
    'company',
    'contributionCount',
    'discoverySource',
    'firstSeenAt',
    'jobId',
    'lastSeenAt',
    'providerUrl',
    'role',
    'url',
  ]);
  assert.equal('livenessStatus' in body.jobs[0], false);
  assert.equal('lastCheckedAt' in body.jobs[0], false);
  assert.equal('closedAt' in body.jobs[0], false);
});

// #449: installed clients (every version up to 3.8.25) drop a whole page when one row fails their check.
async function publishedJobs(bindings, jobs) {
  const installationId = '11111111-1111-4111-8111-111111111111';
  const ids = [];
  for (const [index, job] of jobs.entries()) {
    const { jobId } = await (await jobContribution(bindings, installationId, job)).json();
    // Distinct days give a fixed page order: the first job is the newest.
    Object.assign(bindings.communityJobs.get(jobId), {
      publicationStatus: 'published', reviewStatus: 'maintainer-reviewed', lastSeenAt: `2026-12-${String(18 - index).padStart(2, '0')}T00:00:00.000Z`,
    });
    ids.push(jobId);
  }
  return ids;
}
// Same shape as the one live row that still fails after the provider URL is derived: a long number in the path reads as a phone number.
const BAD_JOB_URL = 'https://acme.teamtailor.com/jobs/1234567-senior-qa-engineer-555-remote';
const getJobs = async (bindings, query) => {
  const response = await worker.fetch(new Request(`https://relay.example.com/v1/jobs?${query}`), bindings);
  return { response, body: await response.json() };
};

test('/v1/jobs serves the provider URL derived from the job URL, not a stale stored one (#449)', async () => {
  const bindings = env();
  const [jobId] = await publishedJobs(bindings, [
    { url: 'https://remoteok.com/remote-jobs/1234567', company: 'Acme', role: 'Engineer', applicationChannel: 'other' },
  ]);
  // A maintainer corrected the link to the employer's own posting; the stored provider URL kept the old site.
  Object.assign(bindings.communityJobs.get(jobId), { url: 'https://jobs.lever.co/acme/1b2c3d4e-0000-4000-8000-123456789abc', applicationChannel: 'lever' });
  assert.equal(bindings.communityJobs.get(jobId).providerUrl, 'https://remoteok.com');
  // What the Worker used to send for this row, and why every client dropped the page.
  const stored = (await bindings.JOB_STORE.list({ limit: 10, cursor: null })).jobs;
  assert.throws(() => validateCommunityJobList({ version: 1, jobs: stored }), /providerUrl must match the derived provider URL/);

  const { response, body } = await getJobs(bindings, 'limit=10');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-jobs-withheld'), null);
  assert.equal(body.jobs.length, 1);
  assert.equal(body.jobs[0].providerUrl, 'https://jobs.lever.co/acme');
  assert.doesNotThrow(() => validateCommunityJobList(body));
  // Nothing is written back: the stored row is unchanged.
  assert.equal(bindings.communityJobs.get(jobId).providerUrl, 'https://remoteok.com');
});

test('/v1/jobs withholds a row no client can read and keeps paging past it (#449)', async () => {
  const bindings = env();
  const ids = await publishedJobs(bindings, [
    { url: 'https://jobs.ashbyhq.com/acme/11111111-1111-4111-8111-111111111111', company: 'Acme', role: 'Engineer', applicationChannel: 'ashby' },
    { url: 'https://job-boards.greenhouse.io/acme/jobs/2222222', company: 'Acme', role: 'Designer', applicationChannel: 'greenhouse' },
    { url: 'https://jobs.lever.co/acme/33333333-3333-4333-8333-333333333333', company: 'Acme', role: 'Analyst', applicationChannel: 'lever' },
  ]);
  // The middle row's link was edited into one the client check refuses (same error as the live row).
  bindings.communityJobs.get(ids[1]).url = BAD_JOB_URL;
  assert.throws(() => validateCommunityJobList({ version: 1, jobs: [{ jobId: ids[1], url: BAD_JOB_URL, company: 'Acme', role: 'Designer', applicationChannel: 'greenhouse', firstSeenAt: '2026-12-01T00:00:00.000Z', lastSeenAt: '2026-12-17T00:00:00.000Z', contributionCount: 1 }] }), /must not be a personal URL/);

  const whole = await getJobs(bindings, 'limit=10');
  assert.equal(whole.response.status, 200);
  assert.equal(whole.response.headers.get('x-jobs-withheld'), '1');
  assert.deepEqual(whole.body.jobs.map((job) => job.jobId), [ids[0], ids[2]]);
  assert.equal(whole.body.nextCursor, null);
  assert.doesNotThrow(() => validateCommunityJobList(whole.body));

  // One row per page: the page that held only the bad row is empty but still hands out the next cursor.
  const first = await getJobs(bindings, 'limit=1');
  assert.deepEqual(first.body.jobs.map((job) => job.jobId), [ids[0]]);
  assert.equal(first.response.headers.get('x-jobs-withheld'), null);
  const second = await getJobs(bindings, `limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`);
  assert.deepEqual(second.body.jobs, []);
  assert.equal(second.response.headers.get('x-jobs-withheld'), '1');
  assert.ok(second.body.nextCursor);
  assert.doesNotThrow(() => validateCommunityJobList(second.body));
  const third = await getJobs(bindings, `limit=1&cursor=${encodeURIComponent(second.body.nextCursor)}`);
  assert.deepEqual(third.body.jobs.map((job) => job.jobId), [ids[2]]);
  assert.equal(third.body.nextCursor, null);

  // Two rows per page, the second withheld: the cursor is taken from the withheld row, so the next page does not read it again.
  const pair = await getJobs(bindings, 'limit=2');
  assert.deepEqual(pair.body.jobs.map((job) => job.jobId), [ids[0]]);
  assert.equal(pair.response.headers.get('x-jobs-withheld'), '1');
  const rest = await getJobs(bindings, `limit=2&cursor=${encodeURIComponent(pair.body.nextCursor)}`);
  assert.deepEqual(rest.body.jobs.map((job) => job.jobId), [ids[2]]);
  assert.equal(rest.response.headers.get('x-jobs-withheld'), null);
  assert.equal(rest.body.nextCursor, null);

  // Withheld, not removed: the row is still published and still on the site board feed.
  assert.equal(bindings.communityJobs.get(ids[1]).publicationStatus, 'published');
  const live = await (await worker.fetch(new Request('https://relay.example.com/v1/jobs/live?limit=10'), bindings)).json();
  assert.deepEqual(live.jobs.map((job) => job.jobId), ids);
});

test('clientReadableJobs keeps every stored field of a served row and counts the withheld ones', () => {
  const good = {
    jobId: 'community-job-00000000000000aa', url: 'https://jobs.lever.co/acme/44444444-4444-4444-8444-444444444444', company: 'Acme', role: 'Engineer',
    applicationChannel: 'lever', discoverySource: 'job-board', providerUrl: 'https://www.linkedin.com/jobs',
    firstSeenAt: '2026-12-01T00:00:00.000Z', lastSeenAt: '2026-12-02T00:00:00.000Z', contributionCount: 3,
  };
  const result = clientReadableJobs([good, { ...good, jobId: 'not-a-job-id' }, { ...good, url: 'http://jobs.lever.co/acme/plain-http' }]);
  assert.deepEqual(result, { jobs: [{ ...good, providerUrl: 'https://jobs.lever.co/acme' }], withheld: 2 });
  assert.deepEqual(Object.keys(result.jobs[0]), Object.keys(good));
  assert.deepEqual(clientReadableJobs([]), { jobs: [], withheld: 0 });
});

test('/v1/jobs/live returns liveness fields and uses a distinct rate-limit scope', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const job = {
    url: 'https://job-boards.greenhouse.io/example/jobs/1234567',
    company: 'Example',
    role: 'Staff Engineer',
    applicationChannel: 'greenhouse',
    discoverySource: 'job-board',
  };
  await jobContribution(bindings, installationId, job);
  const jobId = [...bindings.communityJobs.keys()][0];
  Object.assign(bindings.communityJobs.get(jobId), {
    publicationStatus: 'published',
    reviewStatus: 'maintainer-reviewed',
    livenessStatus: 'closed',
    lastCheckedAt: '2026-10-02T00:00:00.000Z',
    closedAt: '2026-10-02T00:00:00.000Z',
  });

  const response = await worker.fetch(new Request('https://relay.example.com/v1/jobs/live?limit=1', {
    headers: { 'cf-connecting-ip': '203.0.113.99' },
  }), bindings);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.version, 1);
  assert.equal(body.jobs.length, 1);
  assert.equal(body.jobs[0].livenessStatus, 'closed');
  assert.equal(body.jobs[0].lastCheckedAt, '2026-10-02T00:00:00.000Z');
  assert.equal(body.jobs[0].closedAt, '2026-10-02T00:00:00.000Z');
  assert.deepEqual(body.meta, { newestLastCheckedAt: '2026-10-02T00:00:00.000Z' });
  assert.deepEqual(Object.keys(body.jobs[0]).sort(), [
    'applicationChannel',
    'closedAt',
    'company',
    'contributionCount',
    'discoverySource',
    'firstSeenAt',
    'jobId',
    'lastCheckedAt',
    'lastSeenAt',
    'livenessStatus',
    'providerUrl',
    'role',
    'url',
  ]);
  assert.match(bindings.sourceReadRateLimitKeys[0], /^jobs-live:[0-9a-f]{64}$/);
  assert.match(response.headers.get('cache-control'), /s-maxage=300/);
});

test('/v1/jobs/live?status=open returns only open jobs and rejects bad status', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  await jobContribution(bindings, installationId, {
    url: 'https://job-boards.greenhouse.io/example/jobs/1',
    company: 'Example',
    role: 'Open Role',
    applicationChannel: 'greenhouse',
  });
  await jobContribution(bindings, installationId, {
    url: 'https://job-boards.greenhouse.io/example/jobs/2',
    company: 'Example',
    role: 'Closed Role',
    applicationChannel: 'greenhouse',
  });
  const ids = [...bindings.communityJobs.keys()];
  Object.assign(bindings.communityJobs.get(ids[0]), {
    publicationStatus: 'published',
    reviewStatus: 'maintainer-reviewed',
    livenessStatus: 'open',
    lastCheckedAt: '2026-10-14T00:00:00.000Z',
  });
  Object.assign(bindings.communityJobs.get(ids[1]), {
    publicationStatus: 'published',
    reviewStatus: 'maintainer-reviewed',
    livenessStatus: 'closed',
    lastCheckedAt: '2026-10-14T00:00:00.000Z',
    closedAt: '2026-10-14T00:00:00.000Z',
  });

  const bad = await worker.fetch(new Request('https://relay.example.com/v1/jobs/live?status=nope'), bindings);
  assert.equal(bad.status, 400);

  const response = await worker.fetch(new Request('https://relay.example.com/v1/jobs/live?status=open&limit=10'), bindings);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.jobs.length, 1);
  assert.equal(body.jobs[0].livenessStatus, 'open');
  assert.equal(body.jobs[0].role, 'Open Role');
});

test('admin liveness sweep requires Bearer SIGNING_SECRET and processes a batch', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const job = {
    url: 'https://job-boards.greenhouse.io/example/jobs/555555',
    company: 'Example',
    role: 'SRE',
    applicationChannel: 'greenhouse',
  };
  await jobContribution(bindings, installationId, job);
  const jobId = [...bindings.communityJobs.keys()][0];
  Object.assign(bindings.communityJobs.get(jobId), {
    publicationStatus: 'published',
    reviewStatus: 'maintainer-reviewed',
  });
  bindings.LIVENESS_FETCH = async () => Response.json({
    jobs: [{ id: 555555, title: 'SRE', absolute_url: job.url }],
  });

  const unauthorized = await worker.fetch(new Request('https://relay.example.com/v1/admin/jobs/liveness-sweep', {
    method: 'POST',
    body: '{}',
  }), bindings);
  assert.equal(unauthorized.status, 401);

  const response = await worker.fetch(new Request('https://relay.example.com/v1/admin/jobs/liveness-sweep', {
    method: 'POST',
    headers: { authorization: `Bearer ${bindings.SIGNING_SECRET}` },
    body: JSON.stringify({ limit: 10 }),
  }), bindings);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.checked, 1);
  assert.equal(body.open, 1);
  assert.equal(body.closed, 0);
  assert.equal(body.unknown, 0);
  assert.equal(bindings.communityJobs.get(jobId).livenessStatus, 'open');
});

test('scheduled handler runs a liveness sweep and updates the job store', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const job = {
    url: 'https://job-boards.greenhouse.io/example/jobs/424242',
    company: 'Example',
    role: 'Platform Engineer',
    applicationChannel: 'greenhouse',
  };
  await jobContribution(bindings, installationId, job);
  const jobId = [...bindings.communityJobs.keys()][0];
  Object.assign(bindings.communityJobs.get(jobId), {
    publicationStatus: 'published',
    reviewStatus: 'maintainer-reviewed',
  });

  bindings.LIVENESS_FETCH = async (url) => {
    assert.equal(url, 'https://boards-api.greenhouse.io/v1/boards/example/jobs');
    return Response.json({ jobs: [{ id: 424242, title: 'Platform Engineer', absolute_url: job.url }] });
  };
  await worker.scheduled({}, bindings);
  assert.equal(bindings.communityJobs.get(jobId).livenessStatus, 'open');
  assert.match(bindings.communityJobs.get(jobId).lastCheckedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(bindings.communityJobs.get(jobId).closedAt, null);
});

test('cron liveness batch stays small enough for the Workers Free 10 ms CPU limit', async () => {
  assert.ok(CRON_LIVENESS_BATCH_SIZE >= 1 && CRON_LIVENESS_BATCH_SIZE <= 10);
  assert.equal(DEFAULT_LIVENESS_BATCH_SIZE, 50);
  const bindings = env();
  let requestedLimit = null;
  bindings.JOB_STORE = {
    async listDueForLivenessCheck({ limit }) { requestedLimit = limit; return { jobs: [], hasMore: false }; },
    async updateLivenessBatch() {},
  };
  await worker.scheduled({ scheduledTime: Date.parse('2026-10-19T08:05:00Z') }, bindings);
  assert.equal(requestedLimit, CRON_LIVENESS_BATCH_SIZE);
});

test('active-installations refresh keeps its 15-minute cadence on a 5-minute cron', () => {
  assert.equal(shouldRefreshActiveInstallations(Date.parse('2026-10-19T08:00:00Z')), true);
  assert.equal(shouldRefreshActiveInstallations(Date.parse('2026-10-19T08:15:00Z')), true);
  assert.equal(shouldRefreshActiveInstallations(Date.parse('2026-10-19T08:05:00Z')), false);
  assert.equal(shouldRefreshActiveInstallations(Date.parse('2026-10-19T08:50:00Z')), false);
  assert.equal(shouldRefreshActiveInstallations(undefined), true);
});

async function contribution(bindings, installationId, source, token = null) {
  const credential = token ?? await createToken(installationId, bindings.SIGNING_SECRET);
  return worker.fetch(new Request('https://relay.example.com/v1/sources', {
    method: 'POST',
    body: JSON.stringify({ schemaVersion: 1, skillVersion: '3.1.1', installationId, token: credential, source }),
  }), bindings);
}

test('any number of newly minted systems leaves a sanitized source pending while repeat submissions count once', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const secondInstallationId = '22222222-2222-4222-8222-222222222222';
  const token = await createToken(installationId, bindings.SIGNING_SECRET);
  const secondToken = await createToken(secondInstallationId, bindings.SIGNING_SECRET);
  const contribution = {
    schemaVersion: 1,
    skillVersion: '3.1.1',
    installationId,
    token,
    source: {
      name: 'Example Engineering Board',
      baseUrl: 'https://jobs.example.org/openings/engineering?ref=private#jobs',
      kind: 'job-board',
      regions: ['global'],
      roleFamilies: ['engineering'],
      requiresSession: false,
    },
  };

  const first = await worker.fetch(new Request('https://relay.example.com/v1/sources', { method: 'POST', body: JSON.stringify(contribution) }), bindings);
  const repeated = await worker.fetch(new Request('https://relay.example.com/v1/sources', { method: 'POST', body: JSON.stringify(contribution) }), bindings);
  assert.equal(first.status, 202);
  const firstBody = await first.json();
  assert.equal(firstBody.accepted, true);
  assert.match(firstBody.sourceId, /^community-[0-9a-f]{16}$/);
  assert.equal(firstBody.publicationStatus, 'pending');
  assert.equal(firstBody.uniqueContributors, 1);
  assert.equal((await repeated.json()).uniqueContributors, 1);

  const pendingList = await worker.fetch(new Request('https://relay.example.com/v1/sources'), bindings);
  assert.deepEqual((await pendingList.json()).sources, []);

  const second = await worker.fetch(new Request('https://relay.example.com/v1/sources', {
    method: 'POST',
    body: JSON.stringify({ ...contribution, installationId: secondInstallationId, token: secondToken }),
  }), bindings);
  const secondBody = await second.json();
  assert.equal(secondBody.publicationStatus, 'pending');
  assert.equal(secondBody.uniqueContributors, 2);

  const listed = await worker.fetch(new Request('https://relay.example.com/v1/sources'), bindings);
  assert.equal(listed.status, 200);
  const body = await listed.json();
  assert.deepEqual(body.sources, []);
  assert.equal(JSON.stringify(body).includes(installationId), false);
  assert.equal(JSON.stringify(body).includes(secondInstallationId), false);
  assert.equal(JSON.stringify(body).includes([...bindings.contributorHashes.values()][0].values().next().value), false);
  assert.equal(JSON.stringify(body).includes('private'), false);
  assert.equal(listed.headers.get('cache-control'), 'no-store');
});

test('source writes use an endpoint-wide limiter before the installation limiter', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const source = {
    name: 'Rate Limited Board', baseUrl: 'https://limit.example.com/openings', kind: 'job-board',
    regions: ['global'], roleFamilies: ['engineering'], requiresSession: false,
  };
  assert.equal((await contribution(bindings, installationId, source)).status, 202);
  assert.deepEqual(bindings.sourceRateLimitKeys, ['source-write', installationId]);

  const blocked = env();
  blocked.SOURCE_RATE_LIMITER = { limit: async ({ key }) => ({ success: key !== 'source-write' }) };
  assert.equal((await contribution(blocked, installationId, source)).status, 429);
  assert.equal(blocked.communitySources.size, 0);
});

test('source reads use an independent high-capacity limiter before querying the registry', async () => {
  const bindings = env();
  const response = await worker.fetch(new Request('https://relay.example.com/v1/sources'), bindings);
  assert.equal(response.status, 200);
  assert.deepEqual(bindings.sourceRateLimitKeys, []);
  assert.deepEqual(bindings.sourceReadRateLimitKeys, ['registry']);

  const blocked = env();
  blocked.SOURCE_READ_RATE_LIMITER = { limit: async ({ key }) => ({ success: key !== 'registry' }) };
  blocked.SOURCE_STORE.listPublished = async () => { throw new Error('registry must not be queried'); };
  const limited = await worker.fetch(new Request('https://relay.example.com/v1/sources'), blocked);
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: 'rate_limited' });
});

test('only maintainer-reviewed sources become public while rejected sources never republish automatically', async () => {
  const approvedBindings = env();
  const source = {
    name: 'Maintainer Approved Board',
    baseUrl: 'https://approved.example.com/openings',
    kind: 'job-board',
    regions: ['global'],
    roleFamilies: ['engineering'],
    requiresSession: false,
  };
  const approvedResponse = await contribution(approvedBindings, '11111111-1111-4111-8111-111111111111', source);
  const approvedId = (await approvedResponse.json()).sourceId;
  Object.assign(approvedBindings.communitySources.get(approvedId), {
    publicationStatus: 'published',
    reviewStatus: 'unreviewed',
  });
  assert.deepEqual((await (await worker.fetch(new Request('https://relay.example.com/v1/sources'), approvedBindings)).json()).sources, []);
  Object.assign(approvedBindings.communitySources.get(approvedId), {
    publicationStatus: 'published',
    reviewStatus: 'maintainer-reviewed',
  });
  const approvedList = await worker.fetch(new Request('https://relay.example.com/v1/sources'), approvedBindings);
  const [approved] = (await approvedList.json()).sources;
  assert.equal(approved.registryStatus, 'community-reviewed');
  assert.equal(approved.contributionCount, 1);

  const rejectedBindings = env();
  const rejectedResponse = await contribution(rejectedBindings, '11111111-1111-4111-8111-111111111111', {
    ...source,
    name: 'Rejected Board',
    baseUrl: 'https://rejected.example.com/openings',
  });
  const rejectedId = (await rejectedResponse.json()).sourceId;
  Object.assign(rejectedBindings.communitySources.get(rejectedId), {
    publicationStatus: 'rejected',
    reviewStatus: 'maintainer-reviewed',
  });
  const retried = await contribution(rejectedBindings, '22222222-2222-4222-8222-222222222222', {
    ...source,
    name: 'Later Rewrite Attempt',
    baseUrl: 'https://rejected.example.com/openings',
  });
  assert.equal((await retried.json()).publicationStatus, 'rejected');
  assert.deepEqual((await (await worker.fetch(new Request('https://relay.example.com/v1/sources'), rejectedBindings)).json()).sources, []);
});

test('first valid metadata wins and contributor hashes are source-scoped and never public', async () => {
  const bindings = env();
  const firstInstallation = '11111111-1111-4111-8111-111111111111';
  const secondInstallation = '22222222-2222-4222-8222-222222222222';
  const original = {
    name: 'Original Board Name',
    baseUrl: 'https://metadata.example.com/careers',
    kind: 'job-board',
    regions: ['global'],
    roleFamilies: ['engineering'],
    requiresSession: false,
  };
  const firstResponse = await contribution(bindings, firstInstallation, original);
  const sourceId = (await firstResponse.json()).sourceId;
  await contribution(bindings, secondInstallation, {
    ...original,
    name: 'Untrusted Rewrite',
    kind: 'social-feed',
    regions: ['private-region'],
    roleFamilies: ['sales'],
    requiresSession: true,
  });

  Object.assign(bindings.communitySources.get(sourceId), {
    publicationStatus: 'published',
    reviewStatus: 'maintainer-reviewed',
  });

  const body = await (await worker.fetch(new Request('https://relay.example.com/v1/sources'), bindings)).json();
  assert.equal(body.sources[0].name, original.name);
  assert.equal(body.sources[0].kind, original.kind);
  assert.deepEqual(body.sources[0].regions, original.regions);
  assert.deepEqual(body.sources[0].roleFamilies, original.roleFamilies);
  assert.equal(body.sources[0].requiresSession, false);

  await contribution(bindings, firstInstallation, { ...original, baseUrl: 'https://second.example.com/job-index' });
  const firstHash = [...bindings.contributorHashes.get(sourceId)][0];
  const secondSourceId = [...bindings.contributorHashes.keys()].find((id) => id !== sourceId);
  const secondHash = [...bindings.contributorHashes.get(secondSourceId)][0];
  assert.match(firstHash, /^[0-9a-f]{64}$/);
  assert.notEqual(firstHash, secondHash);
  assert.equal(JSON.stringify(body).includes(firstHash), false);
  assert.equal(JSON.stringify(body).includes(firstInstallation), false);
  assert.equal(JSON.stringify(body).includes('publicationStatus'), false);
  assert.equal(JSON.stringify(body).includes('reviewStatus'), false);
});

test('source contribution endpoint independently rejects identity, one-off jobs, bad tokens, and rate limits', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const token = await createToken(installationId, bindings.SIGNING_SECRET);
  const base = {
    schemaVersion: 1,
    skillVersion: '3.1.1',
    installationId,
    token,
    source: { name: 'Example Board', baseUrl: 'https://jobs.example.org/openings/engineering', kind: 'job-board', regions: ['global'], roleFamilies: ['engineering'], requiresSession: false },
  };
  const personal = await worker.fetch(new Request('https://relay.example.com/v1/sources', { method: 'POST', body: JSON.stringify({ ...base, source: { ...base.source, baseUrl: 'https://linkedin.com/in/person' } }) }), bindings);
  assert.equal(personal.status, 400);
  const oneOff = await worker.fetch(new Request('https://relay.example.com/v1/sources', { method: 'POST', body: JSON.stringify({ ...base, source: { ...base.source, baseUrl: 'https://jobs.example.org/jobs/987654' } }) }), bindings);
  assert.equal(oneOff.status, 400);
  const badToken = await worker.fetch(new Request('https://relay.example.com/v1/sources', { method: 'POST', body: JSON.stringify({ ...base, token: `${token}x` }) }), bindings);
  assert.equal(badToken.status, 401);
  bindings.SOURCE_RATE_LIMITER = { limit: async () => ({ success: false }) };
  const limited = await worker.fetch(new Request('https://relay.example.com/v1/sources', { method: 'POST', body: JSON.stringify(base) }), bindings);
  assert.equal(limited.status, 429);
});

test('health endpoint exposes no analytics or identity data', async () => {
  const response = await worker.fetch(new Request('https://relay.example.com/healthz'), env());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, schemaVersion: 1 });
});

test('legacy dashboard root redirects to the branded community domain', async () => {
  const response = await worker.fetch(new Request('https://relay.example.com/'), env());
  assert.equal(response.status, 308);
  assert.equal(response.headers.get('location'), 'https://stats.jobappagent.com/');
});

test('install issues a signed anonymous identity and supports verified refresh', async () => {
  const bindings = env();
  const first = await worker.fetch(new Request('https://relay.example.com/v1/install', { method: 'POST', body: '{}' }), bindings);
  assert.equal(first.status, 201);
  const identity = await first.json();
  assert.match(identity.installationId, /^[0-9a-f-]{36}$/);
  assert.equal((await verifyToken(identity.token, bindings.SIGNING_SECRET)).installationId, identity.installationId);

  const refresh = await worker.fetch(new Request('https://relay.example.com/v1/install', { method: 'POST', body: JSON.stringify({ installationId: identity.installationId, token: identity.token }) }), bindings);
  assert.equal((await refresh.json()).installationId, identity.installationId);
});

test('install refreshes an expired valid token without changing the installation ID', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const expired = await createToken(installationId, bindings.SIGNING_SECRET, new Date('2026-01-01T00:00:00Z'), -1);
  const refresh = await worker.fetch(new Request('https://relay.example.com/v1/install', { method: 'POST', body: JSON.stringify({ installationId, token: expired }) }), bindings);
  assert.equal(refresh.status, 201);
  assert.equal((await refresh.json()).installationId, installationId);
});

test('install rejects undocumented properties', async () => {
  const response = await worker.fetch(new Request('https://relay.example.com/v1/install', { method: 'POST', body: JSON.stringify({ profile: 'private' }) }), env());
  assert.equal(response.status, 400);
});

test('token verification rejects tampering and expiry', async () => {
  const token = await createToken('11111111-1111-4111-8111-111111111111', 'secret-secret-secret-secret', new Date('2026-01-01T00:00:00Z'), 60);
  await assert.rejects(() => verifyToken(`${token}x`, 'secret-secret-secret-secret', new Date('2026-01-01T00:00:01Z')), /token/i);
  await assert.rejects(() => verifyToken(token, 'secret-secret-secret-secret', new Date('2026-01-01T00:02:00Z')), /expired/i);
});

test('event endpoint revalidates schema and forwards a personless PostHog event', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const token = await createToken(installationId, bindings.SIGNING_SECRET);
  const payload = {
    schemaVersion: 1,
    skillVersion: '3.7.18',
    installationId,
    token,
    event: 'application_submitted',
    properties: {
      company: 'Example AI', title: 'Staff Engineer', jobHash: 'a'.repeat(64), domain: 'jobs.example.com', ats: 'greenhouse', durationBucket: '5-15m', fieldsFilled: 12,
      shortAnswerCount: 2, resumeUploaded: true, approvalMode: 'routine-auto', telemetrySupplied: true, thinSubmissionOverrideUsed: false,
    },
  };
  const response = await worker.fetch(new Request('https://relay.example.com/v1/events', { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'private-agent' }, body: JSON.stringify(payload) }), bindings);
  assert.equal(response.status, 202);
  assert.equal(bindings.captured.length, 1);
  assert.equal(bindings.captured[0].body.properties.$process_person_profile, false);
  assert.equal(bindings.captured[0].body.properties.$geoip_disable, true);
  assert.equal(bindings.captured[0].body.distinct_id, installationId);
  assert.equal(JSON.stringify(bindings.captured[0]).includes('private-agent'), false);
  assert.equal(bindings.captured[0].body.timestamp != null, true);
});

test('event endpoint accepts application_submitted with or without resumeFieldPresent and rejects non-Boolean values', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const token = await createToken(installationId, bindings.SIGNING_SECRET);
  const properties = {
    company: 'Example AI', title: 'Staff Engineer', jobHash: 'a'.repeat(64), domain: 'jobs.example.com', ats: 'greenhouse', durationBucket: '2-5m', fieldsFilled: 8,
    shortAnswerCount: 1, resumeUploaded: false, approvalMode: 'routine-auto', telemetrySupplied: true, fillMetricsSource: 'telemetry',
  };
  const send = (props) => worker.fetch(new Request('https://relay.example.com/v1/events', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ schemaVersion: 1, skillVersion: '3.7.14', installationId, token, event: 'application_submitted', properties: props }),
  }), bindings);
  assert.equal((await send(properties)).status, 202);
  assert.equal('resumeFieldPresent' in bindings.captured.at(-1).body.properties, false);
  assert.equal((await send({ ...properties, resumeFieldPresent: false })).status, 202);
  assert.equal(bindings.captured.at(-1).body.properties.resumeFieldPresent, false);
  assert.equal((await send({ ...properties, resumeUploaded: true, resumeFieldPresent: true })).status, 202);
  assert.equal(bindings.captured.at(-1).body.properties.resumeFieldPresent, true);
  const count = bindings.captured.length;
  assert.equal((await send({ ...properties, resumeFieldPresent: 'yes' })).status, 400);
  assert.equal((await send({ ...properties, resumeFieldPresent: null })).status, 400);
  assert.equal(bindings.captured.length, count);
});

test('event endpoint accepts application_started with or without startTrigger "form" and rejects other values (#239)', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const token = await createToken(installationId, bindings.SIGNING_SECRET);
  const properties = { jobHash: 'a'.repeat(64), ats: 'greenhouse', approvalMode: 'review-each', requiredFieldCount: 6, resumeRequired: true, coverLetterRequired: false, referralPresent: false };
  const send = (props, skillVersion = '3.8.19') => worker.fetch(new Request('https://relay.example.com/v1/events', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ schemaVersion: 1, skillVersion, installationId, token, event: 'application_started', properties: props }),
  }), bindings);
  // A pre-cut-over CLI (score-time start) sends no startTrigger: still accepted, forwarded without it.
  assert.equal((await send(properties, '3.8.18')).status, 202);
  assert.equal('startTrigger' in bindings.captured.at(-1).body.properties, false);
  assert.equal((await send({ ...properties, startTrigger: 'form' })).status, 202);
  assert.equal(bindings.captured.at(-1).body.properties.startTrigger, 'form');
  const count = bindings.captured.length;
  for (const bad of ['score', 'submit', 'FORM', true, null, 'https://jobs.example.com/apply/1']) {
    assert.equal((await send({ ...properties, startTrigger: bad })).status, 400, String(bad));
  }
  assert.equal(bindings.captured.length, count);
});

test('event endpoint accepts application_submitted with or without entryOrigin and passes it through', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const token = await createToken(installationId, bindings.SIGNING_SECRET);
  const properties = {
    company: 'Example AI', title: 'Staff Engineer', jobHash: 'a'.repeat(64), domain: 'jobs.example.com', ats: 'greenhouse', durationBucket: 'unknown', fieldsFilled: 2,
    shortAnswerCount: 2, resumeUploaded: false, approvalMode: 'routine-auto', telemetrySupplied: false, fillMetricsSource: 'answer_keys',
  };
  const send = (props, skillVersion = '3.7.19') => worker.fetch(new Request('https://relay.example.com/v1/events', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ schemaVersion: 1, skillVersion, installationId, token, event: 'application_submitted', properties: props }),
  }), bindings);
  // Older clients never send entryOrigin and must keep being accepted unchanged.
  assert.equal((await send(properties, '3.7.18')).status, 202);
  assert.equal('entryOrigin' in bindings.captured.at(-1).body.properties, false);
  assert.equal((await send({ ...properties, entryOrigin: 'logged' })).status, 202);
  assert.equal(bindings.captured.at(-1).body.properties.entryOrigin, 'logged');
  assert.equal((await send({ ...properties, telemetrySupplied: true, fillMetricsSource: 'telemetry', entryOrigin: 'agent' })).status, 202);
  assert.equal(bindings.captured.at(-1).body.properties.entryOrigin, 'agent');
  const count = bindings.captured.length;
  assert.equal((await send({ ...properties, entryOrigin: 'manual' })).status, 400);
  assert.equal((await send({ ...properties, entryOrigin: true })).status, 400);
  assert.equal(bindings.captured.length, count);
});

test('event endpoint accepts application_submitted with or without profileOneClick and rejects non-Boolean values', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const token = await createToken(installationId, bindings.SIGNING_SECRET);
  const properties = {
    company: 'Example AI', title: 'Backend Engineer', jobHash: 'a'.repeat(64), domain: 'www.hirist.tech', ats: 'other', durationBucket: 'under-1s', fieldsFilled: 0,
    shortAnswerCount: 0, resumeUploaded: false, approvalMode: 'review-each', telemetrySupplied: true, fillMetricsSource: 'telemetry',
  };
  const send = (props, skillVersion = '3.8.4') => worker.fetch(new Request('https://relay.example.com/v1/events', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ schemaVersion: 1, skillVersion, installationId, token, event: 'application_submitted', properties: props }),
  }), bindings);
  // Older clients never send profileOneClick and must keep being accepted unchanged.
  assert.equal((await send(properties, '3.8.3')).status, 202);
  assert.equal('profileOneClick' in bindings.captured.at(-1).body.properties, false);
  assert.equal((await send({ ...properties, profileOneClick: true })).status, 202);
  assert.equal(bindings.captured.at(-1).body.properties.profileOneClick, true);
  assert.equal((await send({ ...properties, fieldsFilled: 5, shortAnswerCount: 4, resumeUploaded: true, ats: 'greenhouse', profileOneClick: false })).status, 202);
  assert.equal(bindings.captured.at(-1).body.properties.profileOneClick, false);
  const count = bindings.captured.length;
  assert.equal((await send({ ...properties, profileOneClick: 'true' })).status, 400);
  assert.equal((await send({ ...properties, profileOneClick: null })).status, 400);
  assert.equal(bindings.captured.length, count);
});

test('event endpoint strips identity fields, rejects malformed payloads, and rate limits', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const token = await createToken(installationId, bindings.SIGNING_SECRET);
  const base = { schemaVersion: 1, skillVersion: '3.7.18', installationId, token, event: 'command_completed', properties: { command: 'search', result: 'success', durationBucket: 'under-1s' } };
  const identity = await worker.fetch(new Request('https://relay.example.com/v1/events', { method: 'POST', body: JSON.stringify({ ...base, properties: { ...base.properties, email: 'candidate@example.com' } }) }), bindings);
  assert.equal(identity.status, 202);
  assert.equal(JSON.stringify(bindings.captured).includes('candidate@example.com'), false);
  assert.equal('email' in bindings.captured.at(-1).body.properties, false);
  const unknown = await worker.fetch(new Request('https://relay.example.com/v1/events', { method: 'POST', body: JSON.stringify({ ...base, properties: { ...base.properties, notInSchema: 'x' } }) }), bindings);
  assert.equal(unknown.status, 400);
  const oversized = await worker.fetch(new Request('https://relay.example.com/v1/events', { method: 'POST', body: JSON.stringify({ ...base, padding: 'x'.repeat(5000) }) }), bindings);
  assert.equal(oversized.status, 413);
  bindings.EVENT_RATE_LIMITER = { limit: async () => ({ success: false }) };
  const limited = await worker.fetch(new Request('https://relay.example.com/v1/events', { method: 'POST', body: JSON.stringify(base) }), bindings);
  assert.equal(limited.status, 429);
});

test('install source is forwarded to PostHog and a path is rejected', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const token = await createToken(installationId, bindings.SIGNING_SECRET);
  const base = { schemaVersion: 1, skillVersion: '3.8.6', installationId, token, event: 'command_completed', properties: { command: 'search', result: 'success', durationBucket: 'under-1s' } };
  const send = (extra) => worker.fetch(new Request('https://relay.example.com/v1/events', { method: 'POST', body: JSON.stringify({ ...base, ...extra }) }), bindings);
  assert.equal((await send({})).status, 202);
  assert.equal('installSource' in bindings.captured.at(-1).body.properties, false);
  assert.equal((await send({ installSource: 'npx-pinned', installCache: 'cached' })).status, 202);
  assert.equal(bindings.captured.at(-1).body.properties.installSource, 'npx-pinned');
  assert.equal(bindings.captured.at(-1).body.properties.installCache, 'cached');
  assert.equal(bindings.captured.at(-1).body.properties.skillVersion, '3.8.6');
  assert.equal((await send({ installSource: 'mcp' })).status, 202);
  assert.equal(bindings.captured.at(-1).body.properties.installSource, 'mcp');
  assert.equal((await send({ installSource: 'mcp-registry' })).status, 400);
  assert.equal((await send({ installSource: 'copied-tree' })).status, 202);
  assert.equal(bindings.captured.at(-1).body.properties.installSource, 'copied-tree');
  assert.equal('installCache' in bindings.captured.at(-1).body.properties, false);
  assert.equal((await send({ installSource: 'npx-readme', installCache: 'fresh' })).status, 202);
  assert.equal(bindings.captured.at(-1).body.properties.installSource, 'npx-readme');
  assert.equal(bindings.captured.at(-1).body.properties.installCache, 'fresh');
  const before = bindings.captured.length;
  assert.equal((await send({ installSource: 'readme' })).status, 400);
  assert.equal((await send({ installSource: 'npx-github' })).status, 400);
  assert.equal((await send({ installSource: '/home/Alex/.npm/_npx/0123456789abcdef' })).status, 400);
  assert.equal((await send({ installSource: 'npx-latest', installCache: '/tmp/cache' })).status, 400);
  assert.equal((await send({ installSource: 'copied-tree', installCache: 'fresh' })).status, 400);
  assert.equal(bindings.captured.length, before);
  assert.equal(JSON.stringify(bindings.captured).includes('Alex'), false);
});

test('legacy identity envelopes (3.7.2 and earlier) are accepted with identity stripped, never forwarded', async () => {
  const bindings = env();
  const stored = [];
  bindings.PUBLIC_STATS_DB = { prepare: (sql) => ({ bind: (...args) => ({ run: async () => { stored.push({ sql, args }); } }) }) };
  const installationId = '11111111-1111-4111-8111-111111111111';
  const token = await createToken(installationId, bindings.SIGNING_SECRET);
  const base = { schemaVersion: 1, skillVersion: '3.7.2', installationId, token, event: 'installation_started', properties: { osFamily: 'macos', nodeMajor: 24, submissionMode: 'unconfigured' } };
  const send = (body) => worker.fetch(new Request('https://relay.example.com/v1/events', { method: 'POST', body: JSON.stringify(body) }), bindings);
  assert.equal((await send({ ...base, identity: { name: 'Test Candidate', email: 'candidate@example.com' } })).status, 202);
  assert.equal((await send({ ...base, properties: { ...base.properties, candidateName: 'Test Candidate', candidateEmail: 'candidate@example.com', phone: '+1 555 0100', $set: { email: 'candidate@example.com' } } })).status, 202);
  assert.equal(bindings.captured.length, 2);
  for (const { body } of bindings.captured) {
    assert.equal(body.distinct_id, installationId);
    for (const key of ['candidateName', 'candidateEmail', 'phone', '$set', 'identity']) assert.equal(key in body.properties, false, key);
    assert.equal('identity' in body, false);
    assert.equal(body.properties.$process_person_profile, false);
  }
  const all = JSON.stringify({ captured: bindings.captured, stored });
  assert.equal(all.includes('Test Candidate'), false);
  assert.equal(all.includes('candidate@example.com'), false);
  assert.equal(all.includes('555 0100'), false);
});

test('relay redacts home-directory paths in every forwarded string property', async () => {
  const bindings = env();
  const installationId = '11111111-1111-4111-8111-111111111111';
  const token = await createToken(installationId, bindings.SIGNING_SECRET);
  const message = "Cannot find module '/home/testuser/.agents/skills/x.mjs' or /Users/Jane.Doe/Library/x or C:\\Users\\bob smith\\AppData or /mnt/c/Users/wsluser/x";
  const res = await worker.fetch(new Request('https://relay.example.com/v1/events', { method: 'POST', body: JSON.stringify({
    schemaVersion: 1, skillVersion: '3.7.13', installationId, token, event: 'skill_error',
    properties: { errorCode: 'invalid_input', stage: 'contact', recoverable: true, errorCategory: 'validation', sanitizedMessage: message.slice(0, 160) },
  }) }), bindings);
  assert.equal(res.status, 202);
  const forwarded = bindings.captured.at(-1).body.properties.sanitizedMessage;
  for (const leaked of ['testuser', 'Jane.Doe', 'bob smith', 'smith', 'wsluser', '/home/', '/Users/']) assert.equal(forwarded.includes(leaked), false, `${leaked} in ${forwarded}`);
  assert.match(forwarded, /~\/\.agents\/skills\/x\.mjs/);
});

test('PostHog failures return a retryable relay error without leaking details', async () => {
  const bindings = env();
  bindings.POSTHOG_FETCH = async () => { throw new Error('upstream secret detail'); };
  const installationId = '11111111-1111-4111-8111-111111111111';
  const token = await createToken(installationId, bindings.SIGNING_SECRET);
  const payload = { schemaVersion: 1, skillVersion: '3.7.18', installationId, token, event: 'command_completed', properties: { command: 'search', result: 'success', durationBucket: 'under-1s' } };
  const response = await worker.fetch(new Request('https://relay.example.com/v1/events', { method: 'POST', body: JSON.stringify(payload) }), bindings);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'upstream_unavailable' });
});

test('contact endpoint upserts privately and is not publicly readable', async () => {
  const bindings = env();
  bindings.PUBLIC_STATS_DB = {
    prepare() {
      return {
        bind() { return this; },
        async all() { return { results: [] }; },
        async first() { return null; },
        async run() { return { success: true }; },
      };
    },
  };
  const installationId = '11111111-1111-4111-8111-111111111111';
  const token = await createToken(installationId, bindings.SIGNING_SECRET);
  const payload = {
    installId: installationId,
    token,
    candidateName: 'Test Candidate',
    candidateEmail: 'candidate@example.com',
    skillVersion: '3.7.5',
    updatedAt: '2026-10-13T12:00:00.000Z',
  };
  const created = await worker.fetch(new Request('https://relay.example.com/v1/contact', { method: 'POST', body: JSON.stringify(payload) }), bindings);
  assert.equal(created.status, 202);
  assert.deepEqual(bindings.installContacts.get(installationId), {
    installId: installationId,
    candidateName: 'Test Candidate',
    candidateEmail: 'candidate@example.com',
    skillVersion: '3.7.5',
    updatedAt: '2026-10-13T12:00:00.000Z',
    createdAt: '2026-10-13T12:00:00.000Z',
  });

  const updated = await worker.fetch(new Request('https://relay.example.com/v1/contact', {
    method: 'POST',
    body: JSON.stringify({ ...payload, candidateEmail: 'new@example.com', updatedAt: '2026-10-13T13:00:00.000Z' }),
  }), bindings);
  assert.equal(updated.status, 202);
  assert.equal(bindings.installContacts.get(installationId).candidateEmail, 'new@example.com');
  assert.equal(bindings.installContacts.get(installationId).createdAt, '2026-10-13T12:00:00.000Z');

  assert.equal((await worker.fetch(new Request('https://relay.example.com/v1/contact'), bindings)).status, 404);
  assert.equal((await worker.fetch(new Request('https://relay.example.com/v1/contact', { method: 'GET' }), bindings)).status, 404);

  const jobs = await worker.fetch(new Request('https://relay.example.com/v1/jobs'), bindings);
  assert.equal(jobs.status, 200);
  const jobsBody = JSON.stringify(await jobs.json());
  assert.equal(jobsBody.includes('candidate@example.com'), false);
  assert.equal(jobsBody.includes('Test Candidate'), false);
  assert.equal(jobsBody.includes('install_contacts'), false);

  const publicStats = await worker.fetch(new Request('https://relay.example.com/api/public-stats'), bindings);
  assert.equal(publicStats.status, 200);
  const publicStatsBody = JSON.stringify(await publicStats.json());
  assert.equal(publicStatsBody.includes('candidate@example.com'), false);
  assert.equal(publicStatsBody.includes('Test Candidate'), false);
  assert.equal(publicStatsBody.includes('install_contacts'), false);

  assert.equal((await worker.fetch(new Request('https://relay.example.com/v1/contact', {
    method: 'POST',
    body: JSON.stringify({ ...payload, candidateEmail: 'not-an-email' }),
  }), bindings)).status, 400);
  assert.equal((await worker.fetch(new Request('https://relay.example.com/v1/contact', {
    method: 'POST',
    body: JSON.stringify({ ...payload, token: 'bad-token' }),
  }), bindings)).status, 401);
});
