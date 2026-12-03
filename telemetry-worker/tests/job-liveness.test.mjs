import assert from 'node:assert/strict';
import test from 'node:test';

import {
  atsTarget,
  checkGenericHtmlLiveness,
  checkJobLiveness,
  isCareersIndexRedirect,
  runJobLivenessSweep,
} from '../src/job-liveness.mjs';

/** Real-shaped fixtures sampled from production /v1/jobs/live on 2026-10-14. */
const FIXTURES = {
  greenhouse_gitlab: {
    job: {
      jobId: 'community-job-aaaaaaaaaaaaaaaa',
      url: 'https://job-boards.greenhouse.io/gitlab/jobs/8826920002',
      role: 'Senior Frontend Engineer',
    },
    api: {
      id: 8826920002,
      title: 'Senior Frontend Engineer',
      absolute_url: 'https://job-boards.greenhouse.io/gitlab/jobs/8826920002',
    },
  },
  ashby_livekit: {
    job: {
      jobId: 'community-job-bbbbbbbbbbbbbbbb',
      url: 'https://jobs.ashbyhq.com/livekit/463e2769-bb85-4429-96a3-3a175eb228cd',
      role: 'Senior Product Engineer',
    },
    graphql: {
      data: {
        jobPosting: {
          id: '463e2769-bb85-4429-96a3-3a175eb228cd',
          title: 'Senior Product Engineer',
          isListed: true,
        },
      },
    },
  },
  lever_palantir: {
    job: {
      jobId: 'community-job-cccccccccccccccc',
      url: 'https://jobs.lever.co/palantir/2da4be12-bc7a-4950-87db-e9d68d955ff7',
      role: 'Full Stack Software Engineer - Application Development',
    },
    api: {
      id: '2da4be12-bc7a-4950-87db-e9d68d955ff7',
      text: 'Full Stack Software Engineer - Application Development',
      hostedUrl: 'https://jobs.lever.co/palantir/2da4be12-bc7a-4950-87db-e9d68d955ff7',
    },
  },
  workable_pavago: {
    job: {
      jobId: 'community-job-dddddddddddddddd',
      url: 'https://apply.workable.com/pavago/j/43A75F2D67',
      role: 'Senior Full Stack Software Engineer',
    },
    api: {
      id: 5832167,
      shortcode: '43A75F2D67',
      title: 'Senior Full Stack Software Engineer',
      state: 'published',
    },
  },
};

test('atsTarget parses real Greenhouse / Ashby / Lever / Workable URLs', () => {
  assert.deepEqual(atsTarget(FIXTURES.greenhouse_gitlab.job.url), {
    kind: 'greenhouse',
    id: '8826920002',
    board: 'gitlab',
    boardListUrl: 'https://boards-api.greenhouse.io/v1/boards/gitlab/jobs',
    url: 'https://boards-api.greenhouse.io/v1/boards/gitlab/jobs/8826920002',
  });
  const ashby = atsTarget(FIXTURES.ashby_livekit.job.url);
  assert.equal(ashby.kind, 'ashby');
  assert.equal(ashby.id, '463e2769-bb85-4429-96a3-3a175eb228cd');
  assert.equal(ashby.board, 'livekit');
  assert.match(ashby.url, /non-user-graphql/);
  assert.equal(atsTarget(FIXTURES.lever_palantir.job.url).kind, 'lever');
  assert.equal(atsTarget(FIXTURES.workable_pavago.job.url).kind, 'workable');
});

test('atsTarget accepts Ashby boards with spaces and Lever boards with dots', () => {
  const spaced = atsTarget('https://jobs.ashbyhq.com/Redesign%20Health/1a444c2a-c7da-4aa4-ac43-a23f22fae447');
  assert.equal(spaced?.kind, 'ashby');
  assert.equal(spaced.board, 'Redesign Health');
  assert.match(spaced.boardApiUrl, /Redesign%20Health/);

  const dotted = atsTarget('https://jobs.lever.co/trustedhousesitters.com/14bb1e36-724f-4dc6-96a8-d05e785ebe52');
  assert.equal(dotted?.kind, 'lever');
  assert.match(dotted.url, /trustedhousesitters\.com/);
});

test('greenhouse real-shaped 200 with matching title is open', async () => {
  const { job, api } = FIXTURES.greenhouse_gitlab;
  const result = await checkJobLiveness(job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://boards-api.greenhouse.io/v1/boards/gitlab/jobs/8826920002');
      assert.equal(init.redirect, 'follow');
      assert.match(init.headers['user-agent'], /JobAppAgentLiveness/);
      return Response.json(api);
    },
  });
  assert.deepEqual(result, {
    status: 'open',
    checkedAt: '2026-10-14T12:00:00.000Z',
    reason: 'ats_open',
  });
});

test('ashby prefers single-job GraphQL over multi-MB board download', async () => {
  const { job, graphql } = FIXTURES.ashby_livekit;
  let boardFetched = false;
  const result = await checkJobLiveness(job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async (url, init) => {
      if (String(url).includes('non-user-graphql')) {
        assert.equal(init.method, 'POST');
        const body = JSON.parse(init.body);
        assert.equal(body.variables.organizationHostedJobsPageName, 'livekit');
        assert.equal(body.variables.jobPostingId, '463e2769-bb85-4429-96a3-3a175eb228cd');
        return Response.json(graphql);
      }
      boardFetched = true;
      return Response.json({ jobs: [] });
    },
  });
  assert.equal(boardFetched, false);
  assert.deepEqual(result, {
    status: 'open',
    checkedAt: '2026-10-14T12:00:00.000Z',
    reason: 'ats_open',
  });
});

test('ashby GraphQL null posting is closed; board fallback used when GraphQL errors', async () => {
  const job = FIXTURES.ashby_livekit.job;
  const closed = await checkJobLiveness(job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async (url) => {
      if (String(url).includes('non-user-graphql')) {
        return Response.json({ data: { jobPosting: null } });
      }
      throw new Error('should not hit board');
    },
  });
  assert.equal(closed.status, 'closed');
  assert.equal(closed.reason, 'ats_closed_missing');

  const fallback = await checkJobLiveness(job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async (url) => {
      if (String(url).includes('non-user-graphql')) {
        return Response.json({ errors: [{ message: 'schema boom' }] });
      }
      return Response.json({
        jobs: [{
          id: '463e2769-bb85-4429-96a3-3a175eb228cd',
          title: 'Senior Product Engineer',
          jobUrl: job.url,
          isListed: true,
        }],
      });
    },
  });
  assert.equal(fallback.status, 'open');
  assert.equal(fallback.reason, 'ats_open');
});

test('lever and workable real-shaped fixtures are open', async () => {
  const lever = await checkJobLiveness(FIXTURES.lever_palantir.job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async () => Response.json(FIXTURES.lever_palantir.api),
  });
  assert.equal(lever.status, 'open');
  assert.equal(lever.reason, 'ats_open');

  const workable = await checkJobLiveness(FIXTURES.workable_pavago.job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async () => Response.json(FIXTURES.workable_pavago.api),
  });
  assert.equal(workable.status, 'open');
  assert.equal(workable.reason, 'ats_open');
});

test('ATS fetch timeout / 403 / bad JSON surface reason codes as unknown', async () => {
  const job = FIXTURES.greenhouse_gitlab.job;
  const timeout = await checkJobLiveness(job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async () => {
      const error = new Error('The operation was aborted due to timeout');
      error.name = 'TimeoutError';
      throw error;
    },
  });
  assert.equal(timeout.status, 'unknown');
  assert.equal(timeout.reason, 'ats_timeout');

  const forbidden = await checkJobLiveness(job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    sleep: async () => {},
    fetchImpl: async () => new Response('nope', { status: 403 }),
  });
  assert.equal(forbidden.status, 'unknown');
  assert.equal(forbidden.reason, 'ats_http_403');

  const badJson = await checkJobLiveness(job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async () => new Response('not-json', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  });
  assert.equal(badJson.status, 'unknown');
  assert.equal(badJson.reason, 'ats_bad_json');
});

test('greenhouse 404 is closed with reason', async () => {
  const result = await checkJobLiveness(FIXTURES.greenhouse_gitlab.job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async () => new Response('gone', { status: 404 }),
  });
  assert.deepEqual(result, {
    status: 'closed',
    checkedAt: '2026-10-14T12:00:00.000Z',
    reason: 'ats_http_404',
  });
});

test('a listed ATS posting with this id is open even when retitled or its URL points elsewhere', async () => {
  const now = new Date('2026-10-14T12:00:00.000Z');
  const retitled = await checkJobLiveness({ ...FIXTURES.greenhouse_gitlab.job, role: 'Staff Engineer' }, {
    now,
    fetchImpl: async () => Response.json({ id: 8826920002, title: 'Completely Different Role', absolute_url: FIXTURES.greenhouse_gitlab.job.url }),
  });
  assert.equal(retitled.status, 'open');
  assert.equal(retitled.reason, 'ats_open_retitled');

  // Gemini-style: absolute_url is the Greenhouse embed / company page for the same gh_jid.
  const embed = await checkJobLiveness({
    jobId: 'community-job-1111111111111111',
    url: 'https://job-boards.greenhouse.io/gemini/jobs/8214272',
    role: 'Software Engineering Intern (Winter 2027)',
  }, {
    now,
    fetchImpl: async () => Response.json({
      id: 8214272,
      title: 'Software Engineering Intern (Winter 2027)',
      absolute_url: 'https://boards.greenhouse.io/embed/job_app?for=gemini&token=8214272&gh_jid=8214272',
    }),
  });
  assert.equal(embed.status, 'open');
  assert.equal(embed.reason, 'ats_open');

  // Ashby GraphQL: same posting id, listed, employer renamed the role.
  const ashby = await checkJobLiveness({
    jobId: 'community-job-2222222222222222',
    url: 'https://jobs.ashbyhq.com/profound/9b429dfb-bb80-4bd6-b996-e5dd3a96908e',
    role: 'Software Engineer, Fullstack',
  }, {
    now,
    fetchImpl: async () => Response.json({ data: { jobPosting: { id: '9b429dfb-bb80-4bd6-b996-e5dd3a96908e', title: 'Member of Technical Staff, Fullstack', isListed: true } } }),
  });
  assert.equal(ashby.status, 'open');
  assert.equal(ashby.reason, 'ats_open_retitled');

  // A different id or an unlisted posting still closes.
  const other = await checkJobLiveness(FIXTURES.greenhouse_gitlab.job, {
    now,
    fetchImpl: async () => Response.json({ id: 1, title: 'Senior Frontend Engineer' }),
  });
  assert.equal(other.status, 'closed');
  assert.equal(other.reason, 'ats_closed_missing');
});

test('403/406/429/999 are retried with backoff; a persistent one stays unknown, never closed', async () => {
  const now = new Date('2026-10-14T12:00:00.000Z');
  const sleeps = [];
  const sleep = async (ms) => { sleeps.push(ms); };
  const statuses = [429, 403, 200];
  const calls = [];
  const recovered = await checkJobLiveness(FIXTURES.greenhouse_gitlab.job, {
    now,
    sleep,
    fetchImpl: async (url, init) => {
      calls.push(init.headers.accept);
      const status = statuses.shift();
      return status === 200
        ? Response.json(FIXTURES.greenhouse_gitlab.api)
        : new Response('slow down', { status, headers: status === 429 ? { 'retry-after': '2' } : {} });
    },
  });
  assert.equal(recovered.status, 'open');
  assert.deepEqual(sleeps, [2000, 3000]);
  assert.equal(calls.length, 3);

  for (const status of [403, 406, 429, 999]) {
    let attempts = 0;
    const seenAccept = [];
    const result = await checkGenericHtmlLiveness({
      jobId: 'community-job-3333333333333333',
      url: 'https://www.linkedin.com/jobs/view/4469858786',
      role: 'Engineer',
    }, {
      now,
      sleep: async () => {},
      fetchImpl: async (url, init) => {
        attempts += 1;
        seenAccept.push(init.headers.accept);
        // Response() rejects non-standard codes such as LinkedIn's 999, so mimic its shape.
        return status === 999 ? { status, ok: false, headers: new Headers(), url, body: null } : new Response('', { status });
      },
    });
    assert.equal(result.status, 'unknown', `status ${status}`);
    assert.equal(result.reason, `generic_http_${status}`);
    assert.equal(attempts, 3, `status ${status} retried twice`);
    if (status === 406) assert.equal(seenAccept[1], '*/*');
  }

  // A 404 is definitive and not retried.
  let notFoundCalls = 0;
  const gone = await checkGenericHtmlLiveness({ jobId: 'community-job-4444444444444444', url: 'https://www.linkedin.com/jobs/view/1', role: 'Engineer' }, {
    now, sleep: async () => { throw new Error('should not sleep'); }, fetchImpl: async () => { notFoundCalls += 1; return new Response('', { status: 404 }); },
  });
  assert.equal(gone.status, 'closed');
  assert.equal(notFoundCalls, 1);
});

test('JobStreet / SEEK expired-job marker closes; the same page without it stays as before', async () => {
  const job = { jobId: 'community-job-5555555555555555', url: 'https://id.jobstreet.com/id/job/94625401', role: 'Full Stack Web Developer' };
  const expired = await checkGenericHtmlLiveness(job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async () => new Response('<div data-automation="expiredJobPage"><h2>Lowongan kerja ini tidak lagi diiklankan</h2></div>', { status: 200 }),
  });
  assert.equal(expired.status, 'closed');
  assert.equal(expired.reason, 'generic_expired_marker');

  const live = await checkGenericHtmlLiveness(job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async () => new Response('<h1>Full Stack Web Developer</h1><script>{"isExpired":false}</script>', { status: 200 }),
  });
  assert.equal(live.status, 'open');

  // The marker only counts on SEEK-family hosts.
  const elsewhere = await checkGenericHtmlLiveness({ ...job, url: 'https://careers.example.com/jobs/1' }, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async () => new Response('<div data-automation="expiredJobPage"></div>', { status: 200 }),
  });
  assert.notEqual(elsewhere.status, 'closed');
});

test('reddit.com/careers/<id> is checked against Reddit\'s Greenhouse board', async () => {
  const target = atsTarget('https://reddit.com/careers/8126946');
  assert.equal(target.kind, 'greenhouse');
  assert.equal(target.url, 'https://boards-api.greenhouse.io/v1/boards/reddit/jobs/8126946');
  assert.equal(atsTarget('https://www.reddit.com/r/forhire/comments/abc/hiring/'), null);

  const open = await checkJobLiveness({ jobId: 'community-job-6666666666666666', url: 'https://reddit.com/careers/8126946', role: 'Senior Data Scientist Consumer' }, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async () => Response.json({ id: 8126946, title: 'Senior Data Scientist, Consumer', absolute_url: 'https://www.redditinc.com/careers/8126946?gh_jid=8126946' }),
  });
  assert.equal(open.status, 'open');
  const closed = await checkJobLiveness({ jobId: 'community-job-6666666666666666', url: 'https://reddit.com/careers/8126946', role: 'x' }, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async () => new Response('', { status: 404 }),
  });
  assert.equal(closed.status, 'closed');
});

test('Workday jobs use the CXS JSON API, retrying with page cookies on a 403', async () => {
  const url = 'https://procore.wd12.myworkdayjobs.com/en-US/Procore_External_Careers/job/IN---India---Bangalore/Staff-Software-Engineer_R0018024';
  const target = atsTarget(url);
  assert.equal(target.kind, 'workday');
  assert.equal(target.url, 'https://procore.wd12.myworkdayjobs.com/wday/cxs/procore/Procore_External_Careers/job/IN---India---Bangalore/Staff-Software-Engineer_R0018024');
  assert.equal(atsTarget('https://amgen.wd1.myworkdayjobs.com/Careers/job/India---Hyderabad/Associate-Data-Scientist_R-246930/apply').url,
    'https://amgen.wd1.myworkdayjobs.com/wday/cxs/amgen/Careers/job/India---Hyderabad/Associate-Data-Scientist_R-246930');

  const job = { jobId: 'community-job-7777777777777777', url, role: 'Staff Software Engineer' };
  const seen = [];
  const open = await checkJobLiveness(job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    sleep: async () => {},
    fetchImpl: async (requestUrl, init) => {
      seen.push({ requestUrl, cookie: init.headers.cookie, csrf: init.headers['x-calypso-csrf-token'] });
      if (requestUrl === url) {
        const headers = new Headers();
        headers.append('set-cookie', 'PLAY_SESSION=abc; Path=/');
        headers.append('set-cookie', 'CALYPSO_CSRF_TOKEN=tok; Path=/');
        return new Response('<html></html>', { status: 200, headers });
      }
      if (!init.headers.cookie) return new Response('{"errorCode":"S22"}', { status: 403 });
      return Response.json({ jobPostingInfo: { title: 'Staff Software Engineer', canApply: true } });
    },
  });
  assert.equal(open.status, 'open');
  const last = seen.at(-1);
  assert.equal(last.cookie, 'PLAY_SESSION=abc; CALYPSO_CSRF_TOKEN=tok');
  assert.equal(last.csrf, 'tok');

  const gone = await checkJobLiveness(job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async () => new Response('{"errorCode":"S21","httpStatus":404}', { status: 404 }),
  });
  assert.equal(gone.status, 'closed');
  assert.equal(gone.reason, 'ats_http_404');

  const walled = await checkJobLiveness(job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    sleep: async () => {},
    fetchImpl: async (requestUrl) => (requestUrl === url ? new Response('', { status: 200 }) : new Response('', { status: 403 })),
  });
  assert.equal(walled.status, 'unknown');
  assert.equal(walled.reason, 'ats_http_403');
});

test('non-ATS host uses generic HTML check (200 + title = open)', async () => {
  const job = {
    jobId: 'community-job-eeeeeeeeeeeeeeee',
    url: 'https://careers.example.com/jobs/123-engineer',
    role: 'Staff Engineer',
  };
  const result = await checkJobLiveness(job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async (url, init) => {
      assert.equal(url, job.url);
      assert.equal(init.redirect, 'follow');
      return new Response('<html><title>Staff Engineer — Example</title><body>Apply now</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    },
  });
  assert.equal(result.status, 'open');
  assert.equal(result.reason, 'generic_open');
});

test('generic HTML 404/410 is closed', async () => {
  const job = {
    jobId: 'community-job-ffffffffffffffff',
    url: 'https://careers.example.com/jobs/gone',
    role: 'Engineer',
  };
  for (const status of [404, 410]) {
    const result = await checkGenericHtmlLiveness(job, {
      now: new Date('2026-10-14T12:00:00.000Z'),
      fetchImpl: async () => new Response('gone', { status }),
    });
    assert.equal(result.status, 'closed', `status ${status}`);
    assert.equal(result.reason, `generic_http_${status}`);
  }
});

test('generic HTML redirect to careers index is closed', async () => {
  assert.equal(
    isCareersIndexRedirect('https://careers.example.com/jobs/role-123', 'https://careers.example.com/careers'),
    true,
  );
  const job = {
    jobId: 'community-job-1111111111111111',
    url: 'https://careers.example.com/jobs/role-123',
    role: 'Engineer',
  };
  const result = await checkGenericHtmlLiveness(job, {
    now: new Date('2026-10-14T12:00:00.000Z'),
    fetchImpl: async () => {
      const response = new Response('', { status: 200 });
      Object.defineProperty(response, 'url', { value: 'https://careers.example.com/careers' });
      return response;
    },
  });
  assert.equal(result.status, 'closed');
  assert.equal(result.reason, 'generic_careers_redirect');
});

test('runJobLivenessSweep logs reason histogram and open/closed/unknown', async () => {
  const records = new Map([
    ['gh-open', {
      jobId: 'gh-open',
      url: FIXTURES.greenhouse_gitlab.job.url,
      role: FIXTURES.greenhouse_gitlab.job.role,
      lastSeenAt: '2026-10-12T00:00:00.000Z',
      livenessStatus: 'unknown',
      lastCheckedAt: null,
      closedAt: null,
      publicationStatus: 'published',
      reviewStatus: 'maintainer-reviewed',
    }],
    ['ashby-open', {
      jobId: 'ashby-open',
      url: FIXTURES.ashby_livekit.job.url,
      role: FIXTURES.ashby_livekit.job.role,
      lastSeenAt: '2026-10-11T00:00:00.000Z',
      livenessStatus: 'unknown',
      lastCheckedAt: null,
      closedAt: null,
      publicationStatus: 'published',
      reviewStatus: 'maintainer-reviewed',
    }],
  ]);
  const logs = [];
  const store = {
    async listDueForLivenessCheck({ limit }) {
      const page = [...records.values()].slice(0, limit);
      return { jobs: page, hasMore: false };
    },
    async updateLivenessBatch(patches) {
      for (const patch of patches) {
        const current = records.get(patch.jobId);
        records.set(patch.jobId, {
          ...current,
          livenessStatus: patch.status,
          lastCheckedAt: patch.checkedAt,
          closedAt: patch.closedAt,
        });
      }
    },
  };

  const summary = await runJobLivenessSweep({}, {
    store,
    limit: 10,
    now: new Date('2026-10-14T12:00:00.000Z'),
    log: (message) => logs.push(message),
    fetchImpl: async (url, init) => {
      if (String(url).includes('/boards/gitlab/jobs')) return Response.json({ jobs: [FIXTURES.greenhouse_gitlab.api] });
      if (String(url).includes('/job-board/livekit')) return Response.json({ jobs: [{
        id: FIXTURES.ashby_livekit.graphql.data.jobPosting.id,
        title: FIXTURES.ashby_livekit.graphql.data.jobPosting.title,
        isListed: true,
      }] });
      return new Response('nope', { status: 500 });
    },
  });

  assert.equal(summary.checked, 2);
  assert.equal(summary.open, 2);
  assert.equal(summary.closed, 0);
  assert.equal(summary.unknown, 0);
  assert.equal(summary.reasons.ats_open, 2);
  assert.equal(records.get('gh-open').livenessStatus, 'open');
  assert.equal(records.get('ashby-open').livenessStatus, 'open');
  assert.match(logs[0], /checked=2 open=2 closed=0 unknown=0/);
  assert.match(logs[0], /ats_open=2/);
});

function sweepStore(jobs) {
  const records = new Map(jobs.map((job) => [job.jobId, { ...job }]));
  const patches = [];
  return {
    records,
    patches,
    store: {
      async listDueForLivenessCheck({ limit }) { return { jobs: [...records.values()].slice(0, limit), hasMore: false }; },
      async updateLivenessBatch(batch) {
        patches.push(...batch);
        for (const patch of batch) records.set(patch.jobId, { ...records.get(patch.jobId), livenessStatus: patch.status, lastCheckedAt: patch.checkedAt, closedAt: patch.closedAt });
      },
    },
  };
}

test('sweep fetches each Greenhouse, Ashby, and Lever board once and classifies all jobs', async () => {
  const jobs = [
    { jobId: 'gh-present', url: 'https://boards.greenhouse.io/acme/jobs/101', role: 'Engineer', livenessStatus: 'unknown' },
    { jobId: 'gh-retitled', url: 'https://boards.greenhouse.io/acme/jobs/102', role: 'Old title', livenessStatus: 'unknown' },
    { jobId: 'gh-missing', url: 'https://boards.greenhouse.io/acme/jobs/103', role: 'Gone', livenessStatus: 'unknown' },
    { jobId: 'ashby-present', url: 'https://jobs.ashbyhq.com/acme/ashby-1', role: 'Designer', livenessStatus: 'unknown' },
    { jobId: 'ashby-missing', url: 'https://jobs.ashbyhq.com/acme/ashby-2', role: 'Gone', livenessStatus: 'unknown' },
    { jobId: 'lever-present', url: 'https://jobs.lever.co/acme/lever-1', role: 'Analyst', livenessStatus: 'unknown' },
    { jobId: 'lever-missing', url: 'https://jobs.lever.co/acme/lever-2', role: 'Gone', livenessStatus: 'unknown' },
  ];
  const { store, patches } = sweepStore(jobs);
  const calls = new Map();
  const summary = await runJobLivenessSweep({}, {
    store, limit: 20, now: new Date('2026-12-03T00:00:00.000Z'), log() {},
    fetchImpl: async (url) => {
      const key = String(url);
      calls.set(key, (calls.get(key) ?? 0) + 1);
      if (key.endsWith('/boards/acme/jobs')) return Response.json({ jobs: [{ id: 101, title: 'Engineer' }, { id: 102, title: 'New title' }] });
      if (key.endsWith('/job-board/acme')) return Response.json({ jobs: [{ id: 'ashby-1', title: 'Designer', isListed: true }] });
      if (key.endsWith('/postings/acme')) return Response.json([{ id: 'lever-1', text: 'Analyst' }]);
      throw new Error(`Unexpected URL ${key}`);
    },
  });
  assert.equal(calls.size, 3);
  assert.deepEqual([...calls.values()], [1, 1, 1]);
  const byId = new Map(patches.map((patch) => [patch.jobId, patch]));
  assert.equal(byId.get('gh-present').status, 'open');
  assert.equal(summary.reasons.ats_open_retitled, 1);
  assert.equal(byId.get('gh-missing').status, 'closed');
  assert.equal(byId.get('ashby-present').status, 'open');
  assert.equal(byId.get('ashby-missing').status, 'closed');
  assert.equal(byId.get('lever-present').status, 'open');
  assert.equal(byId.get('lever-missing').status, 'closed');
  assert.equal([...calls.keys()].some((url) => url.includes('non-user-graphql')), false);
});

test('single Ashby job uses GraphQL while a shared Ashby board uses one board download', async () => {
  const one = { jobId: 'ashby-single', url: 'https://jobs.ashbyhq.com/acme/ashby-1', role: 'Designer', livenessStatus: 'unknown' };
  const singleStore = sweepStore([one]);
  const singleCalls = [];
  await runJobLivenessSweep({}, {
    store: singleStore.store, limit: 1, log() {},
    fetchImpl: async (url, init) => {
      singleCalls.push({ url: String(url), method: init?.method });
      return Response.json({ data: { jobPosting: { id: 'ashby-1', title: 'Designer', isListed: true } } });
    },
  });
  assert.equal(singleCalls.length, 1);
  assert.match(singleCalls[0].url, /non-user-graphql/);
  assert.equal(singleCalls[0].method, 'POST');
  assert.equal(singleCalls.some(({ url }) => /posting-api\/job-board/.test(url)), false);

  const shared = sweepStore([
    { ...one, jobId: 'ashby-shared-1' },
    { ...one, jobId: 'ashby-shared-2', url: 'https://jobs.ashbyhq.com/acme/ashby-2' },
  ]);
  const sharedCalls = [];
  await runJobLivenessSweep({}, {
    store: shared.store, limit: 2, log() {},
    fetchImpl: async (url) => {
      sharedCalls.push(String(url));
      return Response.json({ jobs: [{ id: 'ashby-1', title: 'Designer', isListed: true }] });
    },
  });
  assert.equal(sharedCalls.filter((url) => /posting-api\/job-board/.test(url)).length, 1);
  assert.equal(sharedCalls.some((url) => url.includes('non-user-graphql')), false);
});

test('a rate-limited board list preserves known statuses and leaves unknown jobs unknown', async () => {
  const jobs = [
    { jobId: 'open', url: 'https://boards.greenhouse.io/acme/jobs/101', role: 'Engineer', livenessStatus: 'open', closedAt: '2026-01-01T00:00:00.000Z' },
    { jobId: 'closed', url: 'https://boards.greenhouse.io/acme/jobs/102', role: 'Engineer', livenessStatus: 'closed', closedAt: '2026-02-01T00:00:00.000Z' },
    { jobId: 'unknown', url: 'https://boards.greenhouse.io/acme/jobs/103', role: 'Engineer', livenessStatus: 'unknown', closedAt: null },
  ];
  const { store, patches } = sweepStore(jobs);
  let calls = 0;
  const summary = await runJobLivenessSweep({}, {
    store, limit: 10, log() {}, sleep: async () => {},
    fetchImpl: async () => { calls += 1; return new Response('', { status: 429, headers: { 'retry-after': '0' } }); },
  });
  assert.equal(calls, 3);
  const byId = new Map(patches.map((patch) => [patch.jobId, patch]));
  assert.equal(byId.get('open').status, 'open');
  assert.equal(summary.reasons.ats_http_429_preserved, 2);
  assert.equal(byId.get('open').closedAt, null);
  assert.equal(byId.get('closed').status, 'closed');
  assert.equal(byId.get('closed').closedAt, jobs[1].closedAt);
  assert.equal(byId.get('unknown').status, 'unknown');
  assert.equal(summary.reasons.ats_http_429, 1);
});

test('subrequest exhaustion leaves the failed and unstarted jobs unwritten', async () => {
  const jobs = [
    { jobId: 'open', url: 'https://one.example/jobs/1', role: 'Engineer', livenessStatus: 'open', closedAt: null, lastCheckedAt: '2026-01-01T00:00:00.000Z' },
    { jobId: 'closed', url: 'https://two.example/jobs/2', role: 'Engineer', livenessStatus: 'closed', closedAt: '2026-02-01T00:00:00.000Z', lastCheckedAt: '2026-01-01T00:00:00.000Z' },
    { jobId: 'untouched', url: 'https://three.example/jobs/3', role: 'Engineer', livenessStatus: 'open', closedAt: null, lastCheckedAt: '2026-01-01T00:00:00.000Z' },
  ];
  const { store, records, patches } = sweepStore(jobs);
  let calls = 0;
  const summary = await runJobLivenessSweep({}, {
    store, limit: 10, concurrency: 1, log() {},
    fetchImpl: async () => { calls += 1; throw new Error('Too many subrequests'); },
  });
  assert.equal(calls, 1);
  assert.equal(summary.checked, 0);
  assert.deepEqual(patches, []);
  for (const job of jobs) {
    assert.equal(records.get(job.jobId).livenessStatus, job.livenessStatus);
    assert.equal(records.get(job.jobId).lastCheckedAt, job.lastCheckedAt);
  }
});

test('hasMore is true when subrequest exhaustion leaves jobs in the loaded page unchecked', async () => {
  const jobs = [1, 2, 3].map((id) => ({
    jobId: `partial-${id}`,
    url: `https://partial-${id}.example/jobs/${id}`,
    role: 'Engineer',
    livenessStatus: 'unknown',
    lastCheckedAt: null,
    closedAt: null,
  }));
  const { store, records, patches } = sweepStore(jobs);
  let calls = 0;
  store.listDueForLivenessCheck = async ({ limit }) => ({ jobs: [...records.values()].slice(0, limit), hasMore: false });
  const summary = await runJobLivenessSweep({}, {
    store, limit: 3, concurrency: 1, log() {},
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return new Response('<html><h1>Engineer</h1></html>', { status: 200 });
      throw new Error('Too many subrequests');
    },
  });
  assert.equal(summary.checked, 1);
  assert.equal(summary.hasMore, true);
  assert.deepEqual(patches.map(({ jobId }) => jobId), ['partial-1']);
  assert.equal(records.get('partial-1').livenessStatus, 'open');
  assert.equal(records.get('partial-2').lastCheckedAt, null);
  assert.equal(records.get('partial-3').lastCheckedAt, null);
});

test('sweep caps concurrent requests to the same host', async () => {
  const jobs = [1, 2, 3].map((id) => ({
    jobId: `generic-${id}`,
    url: `https://same.example/jobs/${id}`,
    role: 'Engineer',
    livenessStatus: 'unknown',
  }));
  const { store } = sweepStore(jobs);
  let active = 0;
  let maxActive = 0;
  await runJobLivenessSweep({}, {
    store, limit: 10, concurrency: 4, log() {},
    fetchImpl: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return new Response('<html>no matching role</html>', { status: 200 });
    },
  });
  assert.equal(maxActive, 1);
});
