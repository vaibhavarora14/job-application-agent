import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { validateDelivery, validateLead } from '../scripts/application-accounting.mjs';
import {
  applicationIdFromUrl,
  coerceScore,
  inferAtsSourceFromUrl,
  knownDiscoverySourceId,
  normalizeAttentionInput,
  normalizeOutcomeStatus,
  normalizeRoleFamily,
  normalizeRoundCompleteInput,
  normalizeScoreJobInput,
  normalizeSourceCoverage,
  scoreJob,
  skillErrorProperties,
  validateLedgerEntry,
  validateProfile,
  validateSubmissionTelemetry,
} from '../scripts/job-application.mjs';

const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));

const target = {
  name: 'Test Candidate',
  email: 'candidate@example.com',
  phone: '+1 555 0100',
  location: 'Toronto, Canada',
  workAuthorization: 'Canada',
  roleFamilies: ['product-engineering', 'full-stack', 'ai-ml'],
  seniority: ['senior', 'staff'],
  skills: ['TypeScript', 'Python', 'React'],
  targetLocations: ['Canada', 'Remote'],
  excludedLocations: ['United States only'],
  workModes: ['remote'],
  industries: ['AI'],
  excludedCompanies: ['Blocked Corp'],
  submissionMode: 'review-each',
  yearsExperience: 10,
  autoSubmitMinScore: 80,
  manualReviewMinScore: 70,
  minMustHaveCoverage: 70,
};

const matchingJob = {
  title: 'Senior Product Engineer',
  company: 'Example AI',
  description: 'Build AI products with TypeScript, React and Python.',
  source: 'greenhouse',
  eligibility: 'eligible',
  postingStatus: 'active',
  roleFamily: 'product-engineering',
  seniority: 'senior',
  workMode: 'remote',
  remote: true,
  locations: ['Remote', 'Canada'],
  url: 'https://job-boards.greenhouse.io/example/jobs/123',
  mustHaves: [
    { requirement: 'TypeScript', status: 'met', evidence: 'Resume skills and shipped products' },
    { requirement: 'React', status: 'met', evidence: 'Multiple production roles' },
    { requirement: 'Python', status: 'partial', evidence: 'Snorkel and Juvoxa' },
  ],
};

const ledgerBase = {
  id: 'example-senior-product-engineer-2026-01-15',
  company: 'Example',
  role: 'Senior Product Engineer',
  url: 'https://job-boards.greenhouse.io/example/jobs/123',
  source: 'greenhouse',
  score: 84,
  status: 'submitted',
  submittedAt: '2026-01-15T10:00:00.000Z',
  approval: 'APPROVE SUBMIT',
  answers: {},
};

function isolatedEnv(directory) {
  return {
    ...process.env,
    JOB_APPLICATION_AGENT_STATE_DIR: directory,
    JOB_APPLICATION_AGENT_CLOUD_CONFIG: join(directory, 'absent-cloud.json'),
    JOB_APPLICATION_AGENT_SOURCE_COMMUNITY_URL: 'http://127.0.0.1:9',
    JOB_APPLICATION_AGENT_KEYCHAIN_SERVICE: `com.vaibhavarora.job-application-agent.test-${process.pid}-${Math.random().toString(36).slice(2)}`,
  };
}

async function cliFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'submit-path-invalid-input-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ enabled: false, disclosed: true }));
  const env = isolatedEnv(directory);
  const run = (args, input) => spawnSync(process.execPath, [script, ...args], {
    env,
    encoding: 'utf8',
    input: input === undefined ? '' : JSON.stringify(input),
  });
  return { directory, run };
}

test('ledger add accepts title/jobUrl, rounds score, and defaults omitted submittedAt', () => {
  const now = Date.now();
  const recorded = validateLedgerEntry({
    ...ledgerBase,
    role: undefined,
    url: undefined,
    title: 'Senior Product Engineer',
    jobUrl: 'https://job-boards.greenhouse.io/example/jobs/123',
    score: '84',
    submittedAt: undefined,
  });
  assert.equal(recorded.role, 'Senior Product Engineer');
  assert.equal(recorded.url, 'https://job-boards.greenhouse.io/example/jobs/123');
  assert.equal(recorded.score, 84);
  assert.ok(Number.isFinite(Date.parse(recorded.submittedAt)));
  assert.ok(Math.abs(Date.parse(recorded.submittedAt) - now) < 60_000);

  assert.equal(validateLedgerEntry({ ...ledgerBase, score: 84.4 }).score, 84);
  assert.equal(validateLedgerEntry({ ...ledgerBase, score: 0 }).score, 0);
  assert.equal(validateLedgerEntry({ ...ledgerBase, score: 1 }).score, 1);
  assert.equal(validateLedgerEntry({ ...ledgerBase, score: 0.84 }).score, 84);
  assert.equal(validateLedgerEntry({ ...ledgerBase, score: '0.84' }).score, 84);
  assert.equal(validateLedgerEntry({ ...ledgerBase, score: 0.845 }).score, 85);
  const submittedAt = '2026-01-15T10:00:00.000Z';
  assert.equal(validateLedgerEntry({ ...ledgerBase, submittedAt: Date.parse(submittedAt) }).submittedAt, submittedAt);
  assert.equal(validateLedgerEntry({ ...ledgerBase, submittedAt: Date.parse(submittedAt) / 1000 }).submittedAt, submittedAt);
  assert.throws(() => validateLedgerEntry({ ...ledgerBase, score: 100.4 }), /entry\.score must be an integer from 0 to 100/);
  assert.throws(() => coerceScore(-0.4, 'entry.score'), /entry\.score must be an integer from 0 to 100/);
  assert.equal(coerceScore('86', 'entry.score'), 86);
  assert.equal(coerceScore('86%', 'entry.score'), 86);
  assert.equal(coerceScore('86 %', 'entry.score'), 86);
  assert.equal(coerceScore('100%', 'entry.score'), 100);
  // An explicit percent is never read as a 0–1 fraction.
  assert.equal(coerceScore('0.5%', 'entry.score'), 1);
  assert.equal(coerceScore('1%', 'entry.score'), 1);
  for (const bad of ['%', ' %', '-5%', '100.4%', '86%%', '%86']) {
    assert.throws(() => coerceScore(bad, 'entry.score'), /entry\.score must be an integer from 0 to 100/, bad);
  }
  assert.throws(() => coerceScore(undefined, 'entry.score'), /entry\.score must be an integer from 0 to 100\. It is missing/);
  assert.throws(() => coerceScore('   ', 'entry.score'), /entry\.score must be an integer from 0 to 100\. It is missing/);
  assert.throws(() => coerceScore('high', 'entry.score'), /entry\.score must be an integer from 0 to 100\. Pass a number/);
});

test('an invalid telemetry durationBucket error lists the allowed buckets', () => {
  assert.throws(
    () => validateSubmissionTelemetry({ durationBucket: '3m' }),
    /entry\.telemetry\.durationBucket is invalid\. Allowed: under-1s, .*15m-plus, unknown\. Or omit it and pass durationMs/,
  );
  assert.equal(validateSubmissionTelemetry({ durationBucket: '2-5m' }).durationBucket, '2-5m');
});

test('profile score and coverage fields convert 0–1 fractions to percentages without reinterpreting 0 or 1', () => {
  assert.equal(validateProfile({ ...target, autoSubmitMinScore: 0.84 }).autoSubmitMinScore, 84);
  assert.equal(validateProfile({ ...target, minMustHaveCoverage: 0.7 }).minMustHaveCoverage, 70);
  assert.equal(validateProfile({ ...target, minMustHaveCoverage: '0.7' }).minMustHaveCoverage, 70);
  assert.equal(validateProfile({ ...target, minMustHaveCoverage: 0 }).minMustHaveCoverage, 0);
  assert.equal(validateProfile({ ...target, minMustHaveCoverage: 1 }).minMustHaveCoverage, 1);
  assert.throws(() => validateProfile({ ...target, minMustHaveCoverage: -0.4 }), /profile\.minMustHaveCoverage must be an integer from 0 to 100/);
  assert.throws(() => validateProfile({ ...target, minMustHaveCoverage: 100.4 }), /profile\.minMustHaveCoverage must be an integer from 0 to 100/);
});

test('ledger add derives a missing id from the valid job URL and distinguishes an overlong id', () => {
  const url = 'https://jobs.example.com/roles/senior-engineer?job=123';
  const expectedId = applicationIdFromUrl(url);
  assert.equal(validateLedgerEntry({ ...ledgerBase, id: undefined, url }).id, expectedId);
  assert.equal(validateLedgerEntry({ ...ledgerBase, id: '  ', url: undefined, jobUrl: url }).id, expectedId);
  const underscoredRoleUrl = 'https://example.com/jobs/engineer_platform';
  const hyphenatedRoleUrl = 'https://example.com/jobs/engineer-platform';
  assert.notEqual(applicationIdFromUrl(underscoredRoleUrl), applicationIdFromUrl(hyphenatedRoleUrl));
  const longUrlA = `https://example.com/jobs/${'long-role-'.repeat(30)}a`;
  const longUrlB = `https://example.com/jobs/${'long-role-'.repeat(30)}b`;
  assert.notEqual(applicationIdFromUrl(longUrlA), applicationIdFromUrl(longUrlB));
  assert.ok(applicationIdFromUrl(longUrlA).length <= 180);
  assert.equal(validateLedgerEntry({ ...ledgerBase, id: 'caller-supplied-id', url }).id, 'caller-supplied-id');
  assert.throws(
    () => validateLedgerEntry({ ...ledgerBase, id: 'i'.repeat(181) }),
    /entry\.id is 181 characters; the maximum is 180\./,
  );
  assert.throws(
    () => validateLedgerEntry({ ...ledgerBase, id: '', url: '' }),
    /entry\.id is empty[\s\S]*entry\.url must be a non-empty string/,
  );
});

test('ledger add derives entry.id from a URL and reports distinct id validation errors', () => {
  const ledgerWithoutId = { ...ledgerBase };
  delete ledgerWithoutId.id;
  const derivedFromUrl = validateLedgerEntry(ledgerWithoutId);
  assert.equal(derivedFromUrl.id, applicationIdFromUrl(ledgerBase.url));

  const longJobUrl = `https://job-boards.greenhouse.io/example/jobs/${'long-role-'.repeat(20)}`;
  const derivedFromIdUrl = validateLedgerEntry({ ...ledgerBase, id: longJobUrl, url: longJobUrl });
  assert.equal(derivedFromIdUrl.id, applicationIdFromUrl(longJobUrl));

  const derivedFromIdOnly = validateLedgerEntry({ ...ledgerBase, id: ledgerBase.url, url: undefined });
  assert.equal(derivedFromIdOnly.id, applicationIdFromUrl(ledgerBase.url));
  assert.equal(derivedFromIdOnly.url, ledgerBase.url);

  assert.equal(validateLedgerEntry({ ...ledgerBase, id: 12345 }).id, '12345');

  assert.throws(
    () => validateLedgerEntry({ ...ledgerBase, id: '', url: undefined }),
    (error) => {
      assert.match(error.message, /entry\.id is empty\. Send a non-empty string no longer than 180 characters, or omit it when entry\.url is a valid HTTP\(S\) job URL\./);
      return true;
    },
  );
  assert.throws(
    () => validateLedgerEntry({ ...ledgerBase, id: 'x'.repeat(181) }),
    (error) => error.message === 'entry.id is 181 characters; the maximum is 180.',
  );
  assert.throws(
    () => validateLedgerEntry({ ...ledgerBase, id: {} }),
    /entry\.id must be a string or finite number no longer than 180 characters\./,
  );

  assert.throws(
    () => validateLedgerEntry({
      ...ledgerBase,
      id: 'https://jobs.example.com/role-a',
      url: 'https://jobs.example.com/role-b',
    }),
    /entry\.id URL conflicts with entry\.url; both must canonicalize to the same HTTP\(S\) URL\./,
  );
});

test('ledger add infers omitted source from the job URL and still names ATS mix-ups', () => {
  const inferred = validateLedgerEntry({ ...ledgerBase, source: undefined });
  assert.equal(inferred.source, 'greenhouse');
  assert.equal(validateLedgerEntry({
    ...ledgerBase,
    source: 'https://jobs.ashbyhq.com/example/123',
    url: 'https://jobs.ashbyhq.com/example/123',
  }).source, 'ashby');
  assert.throws(
    () => validateLedgerEntry({ ...ledgerBase, source: 'job-board' }),
    /entry\.source "job-board" is a discoverySource; source is the ATS/,
  );
  assert.equal(inferAtsSourceFromUrl('https://jobs.lever.co/example/abc'), 'lever');
  assert.equal(inferAtsSourceFromUrl('https://jobs.ashbyhq.com/example/123'), 'ashby');
  assert.equal(inferAtsSourceFromUrl('https://company.myworkdayjobs.com/en-US/job'), 'workday');
  assert.equal(inferAtsSourceFromUrl('https://apply.workable.com/example/j/abc'), 'workable');
  assert.equal(inferAtsSourceFromUrl('https://notashbyhq.com/jobs'), 'company');
  assert.equal(inferAtsSourceFromUrl('https://ashbyhq.com.evil.example/jobs'), 'company');
  assert.equal(inferAtsSourceFromUrl('https://prefixworkday.com/jobs'), 'company');
});

test('score infers omitted source and maps eligibility aliases', () => {
  const omitted = scoreJob({ ...matchingJob, source: undefined }, target);
  assert.equal(typeof omitted.decision, 'string');
  assert.equal(matchingJob.source, 'greenhouse');

  const yes = scoreJob({ ...matchingJob, eligibility: 'yes' }, target);
  assert.equal(yes.decision, omitted.decision);
  assert.equal(scoreJob({ ...matchingJob, eligibility: 'unknown' }, target).decision, 'ask');
  assert.equal(scoreJob({ ...matchingJob, eligibility: 'no' }, target).decision, 'exclude');
  assert.equal(scoreJob({ ...matchingJob, eligibility: 'work authorized' }, target).decision, omitted.decision);
  assert.equal(scoreJob({ ...matchingJob, eligibility: 'Eligible to work in the United States' }, target).decision, omitted.decision);
  assert.equal(scoreJob({ ...matchingJob, eligibility: true }, target).decision, omitted.decision);
  assert.equal(scoreJob({ ...matchingJob, eligibility: 'not authorized to work in Canada' }, target).decision, 'exclude');
  assert.equal(scoreJob({ ...matchingJob, eligibility: 'not work-authorized' }, target).decision, 'exclude');
  assert.equal(scoreJob({ ...matchingJob, eligibility: 'not-yes' }, target).decision, 'exclude');
  assert.equal(scoreJob({ ...matchingJob, eligibility: "isn't authorized" }, target).decision, 'exclude');
  assert.equal(scoreJob({ ...matchingJob, eligibility: 'non-authorized' }, target).decision, 'exclude');
  assert.equal(scoreJob({ ...matchingJob, eligibility: 'not eligible to work in the United States' }, target).decision, 'exclude');
  assert.equal(scoreJob({ ...matchingJob, eligibility: 'not-eligible to work in the United States' }, target).decision, 'exclude');
  assert.throws(
    () => scoreJob({ ...matchingJob, eligibility: 'This posting discusses immigration sponsorship requirements in considerable detail.' }, target),
    { message: "job.eligibility must be eligible, unclear, or ineligible (the candidate's status for this job), not the posting's work-authorization text. Allowed: eligible, unclear, ineligible." },
  );
  assert.throws(() => scoreJob({ ...matchingJob, eligibility: '' }, target), /job\.eligibility is empty/);
  assert.equal(scoreJob({ ...matchingJob, eligibility: 'ineligible' }, target).decision, 'exclude');
  assert.equal(scoreJob({ ...matchingJob, eligibility: false }, target).decision, 'exclude');
  assert.throws(() => scoreJob({ ...matchingJob, eligibility: 'eligible but not eligible' }, target), /job\.eligibility must be eligible, unclear, or ineligible/);
  assert.throws(() => scoreJob({ ...matchingJob, eligibility: 'not authorized but eligible' }, target), /job\.eligibility must be eligible, unclear, or ineligible/);
  assert.throws(() => scoreJob({ ...matchingJob, eligibility: 'not required to be authorized' }, target), /job\.eligibility must be eligible, unclear, or ineligible/);
  assert.throws(
    () => scoreJob({ ...matchingJob, eligibility: null }, target),
    { message: 'job.eligibility must be a string or boolean. Allowed values: eligible, unclear, ineligible.' },
  );

  assert.throws(
    () => scoreJob({ ...matchingJob, source: undefined, url: undefined, applicationChannel: undefined }, target),
    (error) => {
      assert.match(error.message, /^job\.source is invalid\. Allowed: /);
      assert.match(error.message, /\bgreenhouse\b/);
      assert.equal(skillErrorProperties(error, 'assess').fieldLabel, 'job.source');
      return true;
    },
  );
});

test('outcome status aliases and rejections name outcome.status plus allowed values', () => {
  assert.equal(normalizeOutcomeStatus('withdrawn'), 'withdrawn');
  assert.equal(normalizeOutcomeStatus('hired'), 'offer');
  assert.equal(normalizeOutcomeStatus('ghosted'), 'closed');
  assert.throws(
    () => normalizeOutcomeStatus('pending'),
    (error) => {
      assert.match(error.message, /^outcome\.status is invalid\. Allowed: /);
      assert.match(error.message, /\bwithdrawn\b/);
      assert.match(error.message, /\boffer\b/);
      assert.doesNotMatch(error.message, /pending/);
      return true;
    },
  );
});

test('ledger outcome --stdin accepts a job URL as id and url/jobUrl aliases', async (t) => {
  const { directory, run } = await cliFixture(t);
  await writeFile(join(directory, 'applications.ndjson'), `${JSON.stringify({
    id: 'web-1',
    company: 'Acme',
    role: 'Engineer',
    url: 'https://jobs.example.com/web',
    source: 'company',
    score: 90,
    status: 'submitted',
    submittedAt: '2026-03-01T00:00:00.000Z',
    approval: 'APPROVE SUBMIT',
    answers: {},
  })}\n`);

  const byIdUrl = run(['ledger', 'outcome', '--stdin'], {
    id: 'https://jobs.example.com/web',
    status: 'rejected',
    occurredAt: '2026-04-02T00:00:00.000Z',
  });
  assert.equal(byIdUrl.status, 0, byIdUrl.stderr);
  assert.equal(JSON.parse(byIdUrl.stdout).recordedOutcome, 'web-1');

  const byJobUrl = run(['ledger', 'outcome', '--stdin'], {
    jobUrl: 'https://jobs.example.com/web',
    status: 'hired',
    occurredAt: '2026-04-03T00:00:00.000Z',
  });
  assert.equal(byJobUrl.status, 0, byJobUrl.stderr);
  assert.equal(JSON.parse(byJobUrl.stdout).status, 'offer');

  const ghosted = run(['ledger', 'outcome', 'web-1', '--status', 'no-response']);
  assert.equal(ghosted.status, 0, ghosted.stderr);
  assert.equal(JSON.parse(ghosted.stdout).status, 'closed');
});

test('ledger add rejects a non-HTTP candidate URL before recording', async (t) => {
  assert.throws(
    () => validateLedgerEntry({ ...ledgerBase, url: 'ftp://jobs.example.com/role' }),
    /entry\.url must be a public HTTP\(S\) URL/,
  );
  const { directory, run } = await cliFixture(t);
  const added = run(['ledger', 'add', '--stdin'], { ...ledgerBase, url: 'ftp://jobs.example.com/role' });
  assert.notEqual(added.status, 0);
  assert.match(added.stderr, /entry\.url must be a public HTTP\(S\) URL/);
  const stored = await readFile(join(directory, 'applications.ndjson'), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  assert.equal(stored.trim(), '');
});

test('ledger outcome rejects a malformed url alias instead of treating it as an id', async (t) => {
  const { directory, run } = await cliFixture(t);
  await writeFile(join(directory, 'applications.ndjson'), `${JSON.stringify({
    id: 'web-1',
    company: 'Acme',
    role: 'Engineer',
    url: 'https://jobs.example.com/web',
    source: 'company',
    score: 90,
    status: 'submitted',
    submittedAt: '2026-03-01T00:00:00.000Z',
    approval: 'APPROVE SUBMIT',
    answers: {},
  })}\n`);
  const ftp = run(['ledger', 'outcome', '--stdin'], {
    url: 'ftp://jobs.example.com/web',
    status: 'rejected',
    occurredAt: '2026-04-02T00:00:00.000Z',
  });
  assert.notEqual(ftp.status, 0);
  assert.match(ftp.stderr, /outcome\.url must be a public HTTP\(S\) URL/);
  const malformed = run(['ledger', 'outcome', '--stdin'], {
    jobUrl: 'not-a-url',
    status: 'rejected',
    occurredAt: '2026-04-02T00:00:00.000Z',
  });
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /outcome\.url must be a public HTTP\(S\) URL/);
  const outcomes = await readFile(join(directory, 'outcomes.ndjson'), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  assert.equal(outcomes.trim(), '');
});

test('ledger check does not fail when a stored row has a missing URL', async (t) => {
  const { directory, run } = await cliFixture(t);
  await writeFile(join(directory, 'applications.ndjson'), `${JSON.stringify({
    id: 'broken-1',
    company: 'Broken Co',
    role: 'Engineer',
    url: '',
    source: 'company',
    score: 80,
    status: 'submitted',
    submittedAt: '2026-03-01T00:00:00.000Z',
    approval: 'APPROVE SUBMIT',
    answers: {},
  })}\n`);
  const checked = run(['ledger', 'check', '--stdin'], { url: 'https://jobs.example.com/fresh' });
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).duplicate, false);
});

test('attention add maps canonicalUrl and confirm-location', () => {
  const pause = normalizeAttentionInput({
    roundId: 'round-2026-01-15-00000000-0000-4000-8000-000000000000',
    applicationId: 'example-role',
    canonicalUrl: 'https://jobs.example.com/role',
    stage: 'submission',
    blocker: 'unverifiable-claim',
    requiredActions: ['confirm-location'],
  });
  assert.equal(pause.url, 'https://jobs.example.com/role');
  assert.deepEqual(pause.requiredActions, ['verify-claim']);
  assert.equal(normalizeAttentionInput({
    roundId: '', url: 'https://jobs.example.com/role', stage: 'submission', blocker: 'captcha', requiredActions: ['complete-captcha'],
  }, { defaultRoundId: 'round-default' }).roundId, 'round-default');
  assert.throws(() => normalizeAttentionInput({
    roundId: 'r'.repeat(181), url: 'https://jobs.example.com/role', stage: 'submission', blocker: 'captcha', requiredActions: ['complete-captcha'],
  }), /attention\.roundId is too long \(got 181 characters; max 180\)/);
});

test('attention add defaults roundId only for one open round and names the next step otherwise', async (t) => {
  const { directory, run } = await cliFixture(t);
  const attention = {
    url: 'https://jobs.example.com/role',
    stage: 'submission',
    blocker: 'captcha',
    requiredActions: ['complete-captcha'],
  };
  const noRound = run(['attention', 'add', '--stdin'], attention);
  assert.notEqual(noRound.status, 0);
  assert.match(noRound.stderr, /attention\.roundId is required because no open round exists\. Run round start/);
  assert.doesNotMatch(noRound.stderr, /jobs\.example\.com/);
  assert.equal((await readFile(join(directory, 'attention.ndjson'), 'utf8').catch(() => '')).trim(), '');

  const first = run(['round', 'start', '--stdin'], { requestedCount: 1 });
  const firstRound = JSON.parse(first.stdout).roundId;
  for (const roundId of ['', undefined]) {
    const opened = run(['attention', 'add', '--stdin'], { ...attention, roundId });
    assert.equal(opened.status, 0, opened.stderr);
    assert.equal(JSON.parse(opened.stdout).roundId, firstRound);
  }

  const second = run(['round', 'start', '--stdin'], { requestedCount: 1 });
  assert.equal(second.status, 0, second.stderr);
  const ambiguous = run(['attention', 'add', '--stdin'], attention);
  assert.notEqual(ambiguous.status, 0);
  assert.match(ambiguous.stderr, /several rounds are open\. Run round status to choose the round/);
  assert.doesNotMatch(ambiguous.stderr, /jobs\.example\.com/);
});

test('submission telemetry accepts integer-valued counts from numeric strings', () => {
  assert.deepEqual(validateSubmissionTelemetry({ fieldsFilled: '8', shortAnswerCount: '2.0', resumeUploaded: false }), {
    fieldsFilled: 8,
    shortAnswerCount: 2,
    resumeUploaded: false,
  });
  for (const fieldsFilled of ['8.5', '-1', '501', 'private-value']) {
    assert.throws(() => validateSubmissionTelemetry({ fieldsFilled }), /entry\.telemetry\.fieldsFilled must be an integer from 0 to 500/);
  }
});

test('round lead batch errors describe the expected accounting object shape', async (t) => {
  const { directory, run } = await cliFixture(t);
  const started = run(['round', 'start', '--stdin'], { requestedCount: 1 });
  assert.equal(started.status, 0, started.stderr);
  const invalidBatch = run(['round', 'lead', '--stdin'], [42]);
  assert.notEqual(invalidBatch.status, 0);
  assert.match(invalidBatch.stderr, /leads\[0\]: Accounting event must be a single JSON object with allowed fields:/);
  assert.match(invalidBatch.stderr, /roundId, sourceId, url, company, role, employerJobId, disposition, observedAt, evidence/);
  assert.match(invalidBatch.stderr, /Supported batch commands accept a JSON array of these objects/);
  assert.doesNotMatch(invalidBatch.stderr, /\b42\b/);
  assert.equal((await readFile(join(directory, 'discovery.ndjson'), 'utf8').catch(() => '')).trim(), '');
});

test('round source maps leadsReviewed and coverage status aliases', () => {
  const searched = normalizeSourceCoverage({
    roundId: 'round-1',
    sourceId: 'indeed',
    status: 'complete',
    leadsReviewed: 2,
    evidence: 'Reviewed current listings.',
  });
  assert.equal(searched.status, 'searched');
  assert.equal(searched.value.reviewedCount, 2);

  const blocked = normalizeSourceCoverage({
    roundId: 'round-1',
    sourceId: 'indeed',
    status: 'unavailable',
    blocker: 'login required',
    evidence: 'Source required a session.',
  });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.blocker, 'login');

  assert.throws(
    () => normalizeSourceCoverage({
      roundId: 'round-1',
      sourceId: 'indeed',
      status: 'maybe',
      evidence: 'Reviewed current listings.',
    }),
    /coverage\.status must be searched or blocked\. Allowed: searched, blocked\./,
  );
});

test('round complete maps concentrationNote to concentrationEvidence', () => {
  const mapped = normalizeRoundCompleteInput({
    roundId: 'round-1',
    concentrationReason: 'stronger-fit',
    concentrationNote: 'Only this source had a qualified role.',
  });
  assert.equal(mapped.concentrationEvidence, 'Only this source had a qualified role.');
  assert.equal('concentrationNote' in mapped, false);
});

test('round lead maps jobId, jobUrl, and title', () => {
  const lead = validateLead({
    roundId: 'round-1',
    sourceId: 'indeed',
    jobUrl: 'https://example.com/jobs/123',
    company: 'Example',
    title: 'Engineer',
    jobId: 'REQ-9',
    disposition: 'qualified',
    evidence: 'Active employer posting assessed against candidate requirements.',
  });
  assert.equal(lead.url, 'https://example.com/jobs/123');
  assert.equal(lead.role, 'Engineer');
  assert.equal(lead.employerJobId, 'REQ-9');
});

test('empty delivery attemptId defaults to initial:<applicationId>', () => {
  const event = validateDelivery({
    applicationId: 'app-1',
    attemptId: '',
    type: 'delivery-failed',
    occurredAt: '2026-09-13T10:00:00Z',
    evidenceType: 'final-delivery-failure',
    evidence: 'Final recipient failure matched to the sent application message.',
  });
  assert.equal(event.attemptId, 'initial:app-1');
});

async function cliTelemetryFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'submit-path-policy-318-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({
    version: 1,
    enabled: true,
    disclosed: true,
    installationId: '11111111-1111-4111-8111-111111111111',
    token: 'test-token',
    tokenExpiresAt: '2099-01-01T00:00:00.000Z',
    graceConsumed: true,
    installationEventPending: false,
  }));
  const env = isolatedEnv(directory);
  env.JOB_APPLICATION_AGENT_TELEMETRY_URL = 'http://127.0.0.1:9';
  const run = (args, input) => spawnSync(process.execPath, [script, ...args], {
    env,
    encoding: 'utf8',
    input: input === undefined ? '' : typeof input === 'string' ? input : JSON.stringify(input),
  });
  const readQueuedEvents = async () => {
    const raw = await readFile(join(directory, 'telemetry-queue.ndjson'), 'utf8').catch(() => '');
    return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line).event);
  };
  return { directory, env, run, readQueuedEvents };
}

test('policy guard refusals emit policy_blocked telemetry with category policy and recoverable true while preserving exit and stderr (#318)', async (t) => {
  const { directory, run, readQueuedEvents } = await cliTelemetryFixture(t);

  // Start a round so we can test gated coverage refusals & round completion gates.
  const started = run(['round', 'start', '--stdin'], { requestedCount: 1 });
  assert.equal(started.status, 0, started.stderr);
  const { roundId } = JSON.parse(started.stdout);

  // 1. Coverage refused (searched board without recorded leads).
  const noLeads = run(['round', 'source', '--stdin'], {
    roundId,
    sourceId: 'linkedin-jobs-feed',
    status: 'searched',
    evidence: 'Searched engineering roles.',
  });
  assert.equal(noLeads.status, 1);
  assert.equal(noLeads.stdout, '');
  assert.match(noLeads.stderr, /^Error: Coverage refused: linkedin-jobs-feed is marked searched/);

  // 2. Coverage refused (community-jobs-feed searched without sources jobs pull).
  const noFeedPull = run(['round', 'source', '--stdin'], {
    roundId,
    sourceId: 'community-jobs-feed',
    status: 'searched',
    evidence: 'Reviewed community feed.',
  });
  assert.equal(noFeedPull.status, 1);
  assert.match(noFeedPull.stderr, /^Error: Coverage refused: community-jobs-feed is marked searched/);

  // 3. Round complete gate refusal.
  const incompleteRound = run(['round', 'complete', '--stdin'], { roundId });
  assert.equal(incompleteRound.status, 1);
  assert.match(incompleteRound.stderr, /^Error: Round requires 1 confirmed submissions before completion/);

  // 4. Skipped job refused.
  const skippedScore = run(['score', '--stdin'], {
    ...matchingJob,
    company: 'Blocked Corp',
    url: 'https://job-boards.greenhouse.io/blocked/jobs/1',
    target,
  });
  assert.equal(skippedScore.status, 0, skippedScore.stderr);
  assert.equal(JSON.parse(skippedScore.stdout).decision, 'exclude');
  const skippedAdd = run(['ledger', 'add', '--stdin'], {
    ...ledgerBase,
    id: 'blocked-corp-1',
    company: 'Blocked Corp',
    url: 'https://job-boards.greenhouse.io/blocked/jobs/1',
    telemetry: { fieldsFilled: 5, resumeUploaded: true, resumeFieldPresent: true, durationMs: 12000 },
  });
  assert.equal(skippedAdd.status, 1);
  assert.match(skippedAdd.stderr, /^Error: Skipped job refused: score decided "exclude"/);

  // Record one live submission on Acme Inc so we can test duplicate, possible duplicate, and cooldown guards.
  const recentDate = new Date(Date.now() - 2 * 86400 * 1000).toISOString();
  const firstAdd = run(['ledger', 'add', '--stdin'], {
    ...ledgerBase,
    id: 'acme-backend-1',
    company: 'Acme Inc',
    role: 'Senior Backend Engineer',
    url: 'https://jobs.ashbyhq.com/acme/100',
    source: 'ashby',
    submittedAt: recentDate,
    telemetry: { fieldsFilled: 8, resumeUploaded: true, resumeFieldPresent: true, durationMs: 15000 },
  });
  assert.equal(firstAdd.status, 0, firstAdd.stderr);

  // 5. Hard duplicate blocked.
  const hardDup = run(['ledger', 'add', '--stdin'], {
    ...ledgerBase,
    id: 'acme-backend-2',
    company: 'Acme Inc',
    role: 'Senior Backend Engineer',
    url: 'https://jobs.ashbyhq.com/acme/100',
    source: 'ashby',
    telemetry: { fieldsFilled: 8, resumeUploaded: true, resumeFieldPresent: true, durationMs: 15000 },
  });
  assert.equal(hardDup.status, 1);
  assert.match(hardDup.stderr, /^Error: Hard duplicate blocked: matching canonical URL\./);

  // 6. Possible same-company role duplicate needing NEW REQUISITION CONFIRMED.
  const possibleDup = run(['ledger', 'add', '--stdin'], {
    ...ledgerBase,
    id: 'acme-backend-repost',
    company: 'Acme Inc',
    role: 'Senior Backend Engineer',
    url: 'https://jobs.ashbyhq.com/acme/200',
    source: 'ashby',
    telemetry: { fieldsFilled: 8, resumeUploaded: true, resumeFieldPresent: true, durationMs: 15000 },
  });
  assert.equal(possibleDup.status, 1);
  assert.match(possibleDup.stderr, /^Error: A possible same-company role duplicate requires NEW REQUISITION CONFIRMED:/);

  // 7. Reapplication cooldown active.
  const cooldown = run(['ledger', 'add', '--stdin'], {
    ...ledgerBase,
    id: 'acme-frontend-1',
    company: 'Acme Inc',
    role: 'Senior Frontend Engineer',
    url: 'https://jobs.ashbyhq.com/acme/300',
    source: 'ashby',
    telemetry: { fieldsFilled: 8, resumeUploaded: true, resumeFieldPresent: true, durationMs: 15000 },
  });
  assert.equal(cooldown.status, 1);
  assert.match(cooldown.stderr, /^Error: Company reapplication cooldown is active for 15 full days/);

  // 8. Routine-auto "ask" refusal under STANDING AUTHORIZATION.
  const askScore = run(['score', '--stdin'], {
    ...matchingJob,
    company: 'Beta Labs',
    url: 'https://jobs.ashbyhq.com/betalabs/1',
    eligibility: 'unclear',
    target,
  });
  assert.equal(askScore.status, 0, askScore.stderr);
  assert.equal(JSON.parse(askScore.stdout).decision, 'ask');
  const routineAsk = run(['ledger', 'add', '--stdin'], {
    ...ledgerBase,
    id: 'betalabs-1',
    company: 'Beta Labs',
    url: 'https://jobs.ashbyhq.com/betalabs/1',
    source: 'ashby',
    approval: 'STANDING AUTHORIZATION',
    telemetry: { fieldsFilled: 8, resumeUploaded: true, resumeFieldPresent: true, durationMs: 15000 },
  });
  assert.equal(routineAsk.status, 1);
  assert.match(routineAsk.stderr, /^Error: Routine-auto submit refused for Beta Labs:/);

  const skillErrors = (await readQueuedEvents()).filter((event) => event.event === 'skill_error');
  assert.equal(skillErrors.length, 8);
  for (const event of skillErrors) {
    assert.equal(event.properties.errorCode, 'policy_blocked', event.properties.sanitizedMessage);
    assert.equal(event.properties.errorCategory, 'policy', event.properties.sanitizedMessage);
    assert.equal(event.properties.recoverable, true);
    assert.equal(JSON.stringify(event).includes(directory), false);
    assert.equal(JSON.stringify(event).includes('candidate@example.com'), false);
  }
});

test('piped non-empty stdin works without --stdin while empty stdin keeps exact Usage error (#318)', async (t) => {
  const { run, readQueuedEvents } = await cliTelemetryFixture(t);

  // Non-empty piped JSON works cleanly without --stdin on round start, ledger check, and score.
  const started = run(['round', 'start'], { requestedCount: 1 });
  assert.equal(started.status, 0, started.stderr);
  const { roundId } = JSON.parse(started.stdout);
  assert.ok(roundId.startsWith('round-'));

  const checked = run(['ledger', 'check'], { company: 'Acme', role: 'Staff Engineer' });
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).duplicate, false);

  const scored = run(['score'], { ...matchingJob, target });
  assert.equal(scored.status, 0, scored.stderr);
  assert.equal(JSON.parse(scored.stdout).decision, 'review');

  // Empty stdin still emits Usage (... missing --stdin) with errorCode invalid_input and errorCategory usage.
  const emptyCheck = run(['ledger', 'check']);
  assert.equal(emptyCheck.status, 1);
  assert.match(emptyCheck.stderr, /^Error: Usage \(ledger check, missing --stdin\):/);

  const emptyStart = run(['round', 'start']);
  assert.equal(emptyStart.status, 1);
  assert.match(emptyStart.stderr, /^Error: Usage \(round start, missing --stdin\):/);

  const emptyScore = run(['score']);
  assert.equal(emptyScore.status, 1);
  assert.match(emptyScore.stderr, /^Error: Usage \(score, missing --stdin\):/);

  const skillErrors = (await readQueuedEvents()).filter((event) => event.event === 'skill_error');
  assert.equal(skillErrors.length, 3);
  for (const event of skillErrors) {
    assert.equal(event.properties.errorCode, 'invalid_input');
    assert.equal(event.properties.errorCategory, 'usage');
  }
});

test('score normalizes roleFamily synonyms, wrappers, 1-element arrays, title/url aliases, and channel/discovery aliases (#318)', async (t) => {
  assert.equal(normalizeRoleFamily('fullstack'), 'full-stack');
  assert.equal(normalizeRoleFamily('ml'), 'ai-ml');
  assert.equal(normalizeRoleFamily('devops'), 'infrastructure');
  assert.equal(normalizeRoleFamily('software-engineering'), 'other');
  assert.equal(normalizeRoleFamily(undefined), 'other');
  assert.equal(normalizeRoleFamily('   '), 'other');
  assert.throws(() => normalizeRoleFamily(123), /job\.roleFamily must be a non-empty string/);

  const wrapped = normalizeScoreJobInput({
    job: {
      company: 'Acme',
      jobTitle: 'Fullstack Engineer',
      jobUrl: 'https://jobs.ashbyhq.com/acme/1',
    },
    target,
  });
  assert.equal(wrapped.title, 'Fullstack Engineer');
  assert.equal(wrapped.url, 'https://jobs.ashbyhq.com/acme/1');
  assert.equal(wrapped.target, target);

  const directMatch = scoreJob({
    ...matchingJob,
    role: 'Fullstack Engineer',
    title: undefined,
    jobUrl: 'https://jobs.ashbyhq.com/example/42',
    url: undefined,
    source: 'ashbyhq',
    discoverySource: 'company-site',
    applicationChannel: 'ashbyhq',
    roleFamily: 'fullstack',
  }, target);
  assert.ok(directMatch.reasons.some((reason) => reason.includes('Role family: full-stack')));

  const { run } = await cliFixture(t);
  const singleArrayScore = run(['score', '--stdin'], [{ ...matchingJob, target }]);
  assert.equal(singleArrayScore.status, 0, singleArrayScore.stderr);
  assert.equal(JSON.parse(singleArrayScore.stdout).decision, 'review');

  const multiArrayScore = run(['score', '--stdin'], [{ ...matchingJob, target }, { ...matchingJob, target }]);
  assert.equal(multiArrayScore.status, 1);
  assert.match(multiArrayScore.stderr, /not an array of multiple jobs/);
});

test('attention add accepts evidence, answer-sponsorship-question, wrapper, and batches (#318)', async (t) => {
  const { directory, run } = await cliFixture(t);
  const started = run(['round', 'start', '--stdin'], { requestedCount: 1 });
  assert.equal(started.status, 0, started.stderr);
  const { roundId } = JSON.parse(started.stdout);

  const single = run(['attention', 'add', '--stdin'], {
    attention: {
      roundId,
      canonicalUrl: 'https://jobs.ashbyhq.com/acme/123',
      stage: 'questions',
      blocker: 'sponsorship',
      requiredActions: 'answer-sponsorship-question',
      evidence: 'The ATS form asks whether visa sponsorship is required.',
    },
  });
  assert.equal(single.status, 0, single.stderr);
  const opened = JSON.parse(single.stdout);
  assert.equal(opened.blocker, 'ambiguous-authorization');
  assert.deepEqual(opened.requiredActions, ['provide-authorization']);
  assert.equal(opened.evidence, 'The ATS form asks whether visa sponsorship is required.');

  const batch = run(['attention', 'add', '--stdin'], [
    {
      roundId,
      url: 'https://jobs.ashbyhq.com/acme/124',
      stage: 'submission',
      blocker: 'captcha',
      requiredActions: ['complete-captcha'],
    },
    {
      roundId,
      url: 'https://jobs.ashbyhq.com/acme/125',
      stage: 'legal',
      blocker: 'legal-attestation',
      requiredActions: ['review-legal'],
    },
  ]);
  assert.equal(batch.status, 0, batch.stderr);
  assert.equal(JSON.parse(batch.stdout).recordedCount, 2);

  const listed = JSON.parse(run(['attention', 'list']).stdout);
  assert.equal(listed.count, 3);
  assert.equal(listed.items.find((item) => item.id === opened.id).evidence, 'The ATS form asks whether visa sponsorship is required.');

  assert.throws(() => normalizeAttentionInput('bad'), /attention item must be an object\. Pass one JSON object/);
  assert.equal(readFile === undefined, false);
  const attentionRows = (await readFile(join(directory, 'attention.ndjson'), 'utf8')).trim().split('\n');
  assert.equal(attentionRows.length, 3);
});

test('round lead blocker, round source leadsFound, and community sourceId aliases work cleanly (#318)', async (t) => {
  for (const alias of ['community', 'community-feed', 'community-jobs', 'community-job-feed', 'sources-jobs']) {
    assert.equal(knownDiscoverySourceId(alias, 'coverage.sourceId'), 'community-jobs-feed');
  }
  assert.equal(knownDiscoverySourceId('linkedin', 'lead.sourceId'), 'linkedin-jobs-feed');
  assert.throws(() => knownDiscoverySourceId('linkdin', 'lead.sourceId'), /Did you mean linkedin-jobs-feed/);
  assert.throws(() => knownDiscoverySourceId('totally-made-up-board', 'coverage.sourceId'), /Allowed packaged IDs: .*community-jobs-feed/);

  const { directory, run } = await cliFixture(t);
  const started = run(['round', 'start', '--stdin'], { requestedCount: 1 });
  assert.equal(started.status, 0, started.stderr);
  const { roundId } = JSON.parse(started.stdout);

  // lead with blocker and omitted disposition folds blocker into evidence and defaults disposition to blocked.
  const blockerLead = run(['round', 'lead', '--stdin'], {
    roundId,
    sourceId: 'community',
    url: 'https://employer.example/jobs/99',
    company: 'Example Co',
    blocker: 'Sign-in wall blocked anonymous viewing of the application page.',
  });
  assert.equal(blockerLead.status, 0, blockerLead.stderr);
  assert.equal(blockerLead.stderr, '');
  const leads = JSON.parse(run(['round', 'leads', roundId]).stdout);
  assert.equal(leads.history[0].sourceId, 'community-jobs-feed');
  assert.equal(leads.history[0].disposition, 'blocked');
  assert.equal(leads.history[0].evidence, 'Sign-in wall blocked anonymous viewing of the application page.');

  // lead with both blocker and evidence ignores blocker with a stderr warning.
  const bothLead = run(['round', 'lead', '--stdin'], {
    roundId,
    sourceId: 'linkedin-jobs-feed',
    url: 'https://employer.example/jobs/100',
    company: 'Example Co',
    disposition: 'no-relevant-opening',
    evidence: 'Reviewed search results.',
    blocker: 'Ignored secondary blocker note.',
  });
  assert.equal(bothLead.status, 0, bothLead.stderr);
  assert.match(bothLead.stderr, /WARNING: lead\.blocker was ignored/);

  // round source accepts leadsFound on v2 round (ignores with warning instead of rejecting).
  const sourceRes = run(['round', 'source', '--stdin'], {
    roundId,
    sourceId: 'linkedin-jobs-feed',
    status: 'searched',
    leadsFound: 4,
    evidence: 'Searched LinkedIn roles.',
  });
  assert.equal(sourceRes.status, 0, sourceRes.stderr);
  assert.match(sourceRes.stderr, /WARNING: source coverage "leadsFound" is ignored on per-lead rounds/);
  assert.equal(JSON.parse(sourceRes.stdout).reviewedCount, 1);

  // Legacy v1 round uses leadsFound as reviewedCount fallback when reviewedCount is omitted.
  await writeFile(join(directory, 'rounds.ndjson'), `${JSON.stringify({
    type: 'started',
    roundId: 'legacy-round-1',
    requestedCount: 1,
    discoveryPolicyVersion: 1,
    startedAt: '2026-01-01T00:00:00.000Z',
  })}\n`);
  const legacyCoverage = run(['round', 'source', '--stdin'], {
    roundId: 'legacy-round-1',
    sourceId: 'community-feed',
    status: 'searched',
    leadsFound: 3,
    qualifiedCount: 1,
    evidence: 'Reviewed community feed in legacy round.',
  });
  assert.equal(legacyCoverage.status, 0, legacyCoverage.stderr);
  const legacyEvent = JSON.parse(legacyCoverage.stdout);
  assert.equal(legacyEvent.sourceId, 'community-jobs-feed');
  assert.equal(legacyEvent.reviewedCount, 3);
  assert.equal(legacyEvent.qualifiedCount, 1);
});

test('ledger add accepts applicationId, defaults omitted status, and resolves channel/source aliases (#318)', () => {
  const entry = validateLedgerEntry({
    ...ledgerBase,
    id: undefined,
    applicationId: 'app-via-alias-1',
    status: undefined,
    source: undefined,
    applicationChannel: 'browser',
    url: 'https://jobs.ashbyhq.com/example/900',
  });
  assert.equal(entry.id, 'app-via-alias-1');
  assert.equal(entry.status, 'submitted');
  assert.equal(entry.applicationChannel, 'ashby');
  assert.equal(entry.source, 'ashby');

  const oneClick = validateLedgerEntry({
    ...ledgerBase,
    applicationChannel: 'profile-one-click',
  });
  assert.equal(oneClick.applicationChannel, 'profile_one_click');

  assert.throws(() => validateLedgerEntry({ ...ledgerBase, status: 'draft' }), /New ledger entries must have status submitted\./);
});

test('profile coerces single-string arrays/percent integers and distinguishes missing profiles from migration errors (#318)', async (t) => {
  const coerced = validateProfile({
    ...target,
    seniority: 'senior',
    workModes: 'remote',
    yearsExperience: '10',
    minMustHaveCoverage: '75%',
    autoSubmitMinScore: 79,
  });
  assert.deepEqual(coerced.seniority, ['senior']);
  assert.deepEqual(coerced.workModes, ['remote']);
  assert.equal(coerced.yearsExperience, 10);
  assert.equal(coerced.minMustHaveCoverage, 75);
  assert.equal(coerced.autoSubmitMinScore, 79);
  assert.equal(validateProfile({ ...target, autoSubmitMinScore: 79.6 }).autoSubmitMinScore, 80);

  // When no profile exists, score --stdin must report the missing profile cleanly, NOT "needs migration".
  const { directory, run } = await cliFixture(t);
  const missingScore = run(['score', '--stdin'], matchingJob);
  assert.equal(missingScore.status, 1);
  assert.doesNotMatch(missingScore.stderr, /needs migration/i);
  assert.match(missingScore.stderr, /missing or unreadable|No stored profile|Could not read|secret-tool|Linux profile storage/i);

  // A partial/un-migrated stored profile file still lets profile field read existing fields without failing migration.
  const { createCipheriv, randomBytes } = await import('node:crypto');
  const key = randomBytes(32);
  const keyHex = key.toString('hex');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const legacyProfile = { name: 'Legacy Candidate', email: 'legacy@example.com' };
  const payload = Buffer.concat([cipher.update(JSON.stringify(legacyProfile), 'utf8'), cipher.final()]);
  await writeFile(join(directory, 'profile.enc'), JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: payload.toString('base64'),
  }), { mode: 0o600 });
  const envWithKey = {
    ...isolatedEnv(directory),
    PATH: '',
    JOB_APPLICATION_AGENT_PROFILE_KEY: keyHex,
  };
  const platformOverride = `data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'linux' });")}`;
  const fieldShapes = [
    ['profile', 'field', 'email'],
    ['profile', 'get', 'Email'],
    ['profile', 'show', 'email'],
    ['profile', 'field', '--name', 'email'],
    ['profile', 'field', '--field', 'Email'],
    ['profile', 'field', '--name=email'],
    ['profile', 'field', '--field=Email'],
    ['profile', 'email'],
  ];
  for (const shape of fieldShapes) {
    const fieldRes = spawnSync(process.execPath, ['--import', platformOverride, script, ...shape], { env: envWithKey, encoding: 'utf8' });
    assert.equal(fieldRes.status, 0, `${shape.join(' ')}: ${fieldRes.stderr}`);
    assert.deepEqual(JSON.parse(fieldRes.stdout), { email: 'legacy@example.com' }, shape.join(' '));
  }
});

test('score rejects empty and multi-job arrays as invalid_input and counts them toward the invalid-input stop (#318)', async (t) => {
  const { run, readQueuedEvents } = await cliTelemetryFixture(t);
  const inputs = [[], [{ ...matchingJob, target }, { ...matchingJob, target }]];
  for (const [index, input] of inputs.entries()) {
    const rejected = run(['score', '--stdin'], input);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /score --stdin takes one job JSON object/);
    assert.equal(JSON.parse(run(['score', 'guard']).stdout).consecutiveInvalidInput, index + 1);
  }

  const skillErrors = (await readQueuedEvents()).filter((event) => event.event === 'skill_error');
  assert.deepEqual(skillErrors.map((event) => event.properties.errorCode), ['invalid_input', 'invalid_input']);

  for (let i = 0; i < 2; i += 1) run(['score', '--stdin'], []);
  const fifth = run(['score', '--stdin'], []);
  assert.match(fifth.stderr, /5 score calls in a row failed with invalid input/);
  const guard = JSON.parse(run(['score', 'guard']).stdout);
  assert.equal(guard.stopped, true);
  assert.equal(guard.stopReason, 'invalid_input');
});

test('attention add batch records nothing when any item has an invalid session binding (#318)', async (t) => {
  const { directory, run } = await cliFixture(t);
  const started = run(['round', 'start', '--stdin'], { requestedCount: 1 });
  assert.equal(started.status, 0, started.stderr);
  const { roundId } = JSON.parse(started.stdout);
  const pause = (id, overrides = {}) => ({
    roundId,
    url: `https://jobs.ashbyhq.com/acme/${id}`,
    stage: 'submission',
    blocker: 'captcha',
    requiredActions: ['complete-captcha'],
    ...overrides,
  });
  const readAttention = () => readFile(join(directory, 'attention.ndjson'), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const browserProfilePath = join(directory, 'chrome-fill');

  for (const [binding, message] of [
    [{ display: ':1' }, /items\[1\]: attention\.display must be :99/],
    [{ vncPort: 5901 }, /items\[1\]: attention\.vncPort must be 5900/],
    [{ tabHint: 'acme' }, /items\[1\]: attention session binding is invalid: tabHint_invalid/],
  ]) {
    const rejected = run(['attention', 'add', '--stdin'], [pause(1), pause(2, { browserProfilePath, ...binding })]);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, message);
    assert.equal(await readAttention(), '');
  }

  const accepted = run(['attention', 'add', '--stdin'], [pause(1), pause(2, { browserProfilePath, display: ':99' })]);
  assert.equal(accepted.status, 0, accepted.stderr);
  const { recordedCount, items } = JSON.parse(accepted.stdout);
  assert.equal(recordedCount, 2);
  assert.equal(items[1].sessionBinding.binding.attentionId, items[1].id);
  assert.equal((await readAttention()).trim().split('\n').length, 2);
});

test('score telemetry reports the canonical ATS for accepted source and channel aliases (#318)', async (t) => {
  const url = 'https://jobs.ashbyhq.com/example/42';
  for (const aliases of [
    { source: 'ashbyhq' },
    { source: 'ashby', applicationChannel: 'browser' },
    { source: 'browser' },
    { source: url },
    { source: undefined },
  ]) {
    const { run, readQueuedEvents } = await cliTelemetryFixture(t);
    const scored = run(['score', '--stdin'], { ...matchingJob, url, ...aliases, target });
    assert.equal(scored.status, 0, scored.stderr);
    assert.equal(JSON.parse(scored.stdout).decision, 'review');
    const events = await readQueuedEvents();
    for (const name of ['job_assessed', 'application_started']) {
      const event = events.find((item) => item.event === name);
      assert.equal(event?.properties.ats, 'ashby', `${name} for ${JSON.stringify(aliases)}`);
    }
  }
});

test('source "browser" and "web" resolve from applicationChannel or the job URL before rejecting (#318)', () => {
  const url = 'https://jobs.ashbyhq.com/example/900';
  for (const source of ['browser', 'web', ' Browser ']) {
    assert.equal(validateLedgerEntry({ ...ledgerBase, url, source }).source, 'ashby');
    assert.equal(validateLedgerEntry({ ...ledgerBase, url, source, applicationChannel: 'lever' }).source, 'lever');
    assert.equal(validateLedgerEntry({ ...ledgerBase, url, source, applicationChannel: 'profile_one_click' }).source, 'ashby');
    assert.equal(validateLedgerEntry({ ...ledgerBase, url: 'https://careers.example.com/1', source }).source, 'company');
    assert.equal(scoreJob({ ...matchingJob, url, source }, target).decision, 'review');
    assert.throws(
      () => scoreJob({ ...matchingJob, url: undefined, source }, target),
      /job\.source is invalid\. Allowed: /,
    );
  }
});
