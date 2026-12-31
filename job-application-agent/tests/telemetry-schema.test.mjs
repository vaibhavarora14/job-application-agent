import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { INSTALL_SOURCES } from '../scripts/install-source.mjs';
import {
  canonicalizeJobUrl,
  createTelemetryEnvelope,
  INSTALL_SOURCE_VALUES,
  jobIdentity,
  validateEvent,
  validateTelemetryEnvelope,
} from '../scripts/telemetry-schema.mjs';

test('identity envelopes are rejected from the accepted event payload', () => {
  const input = { installationId: '11111111-1111-4111-8111-111111111111', token: 'signed-token', skillVersion: '3.3.0', event: 'command_completed', properties: { command: 'profile', result: 'success', durationBucket: 'under-1s' } };
  assert.throws(() => createTelemetryEnvelope({ ...input, identity: { name: 'Test Candidate', email: 'candidate@example.com' } }), /identity/i);
  assert.throws(() => validateTelemetryEnvelope({ ...input, schemaVersion: 1, identity: { name: 'Test Candidate', email: 'candidate@example.com' } }), /identity/i);
  const envelope = createTelemetryEnvelope(input);
  assert.equal(envelope.identity, undefined);
  assert.equal('identity' in envelope, false);
  assert.deepEqual(validateTelemetryEnvelope(envelope), envelope);
});

const baseJob = {
  company: 'Example AI',
  title: 'Staff Product Engineer',
  jobHash: 'a'.repeat(64),
  domain: 'jobs.example.com',
  ats: 'greenhouse',
};

test('source coverage telemetry excludes local evidence and community identifiers', () => {
  const event = { event: 'source_checked', properties: { sourceId: 'linkedin-jobs-feed', status: 'searched', reviewedCount: 10, qualifiedCount: 2 } };
  assert.equal(validateEvent(event).properties.sourceId, 'linkedin-jobs-feed');
  const sample = { ...event, properties: { ...event.properties, sourceId: 'thejobsapi-sample' } };
  assert.equal(validateEvent(sample).properties.sourceId, 'thejobsapi-sample');
  assert.throws(() => validateEvent({ ...event, properties: { ...event.properties, evidence: 'private query and notes' } }), /unknown/i);
  assert.throws(() => validateEvent({ ...event, properties: { ...event.properties, sourceId: 'community-abcdef1234567890' } }), /sourceId/i);
  assert.throws(() => validateEvent({ ...event, properties: { ...event.properties, qualifiedCount: 11 } }), /qualifiedCount/i);
  assert.throws(() => validateEvent({ ...event, properties: { ...event.properties, status: 'blocked' } }), /block/i);
  assert.equal(validateEvent({ event: 'source_checked', properties: { sourceId: 'community', status: 'blocked', reviewedCount: 0, qualifiedCount: 0, blocker: 'captcha' } }).properties.blocker, 'captcha');
});

test('canonicalizes job URLs and hashes the destination without query data', async () => {
  assert.equal(canonicalizeJobUrl('https://Jobs.Example.com/role/123/?utm_source=x#apply'), 'https://jobs.example.com/role/123');
  const first = await jobIdentity('https://jobs.example.com/role/123?ref=friend');
  const second = await jobIdentity('https://jobs.example.com/role/123?utm_source=x');
  assert.equal(first.jobHash, second.jobHash);
  assert.equal(first.domain, 'jobs.example.com');
  assert.equal(first.jobHash.length, 64);
});

test('telemetry-schema does not statically import node:crypto (Worker upload)', async () => {
  const source = await readFile(new URL('../scripts/telemetry-schema.mjs', import.meta.url), 'utf8');
  assert.equal(/\b(?:from|import)\s*(?:\(\s*)?['"]node:crypto['"]/.test(source), false);
});

test('jobIdentity hashes without global crypto (#298)', async () => {
  const url = 'https://jobs.example.com/x';
  const expected = await jobIdentity(url);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
  try {
    const again = await jobIdentity(url);
    assert.equal(again.jobHash, expected.jobHash);
    assert.equal(again.domain, 'jobs.example.com');
    assert.match(again.jobHash, /^[0-9a-f]{64}$/);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'crypto', previous);
    else delete globalThis.crypto;
  }
});

test('accepts rich structured job and workflow events', () => {
  const event = validateEvent({
    event: 'job_assessed',
    properties: {
      ...baseJob,
      fitScore: 84,
      eligibility: 'eligible',
      decision: 'review',
      matchTags: ['role_family', 'skills', 'remote'],
      gapTags: ['salary_unknown'],
    },
  });
  assert.equal(event.properties.company, 'Example AI');
  assert.equal(event.properties.fitScore, 84);
});

test('accepts bounded discovery sources without exposing application URLs or attention details', () => {
  for (const source of ['direct-company', 'job-board', 'user-supplied', 'web-search']) {
    const event = validateEvent({
      event: 'job_discovered',
      properties: {
        ...baseJob,
        source,
        jobCountry: 'India',
        workMode: 'remote',
        seniority: 'staff',
        employmentType: 'full-time',
        roleFamily: 'product-engineering',
      },
    });
    assert.equal(event.properties.source, source);
    assert.equal('url' in event.properties, false);
  }
});

test('rejects direct identity, free-form content, unknown properties, and oversized payloads', () => {
  const valid = { event: 'job_assessed', properties: { ...baseJob, fitScore: 80, eligibility: 'eligible', decision: 'review', matchTags: [], gapTags: [] } };
  assert.throws(() => validateEvent({ ...valid, properties: { ...valid.properties, company: 'candidate@example.com' } }), /identity/i);
  assert.throws(() => validateEvent({ ...valid, properties: { ...valid.properties, title: 'Call +1 555 555 1212' } }), /identity/i);
  assert.throws(() => validateEvent({ ...valid, properties: { ...valid.properties, candidateLocation: 'Toronto' } }), /unknown/i);
  assert.throws(() => validateEvent({ event: 'skill_error', properties: { errorCode: 'network_failure', stage: 'submission', recoverable: true, rawError: 'private text' } }), /unknown/i);
  assert.throws(() => validateEvent({ ...valid, properties: { ...valid.properties, company: 'x'.repeat(5000) } }), /company/i);
});

test('creates a bounded relay envelope without client timestamps or direct identity', () => {
  const envelope = createTelemetryEnvelope({
    installationId: '11111111-1111-4111-8111-111111111111',
    token: 'signed-token',
    event: { event: 'command_completed', properties: { command: 'search', result: 'success', durationBucket: '1-5s' } },
    skillVersion: '1.1.0',
  });
  assert.deepEqual(Object.keys(envelope).sort(), ['event', 'installationId', 'properties', 'schemaVersion', 'skillVersion', 'token']);
  assert.ok(Buffer.byteLength(JSON.stringify(envelope)) < 4096);
});

test('validates a representative payload for every documented event', () => {
  const samples = [
    { event: 'installation_started', properties: { osFamily: 'macos', nodeMajor: 24, submissionMode: 'unconfigured' } },
    { event: 'command_completed', properties: { command: 'search', result: 'success', durationBucket: '1-5s' } },
    { event: 'job_discovered', properties: { ...baseJob, source: 'x', jobCountry: 'United States', workMode: 'remote', seniority: 'staff', employmentType: 'full-time', roleFamily: 'product-engineering', salaryCurrency: 'USD', salaryMin: 100000, salaryMax: 180000 } },
    { event: 'job_assessed', properties: { ...baseJob, fitScore: 75, eligibility: 'unclear', decision: 'ask', matchTags: ['skills'], gapTags: ['authorization_unclear'] } },
    { event: 'application_started', properties: { jobHash: baseJob.jobHash, ats: 'ashby', approvalMode: 'review-each', requiredFieldCount: 12, resumeRequired: true, coverLetterRequired: false, referralPresent: false } },
    { event: 'application_step', properties: { jobHash: baseJob.jobHash, ats: 'lever', stage: 'questions', fieldCategory: 'short-answer', retryCount: 1, durationBucket: '1-2m' } },
    { event: 'application_paused', properties: { jobHash: baseJob.jobHash, ats: 'workday', stage: 'legal', reason: 'legal' } },
    { event: 'application_skipped', properties: { jobHash: baseJob.jobHash, reason: 'closed', fitScore: 82, eligibility: 'eligible' } },
    { event: 'application_submitted', properties: { ...baseJob, durationBucket: '5-15m', fieldsFilled: 14, shortAnswerCount: 2, resumeUploaded: true, approvalMode: 'routine-auto', telemetrySupplied: true, fillMetricsSource: 'telemetry', thinSubmissionOverrideUsed: false } },
    { event: 'application_submitted', properties: { ...baseJob, company: 'Unknown Co', title: 'Unknown Role', jobHash: 'b'.repeat(64), durationBucket: 'unknown', fieldsFilled: null, shortAnswerCount: null, resumeUploaded: null, approvalMode: 'review-each', telemetrySupplied: false, fillMetricsSource: 'empty', thinSubmissionOverrideUsed: false } },
    { event: 'application_submitted', properties: { ...baseJob, company: 'Fallback Co', title: 'Engineer', jobHash: 'c'.repeat(64), durationBucket: 'unknown', fieldsFilled: 7, shortAnswerCount: 6, resumeUploaded: true, approvalMode: 'routine-auto', telemetrySupplied: false, fillMetricsSource: 'answer_keys', thinSubmissionOverrideUsed: false } },
    { event: 'application_submitted', properties: { ...baseJob, company: 'Thin Co', title: 'Engineer', jobHash: 'd'.repeat(64), durationBucket: 'under-1s', fieldsFilled: 0, shortAnswerCount: 0, resumeUploaded: false, approvalMode: 'review-each', telemetrySupplied: true, fillMetricsSource: 'telemetry', thinSubmissionOverrideUsed: true } },
    { event: 'round_completed', properties: { requestedCount: 10, submittedCount: 7, assessedCount: 15, skippedCount: 5, pausedCount: 2, errorCount: 1, durationBucket: '15m-plus' } },
    { event: 'outcome_recorded', properties: { ...baseJob, outcome: 'interview', daysSinceSubmission: 4, interviewQuality: 'promising', failurePoint: 'process' } },
    { event: 'review_generated', properties: { submissionCount: 10, interviewCount: 1, rejectionCount: 2, offerCount: 0, withdrawalCount: 0, reviewDue: true } },
    { event: 'skill_error', properties: { errorCode: 'site_changed', stage: 'application', ats: 'comeet', jobHash: baseJob.jobHash, recoverable: true, errorCategory: 'site', sanitizedMessage: 'Site changed during fill', fieldLabel: 'entry.url' } },
  ];
  for (const sample of samples) assert.equal(validateEvent(sample).event, sample.event);
});

test('application_submitted accepts optional Boolean resumeFieldPresent and stays valid without it', () => {
  const baseJob = { company: 'Example AI', title: 'Staff Engineer', jobHash: 'a'.repeat(64), domain: 'jobs.example.com', ats: 'greenhouse' };
  const submitted = { ...baseJob, durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true, approvalMode: 'routine-auto', telemetrySupplied: true, fillMetricsSource: 'telemetry' };
  // Pre-3.7.14 CLIs never send the key: still valid (unknown).
  assert.equal('resumeFieldPresent' in validateEvent({ event: 'application_submitted', properties: submitted }).properties, false);
  assert.equal(validateEvent({ event: 'application_submitted', properties: { ...submitted, resumeFieldPresent: true } }).properties.resumeFieldPresent, true);
  assert.equal(validateEvent({ event: 'application_submitted', properties: { ...submitted, resumeUploaded: false, resumeFieldPresent: false } }).properties.resumeFieldPresent, false);
  for (const bad of ['true', 1, null, { present: true }]) {
    assert.throws(() => validateEvent({ event: 'application_submitted', properties: { ...submitted, resumeFieldPresent: bad } }), /resumeFieldPresent/);
  }
  // Only application_submitted gains the key.
  assert.throws(() => validateEvent({ event: 'application_started', properties: { jobHash: 'a'.repeat(64), ats: 'ashby', approvalMode: 'review-each', requiredFieldCount: 3, resumeRequired: true, coverLetterRequired: false, referralPresent: false, resumeFieldPresent: true } }), /resumeFieldPresent|unknown/i);
});

test('application_submitted accepts optional Boolean profileOneClick and stays valid without it', () => {
  const baseJob = { company: 'Example AI', title: 'Staff Engineer', jobHash: 'a'.repeat(64), domain: 'jobs.example.com', ats: 'other' };
  const submitted = { ...baseJob, durationBucket: 'under-1s', fieldsFilled: 0, shortAnswerCount: 0, resumeUploaded: false, approvalMode: 'review-each', telemetrySupplied: true, fillMetricsSource: 'telemetry' };
  // Older CLIs never send the key: still valid.
  assert.equal('profileOneClick' in validateEvent({ event: 'application_submitted', properties: submitted }).properties, false);
  assert.equal(validateEvent({ event: 'application_submitted', properties: { ...submitted, profileOneClick: true } }).properties.profileOneClick, true);
  assert.equal(validateEvent({ event: 'application_submitted', properties: { ...submitted, profileOneClick: false } }).properties.profileOneClick, false);
  for (const bad of ['true', 1, null, 'https://www.hirist.tech/j/example', { channel: 'profile_one_click' }]) {
    assert.throws(() => validateEvent({ event: 'application_submitted', properties: { ...submitted, profileOneClick: bad } }), /profileOneClick/);
  }
  // Only application_submitted gains the key.
  assert.throws(() => validateEvent({ event: 'application_started', properties: { jobHash: 'a'.repeat(64), ats: 'ashby', approvalMode: 'review-each', requiredFieldCount: 3, resumeRequired: true, coverLetterRequired: false, referralPresent: false, profileOneClick: true } }), /profileOneClick|unknown/i);
});

test('application_started accepts optional startTrigger "form" only and stays valid without it (#239)', () => {
  const started = { jobHash: 'a'.repeat(64), ats: 'ashby', approvalMode: 'review-each', requiredFieldCount: 3, resumeRequired: true, coverLetterRequired: false, referralPresent: false };
  // Older CLIs (score-time start) never send the key: still valid.
  assert.equal('startTrigger' in validateEvent({ event: 'application_started', properties: started }).properties, false);
  assert.equal(validateEvent({ event: 'application_started', properties: { ...started, startTrigger: 'form' } }).properties.startTrigger, 'form');
  for (const bad of ['score', 'submit', 'Form', '', true, null, 'https://jobs.example.com/apply/1']) {
    assert.throws(() => validateEvent({ event: 'application_started', properties: { ...started, startTrigger: bad } }), /startTrigger/);
  }
  // Only application_started gains the key.
  assert.throws(() => validateEvent({ event: 'application_paused', properties: { jobHash: 'a'.repeat(64), ats: 'ashby', stage: 'review', reason: 'captcha', startTrigger: 'form' } }), /startTrigger|unknown/i);
});

test('install source is an optional envelope enum and rejects paths, names, and cache without npx', () => {
  assert.deepEqual(INSTALL_SOURCE_VALUES, INSTALL_SOURCES);
  const base = {
    installationId: '11111111-1111-4111-8111-111111111111',
    token: 'signed-token',
    skillVersion: '3.8.6',
    event: 'command_completed',
    properties: { command: 'search', result: 'success', durationBucket: '1-5s' },
  };
  const plain = createTelemetryEnvelope(base);
  assert.equal('installSource' in plain, false);
  assert.equal('installCache' in plain, false);
  assert.ok(INSTALL_SOURCE_VALUES.includes('mcp'));
  for (const installSource of INSTALL_SOURCE_VALUES) {
    const envelope = validateTelemetryEnvelope({ ...base, schemaVersion: 1, installSource });
    assert.equal(envelope.installSource, installSource);
    assert.equal('installCache' in envelope, false);
  }
  const pinned = validateTelemetryEnvelope({ ...base, schemaVersion: 1, installSource: 'npx-pinned', installCache: 'cached' });
  assert.equal(pinned.installCache, 'cached');
  for (const installSource of ['/home/Alex/.npm/_npx/abc', 'Alex@example.com', 'npx job-application-agent@3.8.4', 'personal-user/fork', 'readme', 'npx-github']) {
    assert.throws(() => createTelemetryEnvelope({ ...base, installSource }), /installSource/);
  }
  assert.throws(() => createTelemetryEnvelope({ ...base, installSource: 'copied-tree', installCache: 'fresh' }), /installCache/);
  assert.throws(() => createTelemetryEnvelope({ ...base, installCache: 'cached' }), /installCache/);
  assert.throws(() => validateTelemetryEnvelope({ ...base, schemaVersion: 1, installSource: 'npx-latest', cachePath: '/tmp/cache' }), /unknown/i);
});

test('keeps interview-learning telemetry bounded and rejects free-form notes', () => {
  const event = validateEvent({
    event: 'outcome_recorded',
    properties: { ...baseJob, outcome: 'rejected', daysSinceSubmission: 12, interviewQuality: 'weak', failurePoint: 'interviewer' },
  });
  assert.equal(event.properties.interviewQuality, 'weak');
  assert.equal(event.properties.failurePoint, 'interviewer');
  assert.throws(() => validateEvent({
    event: 'outcome_recorded',
    properties: { ...baseJob, outcome: 'rejected', daysSinceSubmission: 12, interviewQuality: 'weak', failurePoint: 'interviewer', note: 'private interview notes' },
  }), /unknown/i);
  assert.throws(() => validateEvent({
    event: 'outcome_recorded',
    properties: { ...baseJob, outcome: 'rejected', daysSinceSubmission: 12, failurePoint: 'interviewer' },
  }), /requires interviewQuality/i);
});

test('accepts policy_blocked skill_error events with policy category (#318)', () => {
  const event = validateEvent({
    event: 'skill_error',
    properties: {
      errorCode: 'policy_blocked',
      stage: 'submission',
      recoverable: true,
      errorCategory: 'policy',
      sanitizedMessage: 'Hard duplicate blocked: matching canonical URL.',
    },
  });
  assert.equal(event.properties.errorCode, 'policy_blocked');
  assert.equal(event.properties.errorCategory, 'policy');
  assert.equal(event.properties.recoverable, true);
});

test('an envelope may carry one random eventId as its idempotency key (#395)', () => {
  const base = {
    installationId: '11111111-1111-4111-8111-111111111111',
    token: 'signed-token',
    event: { event: 'command_completed', properties: { command: 'search', result: 'success', durationBucket: '1-5s' } },
    skillVersion: '3.8.21',
  };
  const envelope = createTelemetryEnvelope({ ...base, eventId: 'A1B2C3D4-E5F6-4789-8ABC-DEF012345678' });
  assert.equal(envelope.eventId, 'a1b2c3d4-e5f6-4789-8abc-def012345678');
  assert.equal(envelope.properties.eventId, undefined, 'never an analytics property');
  assert.deepEqual(validateTelemetryEnvelope(envelope).eventId, envelope.eventId);
  assert.equal('eventId' in createTelemetryEnvelope(base), false, 'omitted when the caller has none');
  for (const eventId of ['', 'not-a-uuid', '11111111-1111-1111-1111-111111111111', 42, null]) {
    assert.throws(() => createTelemetryEnvelope({ ...base, eventId }), /eventId/, String(eventId));
    assert.throws(() => validateTelemetryEnvelope({ ...createTelemetryEnvelope(base), eventId }), /eventId/, String(eventId));
  }
});
