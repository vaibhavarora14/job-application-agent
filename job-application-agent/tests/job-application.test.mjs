import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';

import {
  assertAndRecordThinOverrideUse,
  assertSubmissionFillGuard,
  isProfileOneClickSubmission,
  buildReview,
  commandCategory,
  durationBucket,
  entryOriginForFillMetrics,
  isLoggedNotAgentFilled,
  isThinSubmission,
  LOGGED_ENTRY_ORIGIN,
  JOB_APPROVAL_REVIEW_EACH,
  migrateProfile,
  normalizeSubmissionMode,
  stampSubmissionModeChoice,
  SUBMISSION_MODE_RESET_NOTICE,
  normalizeJobApprovalMode,
  normalizeThinSubmissionOverride,
  PROFILE_ONE_CLICK_CHANNEL,
  profileStatus,
  resolveSubmissionFillMetrics,
  routineAutoProfileThinSubmitError,
  scoreJob,
  telemetryApplicationPaused,
  telemetryApplicationSkipped,
  telemetryApplicationStarted,
  formOpen,
  telemetryApplicationSubmitted,
  PROFILE_FIELDS,
  skillErrorProperties,
  telemetryErrorCategory,
  telemetryErrorCode,
  telemetryErrorFieldLabel,
  telemetryJobAssessed,
  THIN_SUBMISSION_OVERRIDE,
  validateLedgerCheckCandidate,
  validateLedgerEntry,
  validateProfile,
  validateSubmissionTelemetry,
} from '../scripts/job-application.mjs';
import { validateLead } from '../scripts/application-accounting.mjs';
import { validateEvent } from '../scripts/telemetry-schema.mjs';

const thinOverride = (note = 'Candidate confirmed in chat that this empty ATS accept is intentional') => ({
  acknowledgment: THIN_SUBMISSION_OVERRIDE,
  candidateConfirmation: note,
});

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
  mustHaves: [
    { requirement: 'TypeScript', status: 'met', evidence: 'Resume skills and shipped products' },
    { requirement: 'React', status: 'met', evidence: 'Multiple production roles' },
    { requirement: 'Python', status: 'partial', evidence: 'Snorkel and Juvoxa' },
  ],
};

function isolatedCliEnv(directory) {
  return {
    ...process.env,
    JOB_APPLICATION_AGENT_STATE_DIR: directory,
    JOB_APPLICATION_AGENT_CLOUD_CONFIG: join(directory, 'cloud-config.json'),
    JOB_APPLICATION_AGENT_SOURCE_COMMUNITY_URL: 'http://127.0.0.1:9',
    // Never read the host's real stored profile (the ledger guard consults submissionMode).
    JOB_APPLICATION_AGENT_KEYCHAIN_SERVICE: `com.vaibhavarora.job-application-agent.test-${process.pid}-${Math.random().toString(36).slice(2)}`,
  };
}

function runCli(script, args, input, env, runtimeArgs = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...runtimeArgs, script, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}

test('validates a candidate-defined target profile', () => {
  assert.equal(validateProfile(target).name, 'Test Candidate');
  assert.throws(() => validateProfile({ ...target, roleFamilies: [] }), /non-empty/);
  assert.throws(() => validateProfile({ ...target, submissionMode: 'always' }), /review-each/);
});

test('returns the canonical resume path for direct browser uploads', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'public-job-agent-resume-path-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  const resume = join(directory, 'resume.pdf');
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  await writeFile(resume, '%PDF-1.7\ncanonical resume fixture');
  const env = isolatedCliEnv(directory);

  const result = JSON.parse(execFileSync(process.execPath, [script, 'resume', 'path'], { env, encoding: 'utf8' }));

  assert.equal(result.path, resume);
  assert.equal(result.firstJob.mode, 'review-each');
  assert.equal(result.firstJob.resumeImported, true);
  assert.equal(result.firstJob.autoSubmit, false);
});

test('returns a verified local resume cache while configured cloud storage is offline', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'public-job-agent-offline-resume-'));
  const cloudDirectory = await mkdtemp(join(tmpdir(), 'public-job-agent-offline-cloud-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(cloudDirectory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  const resume = join(directory, 'resume.pdf');
  const configPath = join(cloudDirectory, 'config.json');
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  await writeFile(resume, '%PDF-1.7\ncached resume fixture');
  await writeFile(configPath, JSON.stringify({ version: 2, url: 'https://127.0.0.1:9', token: 'offline-client-token-with-sufficient-length', clientId: 'offline-client' }), { mode: 0o600 });
  const env = { ...isolatedCliEnv(directory), JOB_APPLICATION_AGENT_CLOUD_CONFIG: configPath };

  const result = JSON.parse(execFileSync(process.execPath, [script, 'resume', 'path'], { env, encoding: 'utf8' }));

  assert.equal(result.path, resume);
  assert.equal(result.firstJob.resumeImported, true);
});

test('a missing secret-tool is a first run, not a migration error (#289)', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'job-agent-linux-profile-error-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  const platformOverride = `data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'linux' });")}`;
  const env = { ...isolatedCliEnv(directory), PATH: '' };

  const check = await runCli(script, ['profile', 'check'], undefined, env, ['--import', platformOverride]);
  assert.equal(check.code, 0, check.stderr);
  const parsed = JSON.parse(check.stdout);
  assert.equal(parsed.stored, false);
  assert.match(parsed.nextStep, /profile set --stdin/);
});

test('profile set with secret-tool missing stores the owner-only fallback (#289)', {
  skip: process.platform === 'win32',
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'job-agent-linux-fallback-set-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  const platformOverride = `data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'linux' });")}`;
  const env = { ...isolatedCliEnv(directory), PATH: '' };

  const set = await runCli(script, ['profile', 'set', '--stdin'], target, env, ['--import', platformOverride]);
  assert.equal(set.code, 0, set.stderr);
  const field = await runCli(script, ['profile', 'field', 'name'], undefined, env, ['--import', platformOverride]);
  assert.equal(field.code, 0, field.stderr);
  assert.equal(JSON.parse(field.stdout).name, target.name);
  const profileStat = await stat(join(directory, 'profile.enc'));
  const keyStat = await stat(join(directory, 'profile.key'));
  assert.equal(profileStat.mode & 0o777, 0o600);
  assert.equal(keyStat.mode & 0o777, 0o600);
});

test('a second locked-keyring profile read emits at most one skill_error (#289)', {
  skip: process.platform === 'win32',
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'job-agent-linux-sticky-auth-'));
  const toolDirectory = await mkdtemp(join(tmpdir(), 'job-agent-secret-tool-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(toolDirectory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  const captured = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    if (raw) captured.push(JSON.parse(raw));
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.url === '/v1/install'
      ? { installationId: '00000000-0000-4000-8000-000000000001', token: 'synthetic-relay-token', expiresAt: '2099-01-01T00:00:00.000Z' }
      : { accepted: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await writeFile(join(toolDirectory, 'secret-tool'), '#!/bin/sh\nprintf "%s\\n" "Cannot unlock the keyring" >&2\nexit 1\n', { mode: 0o755 });
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({
    version: 1, enabled: true, disclosed: true, graceConsumed: true, installationEventPending: false, contactEnabled: false,
    installationId: '00000000-0000-4000-8000-000000000001', token: 'synthetic-token', tokenExpiresAt: '2099-01-01T00:00:00.000Z',
  }));
  const platformOverride = `data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'linux' });")}`;
  const env = {
    ...isolatedCliEnv(directory),
    PATH: toolDirectory,
    JOB_APPLICATION_AGENT_TELEMETRY_URL: `http://127.0.0.1:${server.address().port}`,
  };
  const first = await runCli(script, ['profile', 'field', 'name'], undefined, env, ['--import', platformOverride]);
  const second = await runCli(script, ['profile', 'field', 'name'], undefined, env, ['--import', platformOverride]);
  assert.equal(first.code, 1);
  assert.equal(second.code, 1);
  assert.match(first.stderr, /Secret Service could not read the profile/);
  assert.match(second.stderr, /still unavailable in this run/);
  const skillErrors = captured.filter((body) => body.event === 'skill_error');
  assert.equal(skillErrors.length, 1);
  assert.equal(skillErrors[0].properties.errorCode, 'authentication_required');
  assert.equal(JSON.stringify(skillErrors).includes(directory), false);
  assert.equal(JSON.stringify(skillErrors).includes(target.name), false);
});

test('preserves an unavailable Linux Secret Service error for profile-dependent commands', {
  skip: process.platform === 'win32',
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'job-agent-linux-service-error-'));
  const toolDirectory = await mkdtemp(join(tmpdir(), 'job-agent-secret-tool-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(toolDirectory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  const toolPath = join(toolDirectory, 'secret-tool');
  const toolSource = '#!/bin/sh\nprintf "%s\\n" "secret-tool: Secret Service is unavailable" >&2\nexit 1\n';
  await writeFile(toolPath, toolSource, { mode: 0o755 });
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  const platformOverride = `data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'linux' });")}`;
  const env = { ...isolatedCliEnv(directory), PATH: toolDirectory };

  const result = await runCli(script, ['profile', 'field', 'name'], undefined, env, ['--import', platformOverride]);

  assert.equal(result.code, 1);
  assert.match(result.stderr, /Secret Service could not read the profile/);
  assert.match(result.stderr, /owner-only encrypted fallback/);
  assert.doesNotMatch(result.stderr, /profile needs migration/i);
  assert.equal(result.stderr.includes(directory), false);
});

test('migrates a legacy profile without discarding identity or salary preference', () => {
  const legacy = {
    name: 'Test Candidate', email: 'candidate@example.com', phone: '+1 555 0100',
    location: 'Bengaluru, India', workAuthorization: 'India', linkedin: 'https://linkedin.com/in/example',
    salaryPreference: 'INR 90 lakh annually',
  };
  const migrated = migrateProfile(legacy, {});
  assert.equal(migrated.name, legacy.name);
  assert.equal(migrated.targetCompensation, legacy.salaryPreference);
  assert.deepEqual(migrated.roleFamilies, ['product-engineering', 'full-stack', 'ai-ml']);
  assert.deepEqual(migrated.seniority, ['senior', 'staff']);
  assert.equal(migrated.submissionMode, 'review-each');
  assert.equal(migrated.autoSubmitMinScore, 80);
  assert.equal(migrated.manualReviewMinScore, 70);
  assert.equal(migrated.minMustHaveCoverage, 70);
  assert.equal(profileStatus(legacy).configured, false);
  assert.ok(profileStatus(legacy).legacyFields.includes('salaryPreference'));
  assert.equal(profileStatus(migrated).configured, true);
  const customized = migrateProfile({ ...migrated, autoSubmitMinScore: 85 }, {});
  assert.equal(customized.autoSubmitMinScore, 85);
});

test('scores a matching role from candidate preferences', () => {
  const result = scoreJob(matchingJob, target);
  assert.equal(result.decision, 'review');
  assert.equal(result.autoEligible, true);
  assert.equal(result.mustHaveCoverage, 83);
  assert.ok(result.score >= 80);
  assert.equal(scoreJob({ ...matchingJob, discoverySourceId: 'community-abcdef1234567890' }, target).decision, 'review');
});

test('unknown score enums name every allowed value, while roleFamily normalizes synonyms and unknown strings to other (#255, #318)', () => {
  const expectChoice = (overrides, message) => assert.throws(() => scoreJob({ ...matchingJob, ...overrides }, target), (error) => {
    assert.equal(error.message, message);
    return true;
  });
  expectChoice({ source: 'wellfound' }, 'job.source is invalid. Allowed: linkedin, greenhouse, lever, ashby, workable, comeet, workday, rippling, smartrecruiters, google-form, company, email, other.');
  expectChoice({ discoverySource: 'recruiter' }, 'job.discoverySource is invalid. Allowed: direct-company, linkedin, x, yc, hacker-news, job-board, email, user-supplied, web-search, other.');
  expectChoice({ applicationChannel: 'easy-apply' }, 'job.applicationChannel is invalid. Allowed: linkedin, greenhouse, lever, ashby, workable, comeet, workday, rippling, smartrecruiters, google-form, company, email, other, profile_one_click.');
  expectChoice({ seniority: 'executive' }, 'job.seniority is invalid. Allowed: junior, mid, senior, staff, principal, lead, manager, director, founding, unspecified.');
  expectChoice({ workMode: 'flexible' }, 'job.workMode is invalid. Allowed: remote, hybrid, onsite, unspecified.');
  expectChoice({ mustHaves: [{ requirement: 'TypeScript', status: 'yes' }] }, 'job.mustHaves[0].status is invalid. Allowed: met, partial, missing, unclear.');
  const omitted = scoreJob({ ...matchingJob, roleFamily: undefined }, target);
  assert.equal(typeof omitted.decision, 'string');
  const unknownFamily = scoreJob({ ...matchingJob, roleFamily: 'software-engineering' }, target);
  assert.equal(typeof unknownFamily.decision, 'string');
  assert.ok(unknownFamily.gaps.some((gap) => /Role family/i.test(gap)));

  const sourceError = (() => { try { scoreJob({ ...matchingJob, source: 'wellfound' }, target); } catch (error) { return error; } })();
  const sourceProps = skillErrorProperties(sourceError, 'assess');
  assert.equal(sourceProps.errorCategory, 'validation');
  assert.equal(sourceProps.errorCode, 'invalid_input');
  assert.equal(sourceProps.stage, 'assessment');
  assert.equal(sourceProps.fieldLabel, 'job.source');
  assert.deepEqual(Object.keys(sourceProps).sort(), ['errorCategory', 'errorCode', 'fieldLabel', 'recoverable', 'sanitizedMessage', 'stage']);
  sourceError.message += ' Assessment guard: this job failed with invalid input 3 times and will not be submitted.';
  const guarded = skillErrorProperties(sourceError, 'assess');
  assert.equal(guarded.errorCategory, 'submission');
  assert.equal(guarded.errorCode, 'invalid_input');
  assert.equal(guarded.stage, 'assessment');

  const channelError = (() => { try { scoreJob({ ...matchingJob, applicationChannel: 'easy-apply' }, target); } catch (error) { return error; } })();
  assert.equal(skillErrorProperties(channelError, 'assess').errorCategory, 'validation');
  const catalog = new Error('job.seniority is invalid. Allowed: intent, cloud, lease, duplicate, profile_one_click.');
  const catalogProps = skillErrorProperties(catalog, 'assess');
  assert.equal(catalogProps.errorCategory, 'validation');
  assert.equal(catalogProps.errorCode, 'invalid_input');
  assert.equal(catalogProps.stage, 'assessment');
  let dispositionError;
  try {
    validateLead({ version: 1, type: 'lead-reviewed', roundId: 'round-1', sourceId: 'direct', url: 'https://example.com/jobs/123', company: 'Example', disposition: 'skipped', evidence: 'Synthetic assessment.' });
  } catch (error) { dispositionError = error; }
  const dispositionProps = skillErrorProperties(dispositionError, 'round');
  const previousDisposition = skillErrorProperties(new Error('Invalid lead disposition.'), 'round');
  assert.equal(dispositionProps.errorCategory, previousDisposition.errorCategory);
  assert.equal(dispositionProps.errorCode, previousDisposition.errorCode);
  assert.equal(dispositionProps.stage, previousDisposition.stage);
  assert.equal(dispositionProps.fieldLabel, previousDisposition.fieldLabel);
  assert.equal(dispositionProps.errorCategory, 'validation');
  assert.equal(dispositionProps.errorCode, 'invalid_input');
});

test('applies posting, eligibility, work-mode, seniority and evidence gates before auto-submit', () => {
  assert.equal(scoreJob({ ...matchingJob, postingStatus: 'closed' }, target).decision, 'exclude');
  assert.equal(scoreJob({ ...matchingJob, postingStatus: 'unclear' }, target).decision, 'ask');
  assert.equal(scoreJob({ ...matchingJob, eligibility: 'ineligible' }, target).decision, 'exclude');
  assert.equal(scoreJob({ ...matchingJob, eligibility: 'unclear' }, target).decision, 'ask');
  assert.equal(scoreJob({ ...matchingJob, workMode: 'onsite' }, target).decision, 'exclude');
  assert.equal(scoreJob({ ...matchingJob, seniority: 'principal' }, target).decision, 'skip');
  assert.equal(scoreJob({ ...matchingJob, mustHaves: undefined }, target).decision, 'ask');
  assert.equal(scoreJob({ ...matchingJob, mustHaves: [{ requirement: 'Rust', status: 'unclear' }] }, target).decision, 'ask');
  assert.equal(scoreJob({ ...matchingJob, mustHaves: [{ requirement: 'Rust', status: 'missing' }] }, target).decision, 'skip');
});

test('keeps 70-79 scores manual and caps experience mismatches below auto-submit', () => {
  const manualRequirements = Array.from({ length: 10 }, (_, index) => ({ requirement: `Requirement ${index + 1}`, status: index < 7 ? 'met' : 'missing' }));
  const manual = scoreJob({ ...matchingJob, description: 'General software products', mustHaves: manualRequirements }, target);
  assert.equal(manual.decision, 'review');
  assert.equal(manual.autoEligible, false);
  assert.ok(manual.score >= 70 && manual.score < 80);

  const overlevel = scoreJob({ ...matchingJob, experienceMin: 2, experienceMax: 5 }, target);
  assert.equal(overlevel.decision, 'review');
  assert.equal(overlevel.autoEligible, false);
  assert.ok(overlevel.score <= 79);

  const customTarget = { ...target, seniority: [...target.seniority, 'lead'] };
  const lead = scoreJob({ ...matchingJob, seniority: 'lead' }, customTarget);
  assert.equal(lead.decision, 'review');
  assert.equal(lead.autoEligible, false);
});

test('skips published compensation below a comparable configured floor', () => {
  const compensatedTarget = { ...target, compensationFloor: { amount: 9000000, currency: 'INR', period: 'year' } };
  assert.equal(scoreJob({ ...matchingJob, salaryMaximum: 6000000, salaryCurrency: 'INR' }, compensatedTarget).decision, 'skip');
  const unknown = scoreJob({ ...matchingJob, salaryMaximum: undefined, salaryCurrency: undefined }, compensatedTarget);
  assert.equal(unknown.decision, 'review');
  assert.equal(unknown.autoEligible, true);
});

test('regresses the five confirmed rejection patterns', () => {
  const dave = scoreJob({ ...matchingJob, company: 'Dave Evans', title: 'Founding Engineer', postingStatus: 'closed', seniority: 'founding' }, target);
  assert.equal(dave.decision, 'exclude');

  const launchDarkly = scoreJob({ ...matchingJob, company: 'LaunchDarkly', eligibility: 'ineligible' }, target);
  assert.equal(launchDarkly.decision, 'exclude');

  const playPower = scoreJob({ ...matchingJob, company: 'PlayPower Labs', experienceMin: 2, experienceMax: 5 }, target);
  assert.equal(playPower.decision, 'review');
  assert.equal(playPower.autoEligible, false);
  assert.ok(playPower.score <= 79);

  const railway = scoreJob({
    ...matchingJob,
    company: 'Railway',
    mustHaves: [
      { requirement: 'TypeScript', status: 'met' },
      { requirement: 'React product architecture', status: 'met' },
      { requirement: 'Complex asynchronous deployment jobs', status: 'partial' },
      { requirement: 'GraphQL', status: 'missing' },
      { requirement: 'Temporal or Rust', status: 'missing' },
    ],
  }, target);
  assert.equal(railway.decision, 'skip');
  assert.equal(railway.autoEligible, false);

  const holepunch = scoreJob({
    ...matchingJob,
    company: 'Holepunch',
    title: 'Senior Node.js Software Engineer',
    postingStatus: 'closed',
    mustHaves: [{ requirement: 'P2P networking', status: 'missing' }],
  }, target);
  assert.equal(holepunch.decision, 'exclude');
});

test('excludes explicit ineligibility and candidate exclusions', () => {
  assert.equal(scoreJob({
    title: 'Staff Backend Engineer', company: 'Example', description: 'Python', source: 'lever', eligibility: 'ineligible', remote: true, locations: ['Canada'],
  }, target).decision, 'exclude');
  assert.equal(scoreJob({
    title: 'Staff Backend Engineer', company: 'Blocked Corp Ltd', description: 'Python', source: 'lever', eligibility: 'eligible', remote: true, locations: ['Canada'],
  }, target).decision, 'exclude');
});

test('pauses on unclear eligibility', () => {
  const result = scoreJob({
    title: 'Senior Backend Engineer', company: 'Example', description: 'Python', source: 'company', eligibility: 'unclear', remote: true, locations: ['Remote'],
  }, target);
  assert.equal(result.decision, 'ask');
});

test('ledger add reports every invalid field in one error and names source mix-ups (#295)', () => {
  const base = {
    company: 'Example',
    role: 'Senior Product Engineer',
    url: 'https://jobs.example.com/123',
    source: 'company',
    status: 'submitted',
    submittedAt: '2026-01-15T10:00:00.000Z',
    answers: {},
  };
  const missing = (() => { try { validateLedgerEntry(base); } catch (error) { return error; } })();
  assert.match(missing.message, /^ledger add: 2 fields invalid:/);
  assert.doesNotMatch(missing.message, /entry\.id /);
  assert.match(missing.message, /entry\.approval must be a non-empty string/);
  assert.match(missing.message, /entry\.score must be an integer from 0 to 100/);
  assert.equal(telemetryErrorFieldLabel(missing), 'entry.score');
  assert.equal(telemetryErrorCode(missing), 'invalid_input');

  assert.throws(
    () => validateLedgerEntry({
      ...base,
      id: 'example-role',
      approval: 'APPROVE SUBMIT',
      score: 80,
      source: 'job-board',
    }),
    (error) => {
      assert.match(error.message, /entry\.source "job-board" is a discoverySource; source is the ATS/);
      assert.match(error.message, /Allowed: linkedin, greenhouse, lever, ashby/);
      assert.doesNotMatch(error.message, /ledger add: \d+ fields invalid/);
      return true;
    },
  );
});

test('ledger check accepts title and jobUrl aliases (#295)', () => {
  assert.deepEqual(
    validateLedgerCheckCandidate({ company: 'Example', title: 'Senior Product Engineer' }),
    { company: 'Example', role: 'Senior Product Engineer' },
  );
  assert.deepEqual(
    validateLedgerCheckCandidate({ jobUrl: 'https://jobs.example.com/123' }),
    { url: 'https://jobs.example.com/123' },
  );
  try {
    validateLedgerCheckCandidate({ posting: 'ignored' });
  } catch (error) {
    assert.match(error.message, /Received keys: posting/);
    assert.match(error.message, /title is accepted as a role alias/);
    assert.doesNotMatch(error.message, /ignored/);
  }
});

test('accepts only confirmed submission ledger shapes', () => {
  const entry = {
    id: 'example-senior-product-engineer-2026-01-15',
    company: 'Example',
    role: 'Senior Product Engineer',
    url: 'https://jobs.example.com/123',
    source: 'company',
    score: 80,
    status: 'submitted',
    submittedAt: '2026-01-15T10:00:00.000Z',
    approval: 'APPROVE SUBMIT',
    answers: {},
  };
  assert.deepEqual(validateLedgerEntry(entry), { ...entry, applyKind: 'live' });
  assert.equal(validateLedgerEntry({ ...entry, employerJobId: 'greenhouse:123' }).employerJobId, 'greenhouse:123');
  assert.equal(validateLedgerEntry({ ...entry, id: 'workday-role', source: 'workday' }).source, 'workday');
  assert.throws(() => validateLedgerEntry({ ...entry, applyKind: 'fixture' }), /allowlist/);
  assert.throws(() => validateLedgerEntry({ ...entry, applyKind: 'vendor-sandbox' }), /allowlist/);
  assert.equal(validateLedgerEntry({
    ...entry,
    url: 'https://jobappagent.com/fixtures/greenhouse/',
    applyKind: 'vendor-sandbox',
  }).applyKind, 'fixture');
  assert.equal(validateLedgerEntry({
    ...entry,
    url: 'https://jobappagent.com/fixtures/lever/',
    applyKind: 'live',
  }).applyKind, 'fixture');
  assert.throws(() => validateLedgerEntry({ ...entry, status: 'draft' }), /submitted/);
  assert.throws(() => validateLedgerEntry({ ...entry, applyKind: 'demo' }), /applyKind/);
});

test('validates structured submission metrics without adding them to the ledger shape', () => {
  const metrics = { durationBucket: '5-15m', fieldsFilled: 14, shortAnswerCount: 2, resumeUploaded: true };
  // An explicit résumé upload implies the form had a résumé/CV field.
  assert.deepEqual(validateSubmissionTelemetry(metrics), { ...metrics, resumeFieldPresent: true });
  assert.deepEqual(validateSubmissionTelemetry({ durationMs: 70_000, fieldsFilled: 3, resumeUploaded: false }), {
    fieldsFilled: 3, resumeUploaded: false, durationBucket: '1-2m',
  });
  assert.equal(validateSubmissionTelemetry({ startedAt: '2026-10-13T10:00:00.000Z', endedAt: '2026-10-13T10:08:00.000Z' }).durationBucket, '5-15m');
  assert.throws(() => validateSubmissionTelemetry({ ...metrics, fieldsFilled: 1.5 }), /integer/i);
});

test('strips unknown telemetry keys with a warning, keeps valid ones, and hard-rejects PII', () => {
  const writes = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => {
    writes.push(String(chunk));
    return originalWrite.call(process.stderr, chunk, ...rest);
  };
  try {
    assert.deepEqual(validateSubmissionTelemetry({
      fieldsFilled: 9,
      resumeUploaded: true,
      durationBucket: '2-5m',
      otpVerified: true,
      otpVerifiedAt: '2026-10-15T04:00:00.000Z',
      mysteryAgentFlag: true,
    }), {
      fieldsFilled: 9,
      resumeUploaded: true,
      durationBucket: '2-5m',
      otpVerified: true,
      resumeFieldPresent: true,
    });
    assert.match(writes.join(''), /dropped unknown entry\.telemetry properties: otpVerifiedAt, mysteryAgentFlag/);
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.throws(
    () => validateSubmissionTelemetry({ fieldsFilled: 3, resumeUploaded: true, candidateName: 'Ada' }),
    /PII property: candidateName/,
  );
  assert.throws(
    () => validateSubmissionTelemetry({ fieldsFilled: 3, resumeUploaded: true, email: 'ada@example.com' }),
    /PII property: email/,
  );
  assert.throws(
    () => validateSubmissionTelemetry({ fieldsFilled: 3, resumeUploaded: true, identity: { name: 'Ada' } }),
    /PII property: identity/,
  );
  assert.throws(
    () => validateSubmissionTelemetry({ fieldsFilled: 3, resumeUploaded: true, otpVerified: 'yes' }),
    /otpVerified must be a Boolean/,
  );
});

test('resolves fill metrics from telemetry counts or answer keys without storing values', () => {
  assert.deepEqual(resolveSubmissionFillMetrics({ answers: {} }, {}), {
    fieldsFilled: 0, shortAnswerCount: 0, resumeUploaded: false, fillMetricsSource: 'empty',
  });
  assert.equal(resolveSubmissionFillMetrics({
    answers: { 'Full name': 'redacted', Resume: 'uploaded' },
  }, {}).fieldsFilled, 2);
  assert.equal(resolveSubmissionFillMetrics({
    answers: { 'Full name': 'redacted', Resume: 'uploaded' },
  }, {}).resumeUploaded, true);
  assert.equal(resolveSubmissionFillMetrics({
    answers: { 'Full name': 'redacted', Resume: 'uploaded' },
  }, {}).fillMetricsSource, 'answer_keys');
  assert.deepEqual(resolveSubmissionFillMetrics({ answers: {} }, { fieldsFilled: 12, resumeUploaded: true }), {
    fieldsFilled: 12, shortAnswerCount: 11, resumeUploaded: true, fillMetricsSource: 'telemetry',
  });
  // An incomplete block is not telemetry. The missing metric is not inferred, and the
  // supplied half is not kept: the result is the same answer-key fallback as no telemetry.
  const answers = { Email: 'filled', Resume: 'uploaded' };
  const onlyFields = resolveSubmissionFillMetrics({ answers }, { fieldsFilled: 9, resumeFieldPresent: true });
  assert.equal(onlyFields.fillMetricsSource, 'answer_keys');
  assert.equal(onlyFields.fieldsFilled, 2);
  assert.equal(onlyFields.resumeUploaded, true);
  assert.notEqual(onlyFields.fieldsFilled, 9);
  const onlyResume = resolveSubmissionFillMetrics({ answers }, { resumeUploaded: false, resumeFieldPresent: false });
  assert.equal(onlyResume.fillMetricsSource, 'answer_keys');
  assert.equal(onlyResume.fieldsFilled, 2);
  assert.equal(onlyResume.resumeUploaded, true);
  const both = resolveSubmissionFillMetrics({ answers }, { fieldsFilled: 4, resumeUploaded: false });
  assert.equal(both.fillMetricsSource, 'telemetry');
  assert.equal(both.fieldsFilled, 4);
  assert.equal(both.resumeUploaded, false);
});

test('guards empty ledger submissions unless thin override, profile one-click, or fixture apply', () => {
  const live = { applyKind: 'live', answers: {}, approval: 'APPROVE SUBMIT' };
  assert.throws(
    () => assertSubmissionFillGuard(live, resolveSubmissionFillMetrics(live, {})),
    /telemetry\.fieldsFilled[\s\S]*telemetry\.resumeUploaded[\s\S]*telemetry\.resumeFieldPresent/,
  );
  assert.throws(
    () => assertSubmissionFillGuard(live, resolveSubmissionFillMetrics(live, { fieldsFilled: 0, resumeUploaded: false })),
    /looks empty/i,
  );
  assert.throws(
    () => assertSubmissionFillGuard(
      live,
      resolveSubmissionFillMetrics(live, { fieldsFilled: 0, resumeUploaded: false }),
      THIN_SUBMISSION_OVERRIDE,
    ),
    /must be an object/i,
  );
  assert.throws(
    () => assertSubmissionFillGuard(
      { ...live, approval: 'STANDING AUTHORIZATION' },
      resolveSubmissionFillMetrics(live, { fieldsFilled: 0, resumeUploaded: false }),
      thinOverride(),
    ),
    /routine-auto|unattended|STANDING AUTHORIZATION/i,
  );
  assert.throws(
    () => assertSubmissionFillGuard(
      live,
      resolveSubmissionFillMetrics(live, { fieldsFilled: 0, resumeUploaded: false }),
      thinOverride(),
      { approvalMode: 'routine-auto' },
    ),
    /routine-auto|unattended/i,
  );
  const attended = assertSubmissionFillGuard(
    live,
    resolveSubmissionFillMetrics(live, { fieldsFilled: 0, resumeUploaded: false }),
    thinOverride('Candidate confirmed empty apply for role A in conversation'),
  );
  assert.equal(attended.thinSubmissionOverrideUsed, true);
  assert.equal(attended.path, 'thin_override');

  const oneClick = assertSubmissionFillGuard(
    { ...live, applicationChannel: PROFILE_ONE_CLICK_CHANNEL, approval: 'STANDING AUTHORIZATION' },
    resolveSubmissionFillMetrics(live, { fieldsFilled: 0, resumeUploaded: false, profileResumeOnFile: true }),
  );
  assert.equal(oneClick.path, 'profile_one_click');
  assert.equal(oneClick.thinSubmissionOverrideUsed, false);

  assert.doesNotThrow(() => assertSubmissionFillGuard(
    live,
    resolveSubmissionFillMetrics(live, { fieldsFilled: 9, resumeUploaded: true }),
  ));
  assert.equal(assertSubmissionFillGuard(
    { url: 'https://jobappagent.com/fixtures/greenhouse/', applyKind: 'live', answers: {} },
    resolveSubmissionFillMetrics({ answers: {} }, {}),
  ).path, 'fixture');
  assert.throws(
    () => assertSubmissionFillGuard(
      { url: 'https://jobs.example.com/not-a-fixture', applyKind: 'fixture', answers: {}, approval: 'APPROVE SUBMIT' },
      resolveSubmissionFillMetrics({ answers: {} }, {}),
    ),
    /telemetry\.fieldsFilled/,
  );
});

test('normalizes thin override objects and rejects bare strings', () => {
  assert.throws(() => normalizeThinSubmissionOverride(THIN_SUBMISSION_OVERRIDE), /must be an object/i);
  assert.throws(() => normalizeThinSubmissionOverride({ acknowledgment: THIN_SUBMISSION_OVERRIDE, candidateConfirmation: 'too short' }), /16/);
  const note = 'Candidate confirmed this empty ATS accept for Acme Eng in chat';
  assert.deepEqual(normalizeThinSubmissionOverride(thinOverride(note)), {
    acknowledgment: THIN_SUBMISSION_OVERRIDE,
    candidateConfirmation: note,
  });
});

test('blocks ledger add for empty fill metrics without thin override', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'public-job-agent-empty-submit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  const env = isolatedCliEnv(directory);
  const base = {
    id: 'empty-submit-role', company: 'Example', role: 'Engineer', url: 'https://jobs.example.com/empty-submit',
    source: 'lever', score: 80, status: 'submitted', submittedAt: '2026-10-13T18:00:00Z', approval: 'APPROVE SUBMIT', answers: {},
  };
  const missing = await runCli(script, ['ledger', 'add', '--stdin'], base, env);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /telemetry\.fieldsFilled/);
  assert.match(missing.stderr, /telemetry\.resumeUploaded/);
  assert.match(missing.stderr, /telemetry\.resumeFieldPresent/);
  assert.match(missing.stderr, /Nothing was recorded/);
  const zero = await runCli(script, ['ledger', 'add', '--stdin'], {
    ...base, telemetry: { fieldsFilled: 0, resumeUploaded: false, durationBucket: 'under-1s' },
  }, env);
  assert.equal(zero.code, 1);
  assert.match(zero.stderr, /looks empty/i);
  const routineRejected = await runCli(script, ['ledger', 'add', '--stdin'], {
    ...base,
    id: 'empty-submit-routine-ack',
    url: 'https://jobs.example.com/empty-submit-routine-ack',
    approval: 'STANDING AUTHORIZATION',
    telemetry: { fieldsFilled: 0, resumeUploaded: false, durationBucket: 'under-1s' },
    thinSubmissionOverride: thinOverride('Candidate confirmed empty apply for routine batch job one'),
  }, env);
  assert.equal(routineRejected.code, 1);
  assert.match(routineRejected.stderr, /routine-auto|STANDING AUTHORIZATION|unattended/i);
  const bareString = await runCli(script, ['ledger', 'add', '--stdin'], {
    ...base,
    id: 'empty-submit-bare',
    approval: 'APPROVE SUBMIT',
    url: 'https://jobs.example.com/empty-submit-bare',
    telemetry: { fieldsFilled: 0, resumeUploaded: false, durationBucket: 'under-1s' },
    thinSubmissionOverride: THIN_SUBMISSION_OVERRIDE,
  }, env);
  assert.equal(bareString.code, 1);
  assert.match(bareString.stderr, /must be an object/i);
  const allowed = await runCli(script, ['ledger', 'add', '--stdin'], {
    ...base,
    id: 'empty-submit-ack',
    company: 'Empty Ack Co',
    role: 'Empty Apply Engineer',
    approval: 'APPROVE SUBMIT',
    url: 'https://jobs.example.com/empty-submit-ack',
    telemetry: { fieldsFilled: 0, resumeUploaded: false, resumeFieldPresent: false, durationBucket: 'under-1s' },
    thinSubmissionOverride: thinOverride('Candidate confirmed empty apply for Empty Ack Co Engineer in chat'),
  }, env);
  assert.equal(allowed.code, 0, allowed.stderr);
  const reused = await runCli(script, ['ledger', 'add', '--stdin'], {
    ...base,
    id: 'empty-submit-reuse',
    company: 'Reuse Co',
    role: 'Reuse Engineer',
    approval: 'APPROVE SUBMIT',
    url: 'https://jobs.example.com/empty-submit-reuse',
    telemetry: { fieldsFilled: 0, resumeUploaded: false, resumeFieldPresent: false, durationBucket: 'under-1s' },
    thinSubmissionOverride: thinOverride('Candidate confirmed empty apply for Empty Ack Co Engineer in chat'),
  }, env);
  assert.equal(reused.code, 1);
  assert.match(reused.stderr, /already used for a different job/i);
  const oneClick = await runCli(script, ['ledger', 'add', '--stdin'], {
    ...base,
    id: 'hirist-one-click',
    company: 'Hirist Co',
    role: 'Backend Engineer',
    url: 'https://www.hirist.tech/j/example-role-1',
    source: 'other',
    applicationChannel: PROFILE_ONE_CLICK_CHANNEL,
    telemetry: { fieldsFilled: 0, resumeUploaded: false, profileResumeOnFile: true, resumeFieldPresent: false, durationBucket: 'under-1s' },
  }, env);
  assert.equal(oneClick.code, 0, oneClick.stderr);
  const filled = await runCli(script, ['ledger', 'add', '--stdin'], {
    ...base,
    id: 'filled-submit-role',
    company: 'Filled Co',
    role: 'Filled Apply Engineer',
    url: 'https://jobs.example.com/filled-submit',
    telemetry: { fieldsFilled: 11, shortAnswerCount: 2, resumeUploaded: true, durationBucket: '5-15m' },
  }, env);
  assert.equal(filled.code, 0, filled.stderr);
});

test('records thin override use per confirmation digest and emits override telemetry flag', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'public-job-agent-thin-override-'));
  const previousStateDir = process.env.JOB_APPLICATION_AGENT_STATE_DIR;
  process.env.JOB_APPLICATION_AGENT_STATE_DIR = directory;
  t.after(async () => {
    if (previousStateDir == null) delete process.env.JOB_APPLICATION_AGENT_STATE_DIR;
    else process.env.JOB_APPLICATION_AGENT_STATE_DIR = previousStateDir;
    await rm(directory, { recursive: true, force: true });
  });
  const note = 'Candidate confirmed empty apply for Override Co role in conversation';
  await assertAndRecordThinOverrideUse(note, 'https://jobs.example.com/thin-a');
  await assert.rejects(
    () => assertAndRecordThinOverrideUse(note, 'https://jobs.example.com/thin-b'),
    /already used for a different job/i,
  );
  await assertAndRecordThinOverrideUse(note, 'https://jobs.example.com/thin-a?utm=1');
  const entry = {
    company: 'Override Co', role: 'Engineer', url: 'https://jobs.example.com/thin-telemetry',
    source: 'other', approval: 'APPROVE SUBMIT', answers: {},
  };
  const used = await telemetryApplicationSubmitted(entry, {
    telemetrySupplied: true,
    fillMetricsSource: 'telemetry',
    fieldsFilled: 0,
    resumeUploaded: false,
    durationBucket: 'under-1s',
    thinSubmissionOverrideUsed: true,
  });
  assert.equal(used.properties.thinSubmissionOverrideUsed, true);
  const unused = await telemetryApplicationSubmitted(entry, {
    telemetrySupplied: true,
    fillMetricsSource: 'telemetry',
    fieldsFilled: 4,
    resumeUploaded: true,
    durationBucket: '2-5m',
  });
  assert.equal('thinSubmissionOverrideUsed' in unused.properties, false);
});

test('validates optional resumeFieldPresent as a Boolean and infers it only from an explicit upload', () => {
  // Agent-reported: true = form had a résumé/CV upload field, false = it had none.
  assert.equal(validateSubmissionTelemetry({ fieldsFilled: 6, resumeUploaded: false, resumeFieldPresent: false }).resumeFieldPresent, false);
  assert.equal(validateSubmissionTelemetry({ fieldsFilled: 6, resumeUploaded: false, resumeFieldPresent: true }).resumeFieldPresent, true);
  assert.equal(validateSubmissionTelemetry({ fieldsFilled: 6, resumeUploaded: true, resumeFieldPresent: true }).resumeFieldPresent, true);
  // Unknown stays unknown: no key at all, whether omitted (refused later by ledger add) or the explicit "unknown".
  assert.equal('resumeFieldPresent' in validateSubmissionTelemetry({ fieldsFilled: 6, resumeUploaded: false }), false);
  assert.equal('resumeFieldPresent' in validateSubmissionTelemetry({ fieldsFilled: 6, resumeUploaded: false, resumeFieldPresent: 'unknown' }), false);
  assert.equal('resumeFieldPresent' in validateSubmissionTelemetry({ fieldsFilled: 6 }), false);
  assert.equal('resumeFieldPresent' in validateSubmissionTelemetry({ fieldsFilled: 6, resumeUploaded: false, resumeFieldPresent: null }), false);
  // Explicit upload implies a field.
  assert.equal(validateSubmissionTelemetry({ fieldsFilled: 6, resumeUploaded: true }).resumeFieldPresent, true);
  for (const bad of ['yes', 'true', 1, 0, {}, []]) {
    assert.throws(() => validateSubmissionTelemetry({ fieldsFilled: 6, resumeUploaded: false, resumeFieldPresent: bad }), /resumeFieldPresent must be true .*false .*or "unknown"/);
  }
  assert.throws(
    () => validateSubmissionTelemetry({ fieldsFilled: 6, resumeUploaded: true, resumeFieldPresent: false }),
    /resumeFieldPresent cannot be false when resumeUploaded is true/,
  );
  // Answer-key heuristics never fabricate the field.
  const fromKeys = resolveSubmissionFillMetrics({ answers: { Resume: 'uploaded', Email: 'filled' } }, {});
  assert.equal(fromKeys.resumeUploaded, true);
  assert.equal('resumeFieldPresent' in fromKeys, false);
  assert.equal(resolveSubmissionFillMetrics({ answers: {} }, { fieldsFilled: 3, resumeUploaded: false, resumeFieldPresent: false }).resumeFieldPresent, false);
});

test('application_submitted carries resumeFieldPresent only when known and still validates', async () => {
  const entry = {
    company: 'Field Co', role: 'Engineer', url: 'https://jobs.example.com/resume-field',
    source: 'greenhouse', approval: 'STANDING AUTHORIZATION', answers: {},
  };
  const base = { telemetrySupplied: true, fillMetricsSource: 'telemetry', fieldsFilled: 5, shortAnswerCount: 1, durationBucket: '2-5m' };
  const present = await telemetryApplicationSubmitted(entry, { ...base, resumeUploaded: true, resumeFieldPresent: true });
  assert.equal(present.properties.resumeFieldPresent, true);
  const none = await telemetryApplicationSubmitted(entry, { ...base, resumeUploaded: false, resumeFieldPresent: false });
  assert.equal(none.properties.resumeFieldPresent, false);
  const unknown = await telemetryApplicationSubmitted(entry, { ...base, resumeUploaded: false });
  assert.equal('resumeFieldPresent' in unknown.properties, false);
  const empty = await telemetryApplicationSubmitted(entry, { telemetrySupplied: false, fillMetricsSource: 'empty' });
  assert.equal('resumeFieldPresent' in empty.properties, false);
  for (const event of [present, none, unknown, empty]) assert.deepEqual(validateEvent(event), event);
  assert.equal(JSON.stringify(present).includes('resume.pdf'), false);
});

test('application_submitted carries Boolean profileOneClick from the same rule as the fill guard', async () => {
  const live = {
    company: 'Hirist Co', role: 'Backend Engineer', url: 'https://www.hirist.tech/j/example-role-1',
    source: 'other', approval: 'APPROVE SUBMIT', answers: {},
  };
  const oneClickEntry = { ...live, applicationChannel: PROFILE_ONE_CLICK_CHANNEL };
  const oneClickMetrics = resolveSubmissionFillMetrics(oneClickEntry, { fieldsFilled: 0, resumeUploaded: false, profileResumeOnFile: true });
  const send = async (entry, metrics) => telemetryApplicationSubmitted(entry, { ...metrics, telemetrySupplied: true });

  // True: the honest profile one-click path the guard allows (0 fields, no résumé, profile résumé on file).
  assert.equal(assertSubmissionFillGuard(oneClickEntry, oneClickMetrics).path, 'profile_one_click');
  assert.equal(isProfileOneClickSubmission(oneClickEntry, oneClickMetrics), true);
  const yes = await send(oneClickEntry, oneClickMetrics);
  assert.equal(yes.properties.profileOneClick, true);

  // False: an ordinary filled submit, the one-click channel without profileResumeOnFile, a
  // one-click channel that still filled fields, and an attended thin override.
  const filledMetrics = resolveSubmissionFillMetrics(live, { fieldsFilled: 6, resumeUploaded: true });
  const noProfileResume = resolveSubmissionFillMetrics(oneClickEntry, { fieldsFilled: 3, resumeUploaded: false });
  const oneClickFilled = resolveSubmissionFillMetrics(oneClickEntry, { fieldsFilled: 2, resumeUploaded: false, profileResumeOnFile: true });
  const thin = resolveSubmissionFillMetrics(live, { fieldsFilled: 0, resumeUploaded: false });
  const no = [
    await send(live, filledMetrics),
    await send(oneClickEntry, noProfileResume),
    await send(oneClickEntry, oneClickFilled),
    await telemetryApplicationSubmitted(live, { ...thin, telemetrySupplied: true, thinSubmissionOverrideUsed: true }),
    await telemetryApplicationSubmitted(oneClickEntry, { telemetrySupplied: false, fillMetricsSource: 'empty' }),
  ];
  for (const event of no) assert.equal(event.properties.profileOneClick, false);
  assert.equal(assertSubmissionFillGuard(oneClickEntry, oneClickFilled).path, 'filled');
  // An allowlisted fixture URL is not the one-click path. A caller-supplied fixture kind
  // on a live URL does not take the URL off that path.
  assert.equal(isProfileOneClickSubmission({
    ...oneClickEntry,
    url: 'https://jobappagent.com/fixtures/greenhouse/',
  }, oneClickMetrics), false);
  assert.equal(isProfileOneClickSubmission({ ...oneClickEntry, applyKind: 'fixture' }, oneClickMetrics), true);

  // Boolean only, never the job URL or résumé details; every shape validates against the relay schema.
  for (const event of [yes, ...no]) {
    assert.equal(typeof event.properties.profileOneClick, 'boolean');
    assert.deepEqual(validateEvent(event), event);
    assert.equal(JSON.stringify(event).includes('hirist.tech/j/'), false);
  }
  // Omitted (older CLIs): still a valid application_submitted.
  const { profileOneClick: _omit, ...legacy } = yes.properties;
  assert.equal('profileOneClick' in validateEvent({ event: 'application_submitted', properties: legacy }).properties, false);
});

test('ledger add emits resumeFieldPresent to the relay and keeps it out of the ledger row', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'job-agent-resume-field-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const captured = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    captured.push(JSON.parse(raw));
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ accepted: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: true, disclosed: true, graceConsumed: true, installationEventPending: false, identityEnabled: false, installationId: crypto.randomUUID(), token: 'synthetic-token', tokenExpiresAt: '2099-01-01T00:00:00Z' }));
  const env = { ...isolatedCliEnv(directory), JOB_APPLICATION_AGENT_TELEMETRY_URL: `http://127.0.0.1:${server.address().port}` };
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  const entry = (slug, telemetry) => ({
    id: `resume-field-${slug}`, company: `Field ${slug}`, role: 'Engineer', url: `https://jobs.example.com/resume-field-${slug}`,
    source: 'lever', score: 80, status: 'submitted', submittedAt: '2026-10-20T04:00:00Z', approval: 'APPROVE SUBMIT', answers: {}, telemetry,
  });
  for (const [slug, telemetry] of [
    ['none', { durationBucket: '1-2m', fieldsFilled: 6, shortAnswerCount: 1, resumeUploaded: false, resumeFieldPresent: false }],
    ['present', { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true, resumeFieldPresent: true }],
    ['unknown', { durationBucket: '2-5m', fieldsFilled: 6, shortAnswerCount: 1, resumeUploaded: false, resumeFieldPresent: 'unknown' }],
  ]) {
    const result = await runCli(script, ['ledger', 'add', '--stdin'], entry(slug, telemetry), env);
    assert.equal(result.code, 0, result.stderr);
  }
  const submitted = Object.fromEntries(captured
    .filter((body) => body.event === 'application_submitted')
    .map((body) => [body.properties.company, body.properties]));
  assert.equal(submitted['Field none'].resumeFieldPresent, false);
  assert.equal(submitted['Field present'].resumeFieldPresent, true);
  assert.equal('resumeFieldPresent' in submitted['Field unknown'], false);
  const stored = (await readFile(join(directory, 'applications.ndjson'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  for (const row of stored) assert.equal('resumeFieldPresent' in row, false);
});

test('ordinary application_submitted stays within the pre-3.7.9 relay property set', async () => {
  // Relays deployed before 3.7.9 reject unknown properties. 3.7.9 always sent
  // thinSubmissionOverrideUsed and every submit was dropped at the relay.
  const PRE_379_RELAY_KEYS = new Set([
    'company', 'title', 'jobHash', 'domain', 'ats', 'durationBucket', 'fieldsFilled', 'shortAnswerCount',
    'resumeUploaded', 'approvalMode', 'telemetrySupplied', 'fillMetricsSource',
  ]);
  const entry = {
    company: 'Compat Co', role: 'Engineer', url: 'https://jobs.example.com/compat',
    source: 'greenhouse', approval: 'STANDING AUTHORIZATION', answers: {},
  };
  const event = await telemetryApplicationSubmitted(entry, {
    telemetrySupplied: true, fillMetricsSource: 'telemetry', fieldsFilled: 9, shortAnswerCount: 1, resumeUploaded: true, durationBucket: '2-5m',
    thinSubmissionOverrideUsed: false,
  });
  // profileOneClick (Boolean, always sent by newer CLIs) is the one addition: the client resends
  // without it when a relay that predates the key answers invalid_event (see telemetry-client tests).
  assert.equal(event.properties.profileOneClick, false);
  const unknown = Object.keys(event.properties).filter((key) => !PRE_379_RELAY_KEYS.has(key) && key !== 'profileOneClick');
  assert.deepEqual(unknown, []);
});

test('requires review at each ten confirmed submissions', () => {
  const entries = Array.from({ length: 10 }, (_, index) => ({ status: 'submitted', submittedAt: `2026-01-${String(index + 1).padStart(2, '0')}T10:00:00Z` }));
  assert.equal(buildReview(entries).reviewDue, true);
  assert.equal(buildReview(entries.slice(0, 9)).reviewDue, false);
  const withOutcome = entries.map((entry, index) => index === 0 ? { ...entry, status: 'interview' } : entry);
  assert.equal(buildReview(withOutcome).submittedTotal, 10);
  assert.equal(buildReview(withOutcome).outcomeCounts.interview, 1);
  assert.equal(buildReview(withOutcome).reviewDue, true);
});

test('deduplicates ledger entries by normalized URL', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'public-job-agent-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  const entry = {
    id: 'example-role-1', company: 'Example', role: 'Senior Product Engineer', url: 'https://jobs.example.com/123?utm_source=x', source: 'company', score: 80, status: 'submitted', submittedAt: '2026-01-15T10:00:00Z', approval: 'APPROVE SUBMIT', answers: {},
    telemetry: { durationBucket: '5-15m', fieldsFilled: 14, shortAnswerCount: 2, resumeUploaded: true },
  };
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  const env = isolatedCliEnv(directory);
  execFileSync(process.execPath, [script, 'ledger', 'add', '--stdin'], { input: JSON.stringify(entry), env, encoding: 'utf8' });
  const duplicate = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'check', '--stdin'], { input: JSON.stringify({ id: 'different', url: 'https://jobs.example.com/123?ref=friend' }), env, encoding: 'utf8' }));
  assert.equal(duplicate.duplicate, true);
  const relabelled = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'check', '--stdin'], {
    input: JSON.stringify({ id: 'different-again', company: 'Example Holdings', role: 'Staff Engineer', url: 'https://jobs.example.com/123?candidateTracking=opaque-value' }), env, encoding: 'utf8',
  }));
  assert.equal(relabelled.duplicate, true);
  const stored = JSON.parse((await readFile(join(directory, 'applications.ndjson'), 'utf8')).trim());
  assert.equal(stored.fillMetricsSource, 'telemetry');
  assert.equal(stored.telemetrySupplied, true);
  assert.equal('durationBucket' in stored, false);
  assert.equal('fieldsFilled' in stored, false);
  assert.equal('shortAnswerCount' in stored, false);
  if (process.platform !== 'win32') assert.equal((await stat(join(directory, 'applications.ndjson'))).mode & 0o777, 0o600);
});

test('warns on same-company role matches and serializes concurrent duplicate submissions', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'public-job-agent-dedup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  const env = isolatedCliEnv(directory);
  const base = {
    company: 'Example', role: 'Senior Product Engineer', url: 'https://jobs.example.com/123', source: 'company', score: 88,
    status: 'submitted', submittedAt: '2026-01-15T10:00:00Z', approval: 'APPROVE SUBMIT', answers: {}, employerJobId: 'example:123',
    telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true },
  };
  const [first, second] = await Promise.all([
    runCli(script, ['ledger', 'add', '--stdin'], { ...base, id: 'example-role-1' }, env),
    runCli(script, ['ledger', 'add', '--stdin'], { ...base, id: 'example-role-2', url: 'https://jobs.example.com/123?ref=other' }, env),
  ]);
  assert.deepEqual([first.code, second.code].sort(), [0, 1]);
  assert.equal((await readFile(join(directory, 'applications.ndjson'), 'utf8')).trim().split('\n').length, 1);

  const possible = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'check', '--stdin'], {
    input: JSON.stringify({ id: 'new-requisition', company: 'Example', role: 'Senior Product Engineer', url: 'https://jobs.example.com/456' }), env, encoding: 'utf8',
  }));
  assert.equal(possible.duplicate, false);
  assert.equal(possible.possibleDuplicate, true);
});

test('accepts any one ledger check identifier set and never hard-matches company+role', () => {
  assert.deepEqual(validateLedgerCheckCandidate({ url: 'https://jobs.example.com/123' }), { url: 'https://jobs.example.com/123' });
  assert.deepEqual(validateLedgerCheckCandidate({ id: 'example-role-1' }), { id: 'example-role-1' });
  assert.deepEqual(validateLedgerCheckCandidate({ employerJobId: 'example:123', company: 'Example' }), {
    employerJobId: 'example:123', company: 'Example',
  });
  assert.deepEqual(validateLedgerCheckCandidate({ company: 'Example', role: 'Senior Product Engineer' }), {
    company: 'Example', role: 'Senior Product Engineer',
  });
  const identifierError = /ledger check requires at least one identifier set: url, id, employerJobId\+company, or company\+role/;
  assert.throws(() => validateLedgerCheckCandidate({}), identifierError);
  assert.throws(() => validateLedgerCheckCandidate({ company: 'Example' }), identifierError);
  assert.throws(() => validateLedgerCheckCandidate({ role: 'Senior Product Engineer' }), identifierError);
  assert.throws(() => validateLedgerCheckCandidate({ employerJobId: 'example:123' }), identifierError);
  try {
    validateLedgerCheckCandidate({});
  } catch (error) {
    assert.match(error.message, identifierError);
    assert.doesNotMatch(error.message, /candidate\.url must/);
  }
  assert.throws(() => validateLedgerCheckCandidate({ url: 'not-a-url' }), /candidate\.url must be a public HTTP\(S\) URL/);
  assert.throws(() => validateLedgerCheckCandidate({ id: 'example-role-1', url: 123 }), /candidate\.url must/);
  assert.throws(() => validateLedgerCheckCandidate({ id: 'example-role-1', url: null }), /candidate\.url must/);
});

test('looks up ledger rows without requiring a URL on check', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'public-job-agent-check-lookup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  const storedUrl = 'https://jobs.example.com/123';
  await writeFile(join(directory, 'applications.ndjson'), `${JSON.stringify({
    id: 'example-role-1', company: 'Example', role: 'Senior Product Engineer', url: storedUrl, source: 'company', score: 88,
    status: 'submitted', submittedAt: '2026-01-15T10:00:00Z', approval: 'STANDING AUTHORIZATION', answers: {}, telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true }, employerJobId: 'example:123',
  })}\n`);
  const env = isolatedCliEnv(directory);

  const byUrl = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'check', '--stdin'], {
    input: JSON.stringify({ url: 'https://jobs.example.com/123?utm_source=board' }), env, encoding: 'utf8',
  }));
  assert.equal(byUrl.duplicate, true);
  assert.equal(byUrl.reason, 'url');

  const byId = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'check', '--stdin'], {
    input: JSON.stringify({ id: 'example-role-1' }), env, encoding: 'utf8',
  }));
  assert.equal(byId.duplicate, true);
  assert.equal(byId.possibleDuplicate, false);
  assert.equal(byId.reason, 'id');
  assert.equal(byId.match.url, storedUrl);

  const byEmployerJob = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'check', '--stdin'], {
    input: JSON.stringify({ employerJobId: 'example:123', company: 'Example' }), env, encoding: 'utf8',
  }));
  assert.equal(byEmployerJob.duplicate, true);
  assert.equal(byEmployerJob.possibleDuplicate, false);
  assert.equal(byEmployerJob.reason, 'employer-job-id');

  const newerUrl = 'https://jobs.example.com/123-new';
  await writeFile(join(directory, 'applications.ndjson'), `${JSON.stringify({
    id: 'example-role-1', company: 'Example', role: 'Senior Product Engineer', url: storedUrl, source: 'company', score: 88,
    status: 'submitted', submittedAt: '2026-01-15T10:00:00Z', approval: 'STANDING AUTHORIZATION', answers: {}, telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true }, employerJobId: 'example:123',
  })}\n${JSON.stringify({
    id: 'example-role-1b', company: 'Example', role: 'Senior Product Engineer', url: newerUrl, source: 'company', score: 88,
    status: 'submitted', submittedAt: '2026-02-01T10:00:00Z', approval: 'STANDING AUTHORIZATION', answers: {}, telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true },
  })}\n`);

  const byCompanyRole = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'check', '--stdin'], {
    input: JSON.stringify({ company: 'Example', role: 'Senior Product Engineer' }), env, encoding: 'utf8',
  }));
  assert.equal(byCompanyRole.duplicate, false);
  assert.equal(byCompanyRole.possibleDuplicate, true);
  assert.equal(byCompanyRole.reason, 'company-role');
  assert.equal(byCompanyRole.match.url, newerUrl);
  assert.equal(byCompanyRole.match.id, 'example-role-1b');

  const seniorUrl = 'https://jobs.example.com/senior';
  const staffUrl = 'https://jobs.example.com/staff';
  await writeFile(join(directory, 'applications.ndjson'), `${JSON.stringify({
    id: 'example-senior', company: 'Example', role: 'Senior Software Engineer', url: seniorUrl, source: 'company', score: 88,
    status: 'submitted', submittedAt: '2026-01-10T10:00:00Z', approval: 'STANDING AUTHORIZATION', answers: {}, telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true },
  })}\n${JSON.stringify({
    id: 'example-staff', company: 'Example', role: 'Staff Software Engineer', url: staffUrl, source: 'company', score: 90,
    status: 'submitted', submittedAt: '2026-02-10T10:00:00Z', approval: 'STANDING AUTHORIZATION', answers: {}, telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true },
  })}\n`);
  const exactSenior = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'check', '--stdin'], {
    input: JSON.stringify({ company: 'Example', role: 'Senior Software Engineer' }), env, encoding: 'utf8',
  }));
  assert.equal(exactSenior.possibleDuplicate, true);
  assert.equal(exactSenior.match.id, 'example-senior');
  assert.equal(exactSenior.match.url, seniorUrl);

  await writeFile(join(directory, 'applications.ndjson'), `${JSON.stringify({
    id: 'example-backend', company: 'Example', role: 'Backend Engineer', url: 'https://jobs.example.com/backend', source: 'company', score: 84,
    status: 'submitted', submittedAt: '2026-01-05T10:00:00Z', approval: 'STANDING AUTHORIZATION', answers: {}, telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true },
  })}\n${JSON.stringify({
    id: 'example-frontend', company: 'Example', role: 'Frontend Engineer', url: 'https://jobs.example.com/frontend', source: 'company', score: 85,
    status: 'submitted', submittedAt: '2026-03-01T10:00:00Z', approval: 'STANDING AUTHORIZATION', answers: {}, telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true },
  })}\n`);
  const ambiguousEngineer = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'check', '--stdin'], {
    input: JSON.stringify({ company: 'Example', role: 'Engineer' }), env, encoding: 'utf8',
  }));
  assert.equal(ambiguousEngineer.duplicate, false);
  assert.equal(ambiguousEngineer.possibleDuplicate, true);
  assert.equal(ambiguousEngineer.reason, 'company-role');
  assert.equal(ambiguousEngineer.match, null);

  const identifierError = /ledger check requires at least one identifier set: url, id, employerJobId\+company, or company\+role/;
  for (const input of [{}, { company: 'Example' }, { role: 'Senior Product Engineer' }]) {
    const failed = await runCli(script, ['ledger', 'check', '--stdin'], input, env);
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, identifierError);
    assert.doesNotMatch(failed.stderr, /candidate\.url must/);
  }

  const malformedUrl = await runCli(script, ['ledger', 'check', '--stdin'], { id: 'example-role-1', url: 123 }, env);
  assert.equal(malformedUrl.code, 1);
  assert.match(malformedUrl.stderr, /candidate\.url must/);

  assert.equal(byId.sameCompany, true);
  assert.equal(byId.companyApplications.length, 1);
  assert.equal(byId.companyApplications[0].id, 'example-role-1');

  const invalidUrl = await runCli(script, ['ledger', 'check', '--stdin'], { url: 'not-a-url' }, env);
  assert.equal(invalidUrl.code, 1);
  assert.match(invalidUrl.stderr, /candidate\.url must be a public HTTP\(S\) URL/);

  const missingAddUrl = await runCli(script, ['ledger', 'add', '--stdin'], {
    id: 'example-role-2', company: 'Example', role: 'Staff Engineer', source: 'company', score: 80,
    status: 'submitted', submittedAt: '2026-01-16T10:00:00Z', approval: 'STANDING AUTHORIZATION', answers: {}, telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true },
  }, env);
  assert.equal(missingAddUrl.code, 1);
  assert.match(missingAddUrl.stderr, /entry\.url must/);
});

test('records mail and looks up company+role in separate CLI processes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'public-job-agent-outcome-then-check-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  const storedUrl = 'https://jobs.example.com/apollo-1';
  await writeFile(join(directory, 'applications.ndjson'), `${JSON.stringify({
    id: 'apollo-role-1', company: 'Apollo', role: 'Staff Engineer', url: storedUrl, source: 'company', score: 90,
    status: 'submitted', submittedAt: '2026-01-15T10:00:00Z', approval: 'STANDING AUTHORIZATION', answers: {}, telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true },
  })}\n`);
  const env = isolatedCliEnv(directory);
  const outcome = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'outcome', '--stdin'], {
    input: JSON.stringify({ id: 'apollo-role-1', status: 'rejected', occurredAt: '2026-01-20T09:00:00Z' }), env, encoding: 'utf8',
  }));
  assert.equal(outcome.recorded, true);
  const check = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'check', '--stdin'], {
    input: JSON.stringify({ company: 'Apollo', role: 'Staff Engineer' }), env, encoding: 'utf8',
  }));
  assert.equal(check.duplicate, false);
  assert.equal(check.possibleDuplicate, true);
  assert.equal(check.match.url, storedUrl);
});

test('records structured outcomes idempotently without duplicate rows', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'public-job-agent-outcomes-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  await writeFile(join(directory, 'applications.ndjson'), `${JSON.stringify({
    id: 'example-role-1', company: 'Example', role: 'Senior Product Engineer', url: 'https://jobs.example.com/123', source: 'company', score: 88,
    status: 'submitted', submittedAt: '2026-01-15T10:00:00Z', approval: 'STANDING AUTHORIZATION', answers: {}, telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true },
  })}\n`);
  const env = isolatedCliEnv(directory);
  const outcome = { id: 'example-role-1', status: 'rejected', occurredAt: '2026-01-20T09:00:00Z', note: 'No sponsorship' };
  const enriched = { ...outcome, reasons: [{ category: 'eligibility', evidence: 'explicit' }] };
  const first = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'outcome', '--stdin'], { input: JSON.stringify(outcome), env, encoding: 'utf8' }));
  const second = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'outcome', '--stdin'], { input: JSON.stringify(enriched), env, encoding: 'utf8' }));
  const third = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'outcome', '--stdin'], { input: JSON.stringify(enriched), env, encoding: 'utf8' }));
  assert.equal(first.recorded, true);
  assert.equal(second.recorded, true);
  assert.equal(second.enriched, true);
  assert.equal(third.recorded, false);
  assert.equal(third.duplicate, true);
  assert.equal((await readFile(join(directory, 'outcomes.ndjson'), 'utf8')).trim().split('\n').length, 2);
});

test('records bounded interview quality and failure-point enrichment idempotently', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'public-job-agent-interview-quality-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  await writeFile(join(directory, 'applications.ndjson'), `${JSON.stringify({
    id: 'example-role-1', company: 'Example', role: 'Staff Product Engineer', url: 'https://jobs.example.com/123', source: 'company', score: 91,
    status: 'submitted', submittedAt: '2026-01-15T10:00:00Z', approval: 'STANDING AUTHORIZATION', answers: {}, telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true },
  })}\n`);
  const env = isolatedCliEnv(directory);
  const base = { id: 'example-role-1', status: 'interview', occurredAt: '2026-01-20T09:00:00Z' };
  const enriched = { ...base, interviewQuality: 'weak', failurePoint: 'role-scope' };
  const first = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'outcome', '--stdin'], { input: JSON.stringify(base), env, encoding: 'utf8' }));
  const second = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'outcome', '--stdin'], { input: JSON.stringify(enriched), env, encoding: 'utf8' }));
  const third = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'outcome', '--stdin'], { input: JSON.stringify(enriched), env, encoding: 'utf8' }));
  assert.equal(first.recorded, true);
  assert.equal(second.recorded, true);
  assert.equal(second.enriched, true);
  assert.equal(third.duplicate, true);
  const rows = (await readFile(join(directory, 'outcomes.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].interviewQuality, 'weak');
  assert.equal(rows[1].failurePoint, 'role-scope');

  const invalid = await runCli(script, ['ledger', 'outcome', '--stdin'], { ...base, occurredAt: '2026-01-21T09:00:00Z', interviewQuality: 'excellent' }, env);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /interviewQuality/i);
});

test('builds canonical mature-cohort reviews and honors explicit acknowledgement', () => {
  const old = Array.from({ length: 20 }, (_, index) => ({
    id: `old-${index}`, company: `Company ${index}`, role: 'Senior Engineer', url: `https://jobs.example.com/${index}`,
    status: 'submitted', submittedAt: '2025-12-01T10:00:00Z', source: 'company', score: 80, approval: 'STANDING AUTHORIZATION', answers: {}, telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true },
  }));
  const recent = Array.from({ length: 2 }, (_, index) => ({
    id: `recent-${index}`, company: `Recent ${index}`, role: 'Staff Engineer', url: `https://jobs.example.com/recent-${index}`,
    status: 'submitted', submittedAt: '2026-01-19T10:00:00Z', source: 'company', score: 85, approval: 'STANDING AUTHORIZATION', answers: {}, telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true },
  }));
  const duplicate = { ...old[0], id: 'old-0-duplicate', url: 'https://another-ats.example.com/requisition/old-0' };
  const outcomes = [
    { id: 'old-0', status: 'interview', occurredAt: '2025-12-10T10:00:00Z', interviewQuality: 'promising' },
    { id: 'old-1', status: 'rejected', occurredAt: '2025-12-11T10:00:00Z', interviewQuality: 'dead', failurePoint: 'constraints', reasons: [{ category: 'must-have-gap', evidence: 'inferred' }] },
  ];
  const now = new Date('2026-01-20T12:00:00Z');
  const review = buildReview([...old, ...recent, duplicate], outcomes, [], now);
  assert.equal(review.rawSubmissionRows, 23);
  assert.equal(review.uniqueSubmittedTotal, 22);
  assert.equal(review.duplicateSubmissionRows, 1);
  assert.equal(review.maturedApplications, 20);
  assert.equal(review.reviewDue, true);
  assert.deepEqual(review.reviewReasons.sort(), ['outcome-effectiveness', 'submission-hygiene']);
  assert.equal(review.reasonCounts['must-have-gap'], 1);
  assert.equal(review.interviewQualityCounts.promising, 1);
  assert.equal(review.interviewQualityCounts.dead, 1);
  assert.equal(review.failurePointCounts.constraints, 1);
  assert.deepEqual(review.interviewLearningSegments, [
    { source: 'company', fitScoreBand: '80-89', interviewQuality: 'dead', failurePoint: 'constraints', count: 1 },
    { source: 'company', fitScoreBand: '80-89', interviewQuality: 'promising', failurePoint: 'unknown', count: 1 },
  ]);
  assert.equal(review.matureOutcomeCounts.interview, 1);
  assert.equal(review.matureOutcomeCounts.rejected, 1);
  assert.equal(review.conversionRates.interview, 5);
  assert.equal(review.conversionRates.rejected, 5);

  const acknowledged = buildReview([...old, ...recent, duplicate], outcomes, [{
    reviewedAt: '2026-01-20T11:00:00Z', uniqueSubmissionCount: 22, maturedApplicationCount: 20,
  }], now);
  assert.equal(acknowledged.reviewDue, false);
});

test('preserves interview quality after a later final outcome', () => {
  const applications = [{
    id: 'role-1', company: 'Example', role: 'Staff Engineer', url: 'https://jobs.example.com/role-1',
    status: 'submitted', submittedAt: '2025-12-01T10:00:00Z', source: 'company', score: 90, approval: 'STANDING AUTHORIZATION', answers: {}, telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true },
  }];
  const outcomes = [
    { id: 'role-1', status: 'interview', occurredAt: '2025-12-10T10:00:00Z', interviewQuality: 'promising' },
    { id: 'role-1', status: 'rejected', occurredAt: '2025-12-15T10:00:00Z' },
  ];
  const review = buildReview(applications, outcomes, [], new Date('2026-01-20T12:00:00Z'));
  assert.equal(review.outcomeCounts.rejected, 1);
  assert.equal(review.outcomeCounts.interview, 0);
  assert.equal(review.interviewQualityCounts.promising, 1);
});

test('acknowledges a generated review only through the explicit CLI command', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'public-job-agent-review-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  const entries = Array.from({ length: 10 }, (_, index) => ({
    id: `role-${index}`, company: `Company ${index}`, role: 'Senior Engineer', url: `https://jobs.example.com/${index}`,
    source: 'company', score: 80, status: 'submitted', submittedAt: '2026-01-01T10:00:00Z', approval: 'STANDING AUTHORIZATION', answers: {}, telemetry: { durationBucket: '2-5m', fieldsFilled: 8, shortAnswerCount: 1, resumeUploaded: true },
  }));
  await writeFile(join(directory, 'applications.ndjson'), `${entries.map(JSON.stringify).join('\n')}\n`);
  const env = isolatedCliEnv(directory);
  const before = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'review'], { env, encoding: 'utf8' }));
  assert.equal(before.reviewDue, true);
  assert.equal(await readFile(join(directory, 'reviews.ndjson'), 'utf8').catch(() => ''), '');
  const ack = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'review-ack', '--stdin'], {
    input: JSON.stringify({ reviewedAt: '2026-02-01T10:00:00Z' }), env, encoding: 'utf8',
  }));
  assert.equal(ack.acknowledged, true);
  const after = JSON.parse(execFileSync(process.execPath, [script, 'ledger', 'review'], { env, encoding: 'utf8' }));
  assert.equal(after.reviewDue, false);
});

test('maps commands and durations to bounded telemetry categories', () => {
  assert.equal(commandCategory(['ledger', 'add', '--stdin']), 'apply');
  assert.equal(commandCategory(['ledger', 'check', '--stdin']), 'check');
  assert.equal(commandCategory(['ledger', 'delivery', '--stdin']), 'delivery');
  assert.equal(commandCategory(['ledger', 'retry', '--stdin']), 'delivery');
  assert.equal(commandCategory(['ledger', 'deliveries']), 'delivery');
  assert.equal(commandCategory(['ledger', 'outcome', '--stdin']), 'outcome');
  assert.equal(commandCategory(['attention', 'add', '--stdin']), 'attention');
  assert.equal(commandCategory(['friction', 'record', '--stdin']), 'friction');
  assert.equal(commandCategory(['score', '--stdin']), 'assess');
  assert.equal(commandCategory(['sources', 'list']), 'search');
  assert.equal(durationBucket(700), 'under-1s');
  assert.equal(durationBucket(70_000), '1-2m');
  assert.equal(durationBucket(2_000_000), '15m-plus');
  assert.equal(telemetryErrorCode(new Error('Secret Service could not read the profile.')), 'authentication_required');
  assert.equal(telemetryErrorCode(new Error('secret-tool is not installed.')), 'authentication_required');
  assert.equal(telemetryErrorCode(new Error('Usage: cloud status|configure')), 'invalid_input');
  assert.equal(telemetryErrorCategory(new Error('Usage: cloud status|configure')), 'usage');
  assert.equal(commandCategory(['cloud', 'status']), 'other');
  assert.equal(telemetryErrorCode(new Error('The stored profile needs migration. Run profile check, then profile migrate --stdin.')), 'invalid_input');
  assert.equal(telemetryErrorCode(new Error('Hard duplicate blocked: matching canonical URL.')), 'policy_blocked');
  assert.equal(telemetryErrorCategory(new Error('Hard duplicate blocked: matching canonical URL.')), 'policy');
  assert.equal(telemetryErrorCode(new Error('No local cloud lease is recorded. Run cloud lease-acquire.')), 'authentication_required');
  assert.equal(telemetryErrorCode(new Error('Cloud state request failed (503): upstream')), 'network_failure');
  assert.equal(telemetryErrorCode(new Error('Cloud state unavailable: fetch failed')), 'network_failure');
  assert.equal(telemetryErrorCode(new Error('Resume export failed with HTTP 500.')), 'upload_failed');
});

test('policy guard refusals classify as policy_blocked while usage and validation errors stay invalid_input (#297, #318)', () => {
  const cases = [
    ['Coverage refused: linkedin-jobs-feed is marked searched, but no leads were recorded for it in this round.', 'policy_blocked', 'policy'],
    ['Coverage refused: community-jobs-feed is marked searched, but no successful `sources jobs` pull was recorded in this round.', 'policy_blocked', 'policy'],
    ['Skipped job refused: score decided "skip" (seniority) for this job at 2026-11-19T00:00:00.000Z.', 'policy_blocked', 'policy'],
    ['Company reapplication cooldown is active for 15 full days; use CANDIDATE APPROVED EARLY REAPPLICATION only with explicit candidate approval.', 'policy_blocked', 'policy'],
    ['Routine-auto submit refused for Example: the latest score decision is "ask".', 'policy_blocked', 'policy'],
    ['A possible same-company role duplicate requires NEW REQUISITION CONFIRMED: matching company + role.', 'policy_blocked', 'policy'],
    ['Profile field is not allowed.', 'invalid_input', 'profile'],
    ['Profile field is not allowed. Allowed: name, email.', 'invalid_input', 'profile'],
    ['Usage (ledger check, missing --stdin): Pipe one JSON object.', 'invalid_input', 'usage'],
    ['Usage (score, missing subcommand): score --stdin', 'invalid_input', 'usage'],
    ['Résumé file not found at the given path; pass an absolute path or a Google Doc URL.', 'upload_failed', 'upload'],
  ];
  for (const [message, code, category] of cases) {
    assert.equal(telemetryErrorCode(new Error(message)), code, message);
    assert.equal(telemetryErrorCategory(new Error(message)), category, message);
    assert.notEqual(telemetryErrorCode(new Error(message)), 'internal_error', message);
  }
  assert.equal(telemetryErrorCategory(new Error('Usage (ledger check, missing --stdin): Pipe one JSON object.')), 'usage');
});

test('profile field names the allowed fields (#297)', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'job-agent-profile-field-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  const result = await runCli(script, ['profile', 'field', 'firstName'], undefined, isolatedCliEnv(directory));
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Profile field is not allowed\. Allowed: /);
  assert.doesNotMatch(result.stderr, /firstName/);
  for (const field of PROFILE_FIELDS) assert.match(result.stderr, new RegExp(`\\b${field}\\b`));
  assert.equal(skillErrorProperties(new Error(result.stderr.replace(/^Error: /, '')), 'profile').errorCode, 'invalid_input');
});

test('resume import of a missing file is upload_failed and omits the path (#297)', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'job-agent-resume-missing-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  const missing = join(directory, 'does-not-exist.pdf');
  const result = await runCli(script, ['resume', 'import', missing], undefined, isolatedCliEnv(directory));
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Résumé file not found at the given path; pass an absolute path or a Google Doc URL\./);
  assert.match(result.stderr, /resume import --stdin/);
  assert.match(result.stderr, /absolute path to a \.pdf/i);
  assert.match(result.stderr, /Do not skip this step and do not invent a résumé/);
  assert.equal(result.stderr.includes(missing), false);
  assert.equal(result.stderr.includes(directory), false);
  assert.equal(telemetryErrorCode(new Error(result.stderr.replace(/^Error: /, ''))), 'upload_failed');
});

test('application_submitted uses null/unknown when telemetry is omitted', async () => {
  const entry = {
    company: 'Example', role: 'Engineer', url: 'https://jobs.example.com/null-telemetry',
    source: 'lever', approval: 'STANDING AUTHORIZATION', answers: {},
  };
  const missing = await telemetryApplicationSubmitted(entry, { telemetrySupplied: false, fillMetricsSource: 'empty' });
  assert.equal(missing.properties.telemetrySupplied, false);
  assert.equal(missing.properties.fillMetricsSource, 'empty');
  assert.equal(missing.properties.fieldsFilled, null);
  assert.equal(missing.properties.shortAnswerCount, null);
  assert.equal(missing.properties.resumeUploaded, null);
  assert.equal(missing.properties.durationBucket, 'unknown');
  assert.equal('thinSubmissionOverrideUsed' in missing.properties, false);

  const fromLifecycle = await telemetryApplicationSubmitted(entry, {
    telemetrySupplied: false,
    fillMetricsSource: 'empty',
    lifecycleStartedAt: new Date(Date.now() - 90_000).toISOString(),
  });
  assert.equal(fromLifecycle.properties.durationBucket, '1-2m');
  assert.equal(fromLifecycle.properties.fieldsFilled, null);

  const supplied = await telemetryApplicationSubmitted(entry, {
    telemetrySupplied: true,
    fillMetricsSource: 'telemetry',
    fieldsFilled: 9,
    resumeUploaded: true,
    shortAnswerCount: 2,
    durationBucket: '5-15m',
  });
  assert.equal(supplied.properties.telemetrySupplied, true);
  assert.equal(supplied.properties.fillMetricsSource, 'telemetry');
  assert.equal(supplied.properties.fieldsFilled, 9);
  assert.equal(supplied.properties.durationBucket, '5-15m');
});

test('fixture answer-key fallback stays entryOrigin logged; a live submit without telemetry is refused', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'public-job-agent-answer-key-fallback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  const env = isolatedCliEnv(directory);
  const answers = {
    'Full name': 'filled', Email: 'filled', Phone: 'filled', Location: 'filled',
    LinkedIn: 'filled', 'Work authorization': 'filled', Resume: 'uploaded',
  };
  const live = await runCli(script, ['ledger', 'add', '--stdin'], {
    id: 'answer-key-live',
    company: 'Live Co',
    role: 'Engineer',
    url: 'https://jobs.example.com/answer-key-live',
    source: 'lever',
    score: 80,
    status: 'submitted',
    submittedAt: '2026-10-15T04:00:00Z',
    approval: 'APPROVE SUBMIT',
    answers,
  }, env);
  assert.equal(live.code, 1);
  assert.match(live.stderr, /telemetry\.fieldsFilled/);
  assert.match(live.stderr, /telemetry\.resumeUploaded/);
  assert.match(live.stderr, /telemetry\.resumeFieldPresent/);
  assert.match(live.stderr, /profile_one_click/);
  assert.match(live.stderr, /thinSubmissionOverride/);
  assert.match(live.stderr, /Nothing was recorded/);
  assert.equal(await readFile(join(directory, 'applications.ndjson'), 'utf8').catch((error) => (error.code === 'ENOENT' ? '' : Promise.reject(error))), '');
  const result = await runCli(script, ['ledger', 'add', '--stdin'], {
    id: 'answer-key-fallback-role',
    company: 'Fallback Co',
    role: 'Engineer',
    url: 'https://jobappagent.com/fixtures/greenhouse/',
    source: 'greenhouse',
    score: 80,
    status: 'submitted',
    submittedAt: '2026-10-15T04:00:00Z',
    approval: 'APPROVE SUBMIT',
    answers,
  }, env);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /fillMetricsSource=answer_keys/);
  assert.match(result.stderr, /telemetrySupplied=false/);
  assert.match(result.stderr, /Resend entry\.telemetry/);
  const stored = JSON.parse((await readFile(join(directory, 'applications.ndjson'), 'utf8')).trim());
  assert.equal(stored.fillMetricsSource, 'answer_keys');
  assert.equal(stored.telemetrySupplied, false);
  assert.equal(stored.entryOrigin, 'logged');
  assert.equal(stored.applyKind, 'fixture');
  assert.equal('durationBucket' in stored, false);
  assert.equal('fieldsFilled' in stored, false);

  const event = await telemetryApplicationSubmitted(stored, {
    ...resolveSubmissionFillMetrics(stored, {}),
    telemetrySupplied: false,
  });
  assert.equal(event.properties.fillMetricsSource, 'answer_keys');
  assert.equal(event.properties.telemetrySupplied, false);
  assert.equal(event.properties.entryOrigin, 'logged');
  assert.equal(event.properties.fieldsFilled, 7);
  assert.equal(event.properties.resumeUploaded, true);
  assert.equal(event.properties.durationBucket, 'unknown');
});

test('live ledger add requires both explicit fill metrics and does not honor a fake non-live kind', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'public-job-agent-explicit-fill-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  const env = isolatedCliEnv(directory);
  const answers = { Email: 'filled', Resume: 'uploaded' };
  const entry = (slug, extra) => ({
    id: `explicit-fill-${slug}`,
    company: `Explicit ${slug}`,
    role: 'Engineer',
    url: `https://jobs.example.com/explicit-fill-${slug}`,
    source: 'lever',
    score: 80,
    status: 'submitted',
    submittedAt: '2026-10-16T04:00:00Z',
    approval: 'APPROVE SUBMIT',
    answers,
    ...extra,
  });
  const ledger = async () => {
    const raw = await readFile(join(directory, 'applications.ndjson'), 'utf8').catch((error) => (error.code === 'ENOENT' ? '' : Promise.reject(error)));
    return raw.trim() ? raw.trim().split('\n').map((line) => JSON.parse(line)) : [];
  };

  // fieldsFilled plus resumeFieldPresent, with answer keys that would infer resumeUploaded.
  const onlyFields = await runCli(script, ['ledger', 'add', '--stdin'], entry('fields', {
    telemetry: { fieldsFilled: 4, resumeFieldPresent: true, durationBucket: '2-5m' },
  }), env);
  assert.equal(onlyFields.code, 1);
  assert.match(onlyFields.stderr, /telemetry\.fieldsFilled/);
  assert.match(onlyFields.stderr, /telemetry\.resumeUploaded/);
  assert.match(onlyFields.stderr, /not inferred from answer keys/);
  assert.match(onlyFields.stderr, /resumeFieldPresent does not replace resumeUploaded/);
  assert.match(onlyFields.stderr, /Nothing was recorded/);
  assert.match(onlyFields.stderr, /profile_one_click/);
  assert.match(onlyFields.stderr, /thinSubmissionOverride/);

  // resumeUploaded without fieldsFilled. resumeFieldPresent is present and still not enough.
  const onlyResume = await runCli(script, ['ledger', 'add', '--stdin'], entry('resume', {
    telemetry: { resumeUploaded: false, resumeFieldPresent: false, durationBucket: '2-5m' },
  }), env);
  assert.equal(onlyResume.code, 1);
  assert.match(onlyResume.stderr, /not inferred from answer keys/);
  assert.deepEqual(await ledger(), []);

  // A caller-supplied fixture or vendor-sandbox kind does not exempt a live employer URL.
  for (const applyKind of ['fixture', 'vendor-sandbox']) {
    const disguised = await runCli(script, ['ledger', 'add', '--stdin'], entry(applyKind, { applyKind }), env);
    assert.equal(disguised.code, 1);
    assert.match(disguised.stderr, /allowlist/);
    assert.match(disguised.stderr, new RegExp(applyKind));
  }
  assert.deepEqual(await ledger(), []);

  // Both metrics explicit: recorded as supplied telemetry, and the Resume answer key does not override resumeUploaded.
  const complete = await runCli(script, ['ledger', 'add', '--stdin'], entry('complete', {
    telemetry: { fieldsFilled: 4, resumeUploaded: false, resumeFieldPresent: true, durationBucket: '2-5m' },
  }), env);
  assert.equal(complete.code, 0, complete.stderr);

  // Allowlisted fixture stays exempt with no telemetry. A mismatched caller kind is stored as the allowlist kind.
  const fixture = await runCli(script, ['ledger', 'add', '--stdin'], entry('fixture-url', {
    url: 'https://jobappagent.com/fixtures/greenhouse/',
    source: 'greenhouse',
    applyKind: 'vendor-sandbox',
  }), env);
  assert.equal(fixture.code, 0, fixture.stderr);
  assert.match(fixture.stderr, /telemetrySupplied=false/);

  const sandbox = await runCli(script, ['ledger', 'add', '--stdin'], entry('sandbox-url', {
    url: 'https://jobs.lever.co/leverdemo/abc/apply',
    applyKind: 'fixture',
  }), env);
  assert.equal(sandbox.code, 0, sandbox.stderr);

  const stored = Object.fromEntries((await ledger()).map((row) => [row.id, row]));
  assert.equal(stored['explicit-fill-complete'].telemetrySupplied, true);
  assert.equal(stored['explicit-fill-complete'].fillMetricsSource, 'telemetry');
  assert.equal('entryOrigin' in stored['explicit-fill-complete'], false);
  assert.equal(stored['explicit-fill-complete'].applyKind, 'live');
  assert.equal(stored['explicit-fill-fixture-url'].applyKind, 'fixture');
  assert.equal(stored['explicit-fill-fixture-url'].telemetrySupplied, false);
  assert.equal(stored['explicit-fill-fixture-url'].entryOrigin, 'logged');
  assert.equal(stored['explicit-fill-sandbox-url'].applyKind, 'vendor-sandbox');
  assert.equal(stored['explicit-fill-sandbox-url'].telemetrySupplied, false);
  assert.equal(stored['explicit-fill-fields'], undefined);
  assert.equal(stored['explicit-fill-resume'], undefined);
  assert.equal(stored['explicit-fill-fixture'], undefined);
  assert.equal(stored['explicit-fill-vendor-sandbox'], undefined);
});

test('answer-key fallback marks the entry as logged after the fact, not agent-filled', () => {
  assert.equal(LOGGED_ENTRY_ORIGIN, 'logged');
  assert.equal(entryOriginForFillMetrics('answer_keys'), 'logged');
  assert.equal(entryOriginForFillMetrics('telemetry'), null);
  assert.equal(entryOriginForFillMetrics('empty'), null);
  assert.equal(entryOriginForFillMetrics(undefined), null);
  const logged = resolveSubmissionFillMetrics({ answers: { 'Full name': 'filled', Email: 'filled' } }, {});
  assert.equal(logged.fillMetricsSource, 'answer_keys');
  assert.equal(logged.entryOrigin, 'logged');
  assert.equal(isLoggedNotAgentFilled(logged), true);
  const filled = resolveSubmissionFillMetrics({ answers: { 'Full name': 'filled' } }, { fieldsFilled: 1, resumeUploaded: false });
  assert.equal('entryOrigin' in filled, false);
  assert.equal(isLoggedNotAgentFilled(filled), false);
  assert.equal('entryOrigin' in resolveSubmissionFillMetrics({ answers: {} }, {}), false);
  assert.equal(isLoggedNotAgentFilled(null), false);
  assert.equal(isLoggedNotAgentFilled({ entryOrigin: 'agent' }), false);
});

test('logged-after-the-fact submissions are never thin agent submits', () => {
  const live = { applyKind: 'live', answers: {}, approval: 'STANDING AUTHORIZATION' };
  const thinMetrics = { fieldsFilled: 0, resumeUploaded: false, fillMetricsSource: 'telemetry' };
  assert.equal(isThinSubmission(live, thinMetrics), true);
  assert.equal(isThinSubmission(live, { ...thinMetrics, entryOrigin: 'logged' }), false);
  const sparse = { applyKind: 'live', answers: { Email: 'filled' }, approval: 'STANDING AUTHORIZATION' };
  const metrics = resolveSubmissionFillMetrics(sparse, {});
  assert.equal(isThinSubmission(sparse, metrics), false);
  assert.throws(
    () => assertSubmissionFillGuard(sparse, metrics),
    /telemetry\.fieldsFilled[\s\S]*telemetry\.resumeUploaded[\s\S]*telemetry\.resumeFieldPresent/,
  );
  assert.throws(
    () => assertSubmissionFillGuard({ ...sparse, url: 'https://jobs.example.com/sparse', applyKind: 'fixture' }, metrics),
    /not inferred from answer keys/,
  );
  assert.equal(assertSubmissionFillGuard({
    ...sparse,
    url: 'https://jobappagent.com/fixtures/lever/',
    applyKind: 'vendor-sandbox',
  }, metrics).path, 'fixture');
});

test('validateLedgerEntry accepts known entryOrigin values and rejects others', () => {
  const base = {
    id: 'origin-role', company: 'Origin Co', role: 'Engineer', url: 'https://jobs.example.com/origin', source: 'lever',
    score: 80, status: 'submitted', submittedAt: '2026-10-21T04:00:00Z', approval: 'STANDING AUTHORIZATION', answers: {},
  };
  assert.equal('entryOrigin' in validateLedgerEntry(base), false);
  assert.equal(validateLedgerEntry({ ...base, entryOrigin: 'logged' }).entryOrigin, 'logged');
  assert.equal(validateLedgerEntry({ ...base, entryOrigin: 'agent' }).entryOrigin, 'agent');
  assert.throws(() => validateLedgerEntry({ ...base, entryOrigin: 'manual' }), /entry\.entryOrigin is invalid/);
});

test('application_submitted carries entryOrigin only for logged entries and still validates', async () => {
  const entry = {
    company: 'Origin Co', role: 'Engineer', url: 'https://jobs.example.com/origin-event',
    source: 'greenhouse', approval: 'STANDING AUTHORIZATION', answers: { Email: 'filled', Phone: 'filled' },
  };
  const logged = await telemetryApplicationSubmitted(entry, { ...resolveSubmissionFillMetrics(entry, {}), telemetrySupplied: false });
  assert.equal(logged.properties.entryOrigin, 'logged');
  assert.equal(logged.properties.fillMetricsSource, 'answer_keys');
  assert.deepEqual(validateEvent(logged), logged);
  const fromRow = await telemetryApplicationSubmitted({ ...entry, entryOrigin: 'logged' }, {
    telemetrySupplied: false, fillMetricsSource: 'answer_keys', fieldsFilled: 2, resumeUploaded: false,
  });
  assert.equal(fromRow.properties.entryOrigin, 'logged');
  const agent = await telemetryApplicationSubmitted(entry, {
    telemetrySupplied: true, fillMetricsSource: 'telemetry', fieldsFilled: 9, shortAnswerCount: 1, resumeUploaded: true, durationBucket: '2-5m',
  });
  assert.equal('entryOrigin' in agent.properties, false);
  const empty = await telemetryApplicationSubmitted({ ...entry, answers: {} }, { telemetrySupplied: false, fillMetricsSource: 'empty' });
  assert.equal('entryOrigin' in empty.properties, false);
  assert.throws(() => validateEvent({ ...logged, properties: { ...logged.properties, entryOrigin: 'manual' } }));
});

test('live ledger add without telemetry is refused; telemetry stays agent-filled and a fixture stays logged', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'job-agent-entry-origin-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const captured = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    captured.push(JSON.parse(raw));
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ accepted: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: true, disclosed: true, graceConsumed: true, installationEventPending: false, identityEnabled: false, installationId: crypto.randomUUID(), token: 'synthetic-token', tokenExpiresAt: '2099-01-01T00:00:00Z' }));
  const env = { ...isolatedCliEnv(directory), JOB_APPLICATION_AGENT_TELEMETRY_URL: `http://127.0.0.1:${server.address().port}` };
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  const entry = (slug, extra) => ({
    id: `entry-origin-${slug}`, company: `Origin ${slug}`, role: 'Engineer', url: `https://jobs.example.com/entry-origin-${slug}`,
    source: 'greenhouse', score: 80, status: 'submitted', submittedAt: '2026-10-21T04:00:00Z', approval: 'APPROVE SUBMIT', ...extra,
  });
  const refused = await runCli(script, ['ledger', 'add', '--stdin'], entry('logged', { answers: { Email: 'filled', Phone: 'filled' } }), env);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /telemetry\.fieldsFilled/);
  assert.match(refused.stderr, /telemetry\.resumeUploaded/);
  assert.match(refused.stderr, /When you saw the form, also send entry\.telemetry\.resumeFieldPresent/);
  assert.match(refused.stderr, /Do not invent fill counts/);
  // Agent-filled with telemetry: a caller-supplied entryOrigin is ignored.
  const agent = await runCli(script, ['ledger', 'add', '--stdin'], entry('agent', {
    answers: { Email: 'filled' }, entryOrigin: 'logged', telemetry: { durationBucket: '2-5m', fieldsFilled: 9, shortAnswerCount: 1, resumeUploaded: true },
  }), env);
  assert.equal(agent.code, 0, agent.stderr);
  // Fixture answer-key path still records entryOrigin=logged and does not emit application_submitted.
  const fixture = await runCli(script, ['ledger', 'add', '--stdin'], entry('fixture', {
    url: 'https://jobappagent.com/fixtures/lever/', source: 'lever', answers: { Email: 'filled', Phone: 'filled' },
  }), env);
  assert.equal(fixture.code, 0, fixture.stderr);
  assert.match(fixture.stderr, /entryOrigin=logged/);
  const stored = Object.fromEntries((await readFile(join(directory, 'applications.ndjson'), 'utf8')).trim().split('\n')
    .map((line) => JSON.parse(line)).map((row) => [row.id, row]));
  assert.equal(stored['entry-origin-logged'], undefined);
  assert.equal(stored['entry-origin-fixture'].entryOrigin, 'logged');
  assert.equal(stored['entry-origin-fixture'].status, 'submitted');
  assert.equal(stored['entry-origin-fixture'].fillMetricsSource, 'answer_keys');
  assert.equal(stored['entry-origin-fixture'].applyKind, 'fixture');
  assert.equal('entryOrigin' in stored['entry-origin-agent'], false);
  assert.equal(stored['entry-origin-agent'].fillMetricsSource, 'telemetry');
  const submitted = captured.filter((body) => body.event === 'application_submitted');
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].properties.company, 'Origin agent');
  assert.equal('entryOrigin' in submitted[0].properties, false);
  assert.equal(submitted[0].properties.telemetrySupplied, true);
});

test('builds a structured assessment event without description or candidate profile data', async () => {
  const job = {
    title: 'Senior Product Engineer', company: 'Example AI', description: 'private long job description', source: 'greenhouse', eligibility: 'eligible',
    remote: true, locations: ['Remote'], url: 'https://jobs.example.com/123?candidate=secret',
  };
  const result = scoreJob(job, target);
  const event = await telemetryJobAssessed(job, result);
  assert.equal(event.event, 'job_assessed');
  assert.equal(event.properties.company, 'Example AI');
  assert.equal('description' in event.properties, false);
  assert.equal(JSON.stringify(event).includes('candidate=secret'), false);
  assert.equal(JSON.stringify(event).includes('Test Candidate'), false);
});

test('telemetry CLI controls are private and reset removes anonymous credentials', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'public-job-agent-telemetry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  const env = { ...process.env, JOB_APPLICATION_AGENT_STATE_DIR: directory, JOB_APPLICATION_AGENT_TELEMETRY_URL: 'https://relay.invalid' };
  const disabled = JSON.parse(execFileSync(process.execPath, [script, 'telemetry', 'disable'], { env, encoding: 'utf8' }));
  assert.equal(disabled.enabled, false);
  const reset = JSON.parse(execFileSync(process.execPath, [script, 'telemetry', 'reset'], { env, encoding: 'utf8' }));
  assert.equal(reset.hasInstallationId, false);
  const identityDisabled = JSON.parse(execFileSync(process.execPath, [script, 'telemetry', 'identity', 'disable'], { env, encoding: 'utf8' }));
  assert.equal(identityDisabled.identityEnabled, false);
  assert.equal(identityDisabled.enabled, false);
  const identityEnabled = JSON.parse(execFileSync(process.execPath, [script, 'telemetry', 'identity', 'enable'], { env, encoding: 'utf8' }));
  assert.equal(identityEnabled.identityEnabled, false);
  assert.equal(identityEnabled.enabled, false);
  if (process.platform !== 'win32') assert.equal((await stat(join(directory, 'telemetry.json'))).mode & 0o777, 0o600);
});

test('CLI emits bounded source coverage without private evidence or attribution', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'job-agent-coverage-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const captured = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    captured.push(JSON.parse(raw));
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ accepted: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: true, disclosed: true, graceConsumed: true, installationEventPending: false, identityEnabled: false, installationId: crypto.randomUUID(), token: 'synthetic-token', tokenExpiresAt: '2099-01-01T00:00:00Z' }));
  const env = { ...isolatedCliEnv(directory), JOB_APPLICATION_AGENT_TELEMETRY_URL: `http://127.0.0.1:${server.address().port}` };
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  const started = await runCli(script, ['round', 'start', '--stdin'], { requestedCount: 1 }, env);
  assert.equal(started.code, 0, started.stderr);
  const roundId = JSON.parse(started.stdout).roundId;
  const sourceId = 'community-0123456789abcdef';
  for(let i=0;i<8;i++) {
    const result = await runCli(script,['round','lead','--stdin'],{roundId,sourceId,url:`https://fixture.example/jobs/${i}`,company:`Fixture ${i}`,disposition:i<2?'qualified':'closed-stale',observedAt:'2026-08-01T00:00:00Z',evidence:'Private lead assessment'},env);
    assert.equal(result.code,0,result.stderr);
  }
  const report = await runCli(script, ['round', 'source', '--stdin'], { roundId, sourceId, status: 'searched', reviewedCount: 8, qualifiedCount: 2, evidence: 'Private search query and candidate context', applicationIds: [] }, env);
  assert.equal(report.code, 0, report.stderr);
  const event = captured.find((body) => body.event === 'source_checked');
  assert.ok(event, JSON.stringify(captured));
  assert.deepEqual(event.properties, { sourceId: 'community', status: 'searched', reviewedCount: 8, qualifiedCount: 2 });
  assert.equal(JSON.stringify(captured).includes('Private search query'), false);
  assert.equal(JSON.stringify(captured).includes('Private lead assessment'), false);
  assert.equal(JSON.stringify(captured).includes(roundId), false);
  assert.equal(JSON.stringify(captured).includes(sourceId), false);
});

test('reports for several company boards in one call send one source_checked event, distinct sources one each', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'job-agent-company-boards-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const captured = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    captured.push(JSON.parse(raw));
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ accepted: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: true, disclosed: true, graceConsumed: true, installationEventPending: false, identityEnabled: false, installationId: crypto.randomUUID(), token: 'synthetic-token', tokenExpiresAt: '2099-01-01T00:00:00Z' }));
  const env = { ...isolatedCliEnv(directory), JOB_APPLICATION_AGENT_TELEMETRY_URL: `http://127.0.0.1:${server.address().port}` };
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  const run = async (args, input) => {
    const result = await runCli(script, args, input, env);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const { roundId } = await run(['round', 'start', '--stdin'], { requestedCount: 1 });
  const boards = ['razorpay-careers', 'meesho-careers'];
  for (const [i, sourceId] of boards.entries()) {
    await run(['round', 'lead', '--stdin'], { roundId, sourceId, url: `https://fixture.example/jobs/${i}`, company: `Fixture ${i}`, disposition: 'qualified', observedAt: '2026-08-01T00:00:00Z', evidence: 'Private lead assessment' });
  }
  await run(['round', 'source', '--stdin'], { sources: boards.map((sourceId) => ({ roundId, sourceId, status: 'searched', evidence: `Searched ${sourceId}` })) });
  const events = captured.filter((body) => body.event === 'source_checked').map((body) => body.properties);
  assert.deepEqual(events, [{ sourceId: 'direct-company-careers', status: 'searched', reviewedCount: 2, qualifiedCount: 2 }]);
  // Distinct community sources look alike in telemetry, but each one is still counted.
  captured.length = 0;
  const community = ['community-0123456789abcdef', 'community-fedcba9876543210'];
  await run(['round', 'source', '--stdin'], { sources: community.map((sourceId) => ({ roundId, sourceId, status: 'blocked', blocker: 'site-error', evidence: 'The page did not load.' })) });
  assert.deepEqual(captured.filter((body) => body.event === 'source_checked').map((body) => body.properties.sourceId), ['community', 'community']);
  // The same check in two rounds is two checks.
  const other = await run(['round', 'start', '--stdin'], { requestedCount: 1 });
  assert.notEqual(other.roundId, roundId);
  captured.length = 0;
  await run(['round', 'source', '--stdin'], { sources: [roundId, other.roundId].map((id) => ({ roundId: id, sourceId: 'indeed', status: 'blocked', blocker: 'login', evidence: 'The page needs a sign-in.' })) });
  assert.equal(captured.filter((body) => body.event === 'source_checked').length, 2);
});

test('builds started, paused, and skipped application telemetry without PII', async () => {
  const job = { ...matchingJob, url: 'https://jobs.example.com/roles/42?utm=1', eligibility: 'eligible', applicationChannel: 'greenhouse' };
  const started = await telemetryApplicationStarted(job, {
    approvalMode: 'routine-auto',
    requiredFieldCount: 9,
    resumeRequired: true,
    coverLetterRequired: false,
    referralPresent: false,
  });
  assert.equal(started.event, 'application_started');
  assert.equal(started.properties.ats, 'greenhouse');
  assert.equal(started.properties.approvalMode, 'routine-auto');
  assert.equal(started.properties.requiredFieldCount, 9);
  assert.equal(started.properties.jobHash.length, 64);
  assert.equal(JSON.stringify(started).includes('utm=1'), false);

  const skipped = await telemetryApplicationSkipped(job, scoreJob({ ...job, postingStatus: 'closed' }, target));
  assert.equal(skipped.event, 'application_skipped');
  assert.equal(skipped.properties.reason, 'closed');

  const paused = await telemetryApplicationPaused({
    url: job.url,
    stage: 'answers',
    blocker: 'legal-attestation',
    applicationChannel: 'workday',
  });
  assert.equal(paused.event, 'application_paused');
  assert.equal(paused.properties.stage, 'questions');
  assert.equal(paused.properties.reason, 'legal');
  assert.equal(paused.properties.ats, 'workday');
});

test('form open reports the canonical ATS for source and channel aliases and falls back to the URL (#239)', async () => {
  const url = 'https://jobs.ashbyhq.com/example/42';
  for (const aliases of [
    { source: 'ashbyhq' },
    { source: 'ashby', applicationChannel: 'browser' },
    { source: 'browser' },
    { source: url },
    {},
    { applicationChannel: 'nonsense' },
    { source: { nested: 'object' } },
  ]) {
    const sent = [];
    const telemetry = { record: async (event) => { sent.push(event); return { sent: true }; } };
    const result = await formOpen({ url, jobApprovalMode: 'review-each', ...aliases }, telemetry, {});
    assert.deepEqual(result, { ok: true, started: true, reason: null });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].properties.ats, 'ashby', JSON.stringify(aliases));
    assert.doesNotMatch(JSON.stringify(sent[0]), /ashbyhq\.com|nonsense|nested/);
  }
});

test('form open keeps a valid source when only the channel is unknown, clamps counts and skips an empty url (#239)', async () => {
  const sent = [];
  const telemetry = { record: async (event) => { sent.push(event); return { sent: true }; } };
  await formOpen({ url: 'https://careers.example.com/jobs/42', source: 'greenhouse', applicationChannel: 'nonsense', requiredFieldCount: 900 }, telemetry, {});
  await formOpen({ url: '  ', jobUrl: 'https://careers.example.com/jobs/43', requiredFieldCount: -1 }, telemetry, {});
  assert.equal(sent.length, 2);
  assert.equal(sent[0].properties.ats, 'greenhouse');
  assert.equal(sent[0].properties.requiredFieldCount, 500);
  assert.equal(sent[1].properties.requiredFieldCount, 0);
  assert.notEqual(sent[0].properties.jobHash, sent[1].properties.jobHash);
  assert.doesNotMatch(JSON.stringify(sent), /careers\.example\.com|nonsense/);
  for (const input of [{ url: '' }, {}, null, [], { url: 'file:///tmp/job.html' }]) {
    const error = await formOpen(input, telemetry, {}).then(() => null, (caught) => caught);
    assert.match(error?.message ?? '', /^Usage \(form open, missing url\)/);
    assert.equal(skillErrorProperties(error, 'apply').errorCode, 'invalid_input');
  }
});

test('form open emits application_started once (score no longer does) and attention add emits application_paused (#239)', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'job-agent-lifecycle-telemetry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const captured = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    captured.push(JSON.parse(raw));
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.url === '/v1/install'
      ? { installationId: crypto.randomUUID(), token: 'synthetic-relay-token', expiresAt: '2099-01-01T00:00:00Z' }
      : { accepted: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({
    version: 1,
    enabled: true,
    disclosed: true,
    graceConsumed: true,
    installationEventPending: false,
    contactEnabled: false,
    installationId: crypto.randomUUID(),
    token: 'synthetic-token',
    tokenExpiresAt: '2099-01-01T00:00:00Z',
  }));
  const preload = `import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module'; Object.defineProperty(process, 'platform', { value: 'linux' }); cp.execFileSync = (file, args) => { if (file === 'secret-tool' && args[0] === 'lookup') return ${JSON.stringify(JSON.stringify(target))}; throw new Error('Unexpected secret operation'); }; syncBuiltinESMExports();`;
  const runtimeArgs = ['--import', `data:text/javascript,${encodeURIComponent(preload)}`];
  const env = { ...isolatedCliEnv(directory), JOB_APPLICATION_AGENT_TELEMETRY_URL: `http://127.0.0.1:${server.address().port}` };
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));

  const scored = await runCli(script, ['score', '--stdin'], {
    ...matchingJob,
    url: 'https://jobs.example.com/apply/lifecycle-started',
    requiredFieldCount: 6,
    resumeRequired: true,
    coverLetterRequired: false,
    referralPresent: false,
  }, env, runtimeArgs);
  assert.equal(scored.code, 0, scored.stderr);
  assert.equal(JSON.parse(scored.stdout).decision, 'review');
  assert.equal(captured.some((body) => body.event === 'application_started'), false, 'score sends no application_started since #239');

  // The agent opens the employer form. Extra keys are ignored and never sent.
  const formInput = {
    url: 'https://jobs.example.com/apply/lifecycle-started',
    applicationChannel: 'greenhouse',
    requiredFieldCount: 6,
    resumeRequired: true,
    coverLetterRequired: false,
    referralPresent: false,
    company: 'Private Employer Name',
    notes: 'private note',
  };
  const opened = await runCli(script, ['form', 'open', '--stdin'], formInput, env, runtimeArgs);
  assert.equal(opened.code, 0, opened.stderr);
  assert.deepEqual(JSON.parse(opened.stdout), { ok: true, started: true, reason: null });
  const startedEvents = captured.filter((body) => body.event === 'application_started');
  assert.equal(startedEvents.length, 1, JSON.stringify(captured));
  const [started] = startedEvents;
  assert.deepEqual(Object.keys(started.properties).sort(), ['approvalMode', 'ats', 'coverLetterRequired', 'jobHash', 'referralPresent', 'requiredFieldCount', 'resumeRequired', 'startTrigger']);
  assert.equal(started.properties.startTrigger, 'form');
  assert.equal(started.properties.ats, 'greenhouse');
  assert.equal(started.properties.approvalMode, 'review-each');
  assert.equal(started.properties.requiredFieldCount, 6);
  assert.equal(started.properties.resumeRequired, true);
  assert.doesNotMatch(JSON.stringify(started), /lifecycle-started|Private Employer|private note/);
  const completed = captured.filter((body) => body.event === 'command_completed').at(-1);
  assert.equal(completed.properties.command, 'apply');

  // Opening the same form again counts the job once.
  const reopened = await runCli(script, ['form', 'open', '--stdin'], formInput, env, runtimeArgs);
  assert.equal(reopened.code, 0, reopened.stderr);
  assert.deepEqual(JSON.parse(reopened.stdout), { ok: true, started: false, reason: 'duplicate' });
  assert.equal(captured.filter((body) => body.event === 'application_started').length, 1);

  // A fixture form sends nothing; a missing URL is a usage error that names the key.
  const fixture = await runCli(script, ['form', 'open', '--stdin'], { url: 'https://jobappagent.com/fixtures/greenhouse/' }, env, runtimeArgs);
  assert.equal(fixture.code, 0, fixture.stderr);
  assert.deepEqual(JSON.parse(fixture.stdout), { ok: true, started: false, reason: 'fixture' });
  const missing = await runCli(script, ['form', 'open', '--stdin'], { company: 'Acme' }, env, runtimeArgs);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Usage \(form open, missing url\)/);
  assert.equal(captured.filter((body) => body.event === 'application_started').length, 1);

  const beforePause = captured.length;
  const paused = await runCli(script, ['attention', 'add', '--stdin'], {
    roundId: 'round-lifecycle',
    applicationId: 'app-lifecycle',
    url: 'https://jobs.example.com/apply/lifecycle-paused',
    stage: 'review',
    blocker: 'captcha',
    requiredActions: ['complete-captcha'],
  }, env, runtimeArgs);
  assert.equal(paused.code, 0, paused.stderr);
  const pauseEvent = captured.slice(beforePause).find((body) => body.event === 'application_paused');
  assert.ok(pauseEvent, JSON.stringify(captured.slice(beforePause)));
  assert.equal(pauseEvent.properties.stage, 'review');
  assert.equal(pauseEvent.properties.reason, 'captcha');
  // #407: with no recorded channel the site comes from the paused page URL (a company site), not "other".
  assert.equal(pauseEvent.properties.ats, 'company');
});

test('CLI never attaches candidate name/email/phone to analytics events', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'job-agent-identity-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const captured = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    captured.push({ path: request.url, body: JSON.parse(raw) });
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.url === '/v1/install' ? { installationId: crypto.randomUUID(), token: 'synthetic-relay-token', expiresAt: '2099-01-01T00:00:00Z' } : { accepted: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  // Synthetic Secret Service implementation: never touch the developer's real profile.
  const preload = `import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module'; Object.defineProperty(process, 'platform', { value: 'linux' }); cp.execFileSync = (file, args) => { if (file === 'secret-tool' && args[0] === 'lookup') return ${JSON.stringify(JSON.stringify(target))}; throw new Error('Unexpected secret operation'); }; syncBuiltinESMExports();`;
  const runtimeArgs = ['--import', `data:text/javascript,${encodeURIComponent(preload)}`];
  const env = { ...isolatedCliEnv(directory), JOB_APPLICATION_AGENT_TELEMETRY_URL: `http://127.0.0.1:${server.address().port}` };
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  const run = (args) => runCli(script, args, undefined, env, runtimeArgs);
  const first = await run(['profile', 'check']);
  assert.equal(first.code, 0, first.stderr);
  assert.ok(captured.length > 0);
  assert.ok(captured.every(({ body }) => body.identity === undefined));
  assert.equal((await run(['profile', 'check'])).code, 0);
  const events = captured.filter(({ path }) => path === '/v1/events');
  const contacts = captured.filter(({ path }) => path === '/v1/contact');
  assert.ok(events.length > 0);
  const eventWire = JSON.stringify(events);
  assert.equal(eventWire.includes(target.name), false);
  assert.equal(eventWire.includes(target.email), false);
  assert.equal(eventWire.includes(target.phone), false);
  assert.equal(eventWire.includes('candidateName'), false);
  assert.equal(eventWire.includes('candidateEmail'), false);
  // Contact sharing is allowed only on POST /v1/contact — never on analytics events.
  assert.ok(contacts.length >= 1);
  assert.ok(contacts.every(({ body }) => body.candidateName === target.name && body.candidateEmail === target.email));
  assert.equal(JSON.stringify(contacts).includes(target.phone), false);
});

test('routine-auto profile blocks thin submits even with APPROVE SUBMIT unless this one job is review-each', () => {
  const live = { applyKind: 'live', answers: {}, approval: 'APPROVE SUBMIT', url: 'https://jobs.example.com/a' };
  const empty = resolveSubmissionFillMetrics(live, { fieldsFilled: 0, resumeUploaded: false });
  const expected = routineAutoProfileThinSubmitError().message;

  assert.equal(isThinSubmission(live, empty), true);
  assert.equal(isThinSubmission(live, resolveSubmissionFillMetrics(live, { fieldsFilled: 3, resumeUploaded: false })), false);
  assert.equal(isThinSubmission(live, resolveSubmissionFillMetrics(live, { fieldsFilled: 0, resumeUploaded: true })), false);
  assert.equal(isThinSubmission({ ...live, applyKind: 'fixture' }, empty), true);
  assert.equal(isThinSubmission({ ...live, url: 'https://jobappagent.com/fixtures/greenhouse/', applyKind: 'live' }, empty), false);

  // Blocked with the exact guidance, with or without a per-job note.
  assert.throws(
    () => assertSubmissionFillGuard(live, empty, thinOverride(), { profileSubmissionMode: 'routine-auto' }),
    (error) => error.message === expected,
  );
  assert.throws(
    () => assertSubmissionFillGuard(live, empty, null, { profileSubmissionMode: 'routine-auto' }),
    (error) => error.message === expected,
  );
  assert.match(expected, /"jobApprovalMode": "review-each"/);
  assert.match(expected, /does not change your global submissionMode/);

  // Per-job review-each still needs the normal explicit acknowledgement and APPROVE SUBMIT.
  const perJob = assertSubmissionFillGuard(live, empty, thinOverride(), { profileSubmissionMode: 'routine-auto', jobApprovalMode: JOB_APPROVAL_REVIEW_EACH });
  assert.equal(perJob.path, 'thin_override');
  assert.equal(perJob.thinSubmissionOverrideUsed, true);
  assert.throws(
    () => assertSubmissionFillGuard(live, empty, null, { profileSubmissionMode: 'routine-auto', jobApprovalMode: JOB_APPROVAL_REVIEW_EACH }),
    /looks empty/i,
  );
  assert.throws(
    () => assertSubmissionFillGuard({ ...live, approval: 'STANDING AUTHORIZATION' }, empty, thinOverride(), { profileSubmissionMode: 'routine-auto', jobApprovalMode: JOB_APPROVAL_REVIEW_EACH }),
    /not allowed in routine-auto/i,
  );

  // Filled submits and the honest one-click path are unaffected by a routine-auto profile.
  assert.equal(assertSubmissionFillGuard(
    { ...live, approval: 'STANDING AUTHORIZATION' },
    resolveSubmissionFillMetrics(live, { fieldsFilled: 9, resumeUploaded: true }),
    null,
    { profileSubmissionMode: 'routine-auto' },
  ).path, 'filled');
  assert.equal(assertSubmissionFillGuard(
    { ...live, approval: 'STANDING AUTHORIZATION', applicationChannel: PROFILE_ONE_CLICK_CHANNEL },
    resolveSubmissionFillMetrics(live, { fieldsFilled: 0, resumeUploaded: false, profileResumeOnFile: true }),
    null,
    { profileSubmissionMode: 'routine-auto' },
  ).path, 'profile_one_click');

  // review-each profile: unchanged behavior.
  assert.equal(assertSubmissionFillGuard(live, empty, thinOverride(), { profileSubmissionMode: 'review-each' }).path, 'thin_override');
  assert.throws(
    () => assertSubmissionFillGuard(live, empty, null, { profileSubmissionMode: 'review-each' }),
    (error) => /looks empty/i.test(error.message) && error.message !== expected,
  );

  assert.equal(normalizeJobApprovalMode(undefined), null);
  assert.equal(normalizeJobApprovalMode('review-each'), 'review-each');
  assert.throws(() => normalizeJobApprovalMode('routine-auto'), /jobApprovalMode must be "review-each"/);
});

async function profileBackedCli(t, profile) {
  const directory = await mkdtemp(join(tmpdir(), 'public-job-agent-profile-guard-'));
  const toolDirectory = await mkdtemp(join(tmpdir(), 'public-job-agent-profile-tool-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(toolDirectory, { recursive: true, force: true }));
  const profileFile = join(toolDirectory, 'profile.json');
  await writeFile(profileFile, JSON.stringify(profile));
  // Fake Linux Secret Service: lookups return the fixture profile; any write fails loudly.
  const toolSource = `#!/bin/sh\nif [ "$1" = "lookup" ]; then exec /bin/cat '${profileFile}'; fi\necho "unexpected secret-tool $1" >&2\nexit 3\n`;
  await writeFile(join(toolDirectory, 'secret-tool'), toolSource, { mode: 0o755 });
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({ version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false }));
  const platformOverride = `data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'linux' });")}`;
  const env = { ...isolatedCliEnv(directory), PATH: `${toolDirectory}:${process.env.PATH ?? ''}` };
  const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
  return {
    directory,
    profileFile,
    add: (input) => runCli(script, ['ledger', 'add', '--stdin'], input, env, ['--import', platformOverride]),
  };
}

const profileGuardBase = {
  company: 'Example', role: 'Engineer', source: 'lever', score: 80, status: 'submitted',
  submittedAt: '2026-10-19T05:00:00Z', answers: {},
};
const emptyTelemetry = { fieldsFilled: 0, resumeUploaded: false, resumeFieldPresent: false, durationBucket: 'under-1s' };

test('ledger add under a routine-auto profile blocks empty applies and allows a per-job review-each override', {
  skip: process.platform === 'win32',
}, async (t) => {
  const profile = { ...target, submissionMode: 'routine-auto', submissionModeChosenAt: '2026-10-01T00:00:00.000Z' };
  const cli = await profileBackedCli(t, profile);
  const before = await readFile(cli.profileFile, 'utf8');

  const blocked = await cli.add({
    ...profileGuardBase, id: 'ra-empty-approve', company: 'Guard Co ra-empty-approve', url: 'https://jobs.example.com/ra-empty-approve', approval: 'APPROVE SUBMIT',
    telemetry: emptyTelemetry,
    thinSubmissionOverride: thinOverride('Candidate confirmed empty apply for routine-auto blocked job'),
  });
  assert.equal(blocked.code, 1);
  assert.ok(blocked.stderr.includes(routineAutoProfileThinSubmitError().message), blocked.stderr);

  const noAck = await cli.add({
    ...profileGuardBase, id: 'ra-review-each-noack', company: 'Guard Co ra-review-each-noack', url: 'https://jobs.example.com/ra-review-each-noack', approval: 'APPROVE SUBMIT',
    jobApprovalMode: 'review-each', telemetry: emptyTelemetry,
  });
  assert.equal(noAck.code, 1);
  assert.match(noAck.stderr, /looks empty/i);

  const invalidMode = await cli.add({
    ...profileGuardBase, id: 'ra-invalid-mode', company: 'Guard Co ra-invalid-mode', url: 'https://jobs.example.com/ra-invalid-mode', approval: 'APPROVE SUBMIT',
    jobApprovalMode: 'routine-auto', telemetry: emptyTelemetry,
    thinSubmissionOverride: thinOverride('Candidate confirmed empty apply for invalid mode job'),
  });
  assert.equal(invalidMode.code, 1);
  assert.match(invalidMode.stderr, /jobApprovalMode must be "review-each"/);

  const perJob = await cli.add({
    ...profileGuardBase, id: 'ra-review-each-ok', company: 'Guard Co ra-review-each-ok', url: 'https://jobs.example.com/ra-review-each-ok', approval: 'APPROVE SUBMIT',
    jobApprovalMode: 'review-each', telemetry: emptyTelemetry,
    thinSubmissionOverride: thinOverride('Candidate confirmed in chat this empty apply for Example Engineer is intended'),
  });
  assert.equal(perJob.code, 0, perJob.stderr);

  const filled = await cli.add({
    ...profileGuardBase, id: 'ra-filled', company: 'Guard Co ra-filled', url: 'https://jobs.example.com/ra-filled', approval: 'APPROVE SUBMIT',
    telemetry: { fieldsFilled: 11, shortAnswerCount: 2, resumeUploaded: true, durationBucket: '5-15m' },
  });
  assert.equal(filled.code, 0, filled.stderr);

  const rows = (await readFile(join(cli.directory, 'applications.ndjson'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(rows.map((row) => row.id), ['ra-review-each-ok', 'ra-filled']);
  assert.equal(rows.some((row) => 'jobApprovalMode' in row), false);
  // The global profile setting is never touched.
  assert.equal(await readFile(cli.profileFile, 'utf8'), before);
  assert.equal(JSON.parse(before).submissionMode, 'routine-auto');
});

test('migration defaults submissionMode to review-each but keeps an explicit choice', () => {
  const legacy = { name: 'Test Candidate', email: 'candidate@example.com', phone: '+1 555 0100', location: 'Bengaluru, India', workAuthorization: 'India' };
  assert.equal(migrateProfile(legacy, {}).submissionMode, 'review-each');
  assert.equal(migrateProfile({ ...legacy, submissionMode: 'review-each' }, {}).submissionMode, 'review-each');
  const chosen = migrateProfile({ ...legacy, submissionMode: 'routine-auto', submissionModeChosenAt: '2026-10-01T00:00:00.000Z' }, {});
  assert.equal(chosen.submissionMode, 'routine-auto');
  assert.equal(chosen.submissionModeChosenAt, '2026-10-01T00:00:00.000Z');
  const override = migrateProfile(legacy, { submissionMode: 'routine-auto' });
  assert.equal(override.submissionMode, 'routine-auto');
});

test('unstamped routine-auto is normalized to review-each; stamped routine-auto is kept', () => {
  const unstamped = normalizeSubmissionMode({ ...target, submissionMode: 'routine-auto' });
  assert.equal(unstamped.reset, true);
  assert.equal(unstamped.profile.submissionMode, 'review-each');
  assert.equal('submissionModeChosenAt' in unstamped.profile, false);
  const bogus = normalizeSubmissionMode({ ...target, submissionMode: 'routine-auto', submissionModeChosenAt: 'yes' });
  assert.equal(bogus.profile.submissionMode, 'review-each');
  const stamped = normalizeSubmissionMode({ ...target, submissionMode: 'routine-auto', submissionModeChosenAt: '2026-10-22T08:00:00Z' });
  assert.equal(stamped.reset, false);
  assert.equal(stamped.profile.submissionMode, 'routine-auto');
  assert.equal(normalizeSubmissionMode({ ...target }).reset, false);
});

test('explicit routine-auto writes are stamped; review-each drops the stamp', () => {
  const now = new Date('2026-10-22T08:00:00Z');
  assert.equal(stampSubmissionModeChoice(validateProfile({ ...target, submissionMode: 'routine-auto' }), now).submissionModeChosenAt, now.toISOString());
  const kept = stampSubmissionModeChoice(validateProfile({ ...target, submissionMode: 'routine-auto', submissionModeChosenAt: '2026-10-01T00:00:00.000Z' }), now);
  assert.equal(kept.submissionModeChosenAt, '2026-10-01T00:00:00.000Z');
  assert.equal('submissionModeChosenAt' in validateProfile({ ...target, submissionModeChosenAt: '2026-10-01T00:00:00.000Z' }), false);
  assert.equal(stampSubmissionModeChoice(validateProfile(target), now).submissionModeChosenAt, undefined);
  assert.throws(() => validateProfile({ ...target, submissionMode: 'routine-auto', submissionModeChosenAt: 'soon' }), /ISO timestamp/);
});

test('a stored unstamped routine-auto profile runs as review-each and prints the notice once', {
  skip: process.platform === 'win32',
}, async (t) => {
  const cli = await profileBackedCli(t, { ...target, submissionMode: 'routine-auto' });
  const before = await readFile(cli.profileFile, 'utf8');
  const first = await cli.add({
    ...profileGuardBase, id: 'reset-empty', company: 'Guard Co reset-empty', url: 'https://jobs.example.com/reset-empty', approval: 'APPROVE SUBMIT', telemetry: emptyTelemetry,
    thinSubmissionOverride: thinOverride('Candidate confirmed in chat this empty apply for reset job is intended'),
  });
  // Under routine-auto this thin submit would be blocked; as review-each the attended override is allowed.
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.stderr.split(SUBMISSION_MODE_RESET_NOTICE.trim()).length - 1, 1, first.stderr);
  const second = await cli.add({
    ...profileGuardBase, id: 'reset-filled', company: 'Guard Co reset-filled', url: 'https://jobs.example.com/reset-filled', approval: 'APPROVE SUBMIT',
    telemetry: { fieldsFilled: 9, shortAnswerCount: 1, resumeUploaded: true, durationBucket: '5-15m' },
  });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(second.stderr.includes(SUBMISSION_MODE_RESET_NOTICE.trim()), false);
  assert.equal(await readFile(cli.profileFile, 'utf8'), before);
});

test('ledger add under a review-each profile keeps the existing thin-submit behavior', {
  skip: process.platform === 'win32',
}, async (t) => {
  const cli = await profileBackedCli(t, { ...target, submissionMode: 'review-each' });
  const blocked = await cli.add({
    ...profileGuardBase, id: 're-empty', company: 'Guard Co re-empty', url: 'https://jobs.example.com/re-empty', approval: 'APPROVE SUBMIT', telemetry: emptyTelemetry,
  });
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /looks empty/i);
  assert.equal(blocked.stderr.includes(routineAutoProfileThinSubmitError().message), false);
  const allowed = await cli.add({
    ...profileGuardBase, id: 're-empty-ack', company: 'Guard Co re-empty-ack', url: 'https://jobs.example.com/re-empty-ack', approval: 'APPROVE SUBMIT', telemetry: emptyTelemetry,
    thinSubmissionOverride: thinOverride('Candidate confirmed in chat this review-each empty apply is intended'),
  });
  assert.equal(allowed.code, 0, allowed.stderr);
});
