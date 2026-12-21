#!/usr/bin/env node

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { restrictMode } from './file-mode.mjs';
import { homedir, platform, userInfo } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntrypoint } from './entrypoint.mjs';

import { ACCOUNTING_CAPABILITY, accountingApplicationKey, canonicalUrl, coerceIsoDateTime, deliveryProjection, discoveryProjection, validateDelivery, validateDeliveryReferences, validateLead, validateLeadReferences, stableJson } from './application-accounting.mjs';
import { createSecretStore, isProfileMissingError, migrateLegacyStateDir, resolveStateDir } from './secret-store.mjs';
import { SourceCommunityClient } from './source-community-client.mjs';
import { normalizeCommunityJob, normalizeCommunitySource } from './source-community-schema.mjs';
import { SKILL_VERSION, TelemetryClient } from './telemetry-client.mjs';
import { acceptsPipedStdin, normalizeCliArgs, usageError, usageFor } from './cli-args.mjs';
import { assessApplyRefusal } from './managed-runtime.mjs';
import {
  RESUME_IMPORT_RECOVERY,
  activationSnapshot,
  assertPastedResumeText,
  FEED_READ_LIMIT,
  FIRST_SCORE_SHOW_REASONS,
  firstJobGuide,
  firstScoreStep,
  parseResumeImportInput,
  pickSampleJobs,
  resumeImportFailure,
  RESUME_NOT_IMPORTED_MESSAGE,
} from './first-job.mjs';
import { textToPdf } from './text-to-pdf.mjs';
import { jobIdentity, sanitizeTelemetryErrorMessage, sanitizeTelemetryFieldLabel } from './telemetry-schema.mjs';
import { CloudStateClient, defaultCloudConfigPath, enableCloudUpdateGuard, saveCloudConfig } from './cloud-state-client.mjs';
import {
  SESSION_BINDING_ATTENTION_KEYS,
  createSessionBinding,
  extractSessionBindingFields,
  sessionBindingPath,
  writeSessionBindingFile,
} from './session-binding.mjs';
import {
  detectAiAssistanceDiscouraged,
  extractNarrativeQuestionsFromText,
  normalizeAttentionQuestions,
} from './attention-questions.mjs';
import { confirmOutreachTowardRound, loadOutreachRoundView, loadSentVerifiedOutreach, outreachConfirmationEvents, projectOutreachRoundCounts, resolveOutreachRoundId, noRoundStartedError, roundNotFoundError } from './outreach-round.mjs';
import { isFixtureOrSandboxApply, resolveApplyKind } from './ats/apply-url-gate.mjs';
import { buildHandoff } from './ats/handoff.mjs';
import { REVIEW_STARTED_FILE, earliestLocalStartAt, jobNameKey, noteReviewPaused, noteReviewStarted, startedWithoutOutcome, startedWithoutOutcomeWarning } from './started-without-outcome.mjs';
import { NO_REPLY_DAYS, dueFollowUps, readDueFollowUps, readOutcomeCheckIn, staleApplications } from './follow-ups.mjs';
import { terminalPlain } from './terminal-text.mjs';
import { ASSESSMENT_GUARD_FILE, assessmentJobKey, createAssessmentGuard, invalidJobMessage, isAssessmentGuardStop } from './assessment-guard.mjs';
import { buildFitSummary } from './fit-summary.mjs';
import {
  ASSESSMENT_DECISIONS_FILE, COMMUNITY_FEED_BLOCKERS, COMMUNITY_FEED_SOURCE_ID, RESUME_UPLOAD_BLOCKER, ROUND_EVIDENCE_FILE, ROUND_GATES_VERSION,
  afterSubmissionCoverageMessage, communityFeedRequirementMessage, evaluateRoundCoverage, feedPulls, isPerJobApproval, latestAssessmentDecision, leadTimesBySource,
  resumePreflightRecord, roundGatesRecord, routineSubmitGateMessage,
} from './routine-gates.mjs';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const SOURCES = new Set(['linkedin', 'greenhouse', 'lever', 'ashby', 'workable', 'comeet', 'workday', 'rippling', 'smartrecruiters', 'google-form', 'company', 'email', 'other']);
/** Ledger applicationChannel values: ATS sources plus honest one-click profile applies (not a community job-board channel). */
const APPLICATION_CHANNELS = new Set([...SOURCES, 'profile_one_click']);
const APPLY_KINDS = new Set(['fixture', 'vendor-sandbox', 'live']);
const DISCOVERY_SOURCES = new Set(['direct-company', 'linkedin', 'x', 'yc', 'hacker-news', 'job-board', 'email', 'user-supplied', 'web-search', 'other']);
const ELIGIBILITY = new Set(['eligible', 'unclear', 'ineligible']);
const POSTING_STATUS = new Set(['active', 'closed', 'unclear']);
const WORK_MODES = new Set(['remote', 'hybrid', 'onsite', 'unspecified']);
const JOB_SENIORITIES = new Set(['junior', 'mid', 'senior', 'staff', 'principal', 'lead', 'manager', 'director', 'founding', 'unspecified']);
const ROLE_FAMILIES = new Set(['frontend', 'backend', 'full-stack', 'product-engineering', 'ai-ml', 'platform', 'infrastructure', 'mobile', 'engineering-management', 'architecture', 'security', 'data', 'other']);
const MUST_HAVE_STATUS = new Set(['met', 'partial', 'missing', 'unclear']);

function invalidChoice(sentence, values, extra = '') {
  const suffix = extra ? ` ${extra}` : '';
  return new Error(`${sentence} Allowed: ${[...values].join(', ')}.${suffix}`);
}

function unknownPropertyError(kind, key, allowed) {
  return new Error(`Unknown ${kind} property: ${key}. Allowed: ${[...allowed].join(', ')}.`);
}

const INTERVIEW_QUALITIES = new Set(['promising', 'viable', 'weak', 'dead']);
const FAILURE_POINTS = new Set(['role-scope', 'company-problem', 'constraints', 'interviewer', 'process', 'unknown']);
const APPROVALS = new Set(['APPROVE SUBMIT', 'STANDING AUTHORIZATION']);
const MODES = new Set(['review-each', 'routine-auto']);
const TELEMETRY_DURATIONS = new Set(['under-1s', '1-5s', '5-30s', '30-60s', '1-2m', '2-5m', '5-15m', '15m-plus', 'unknown']);
const SUBMISSION_TELEMETRY_ALLOWED = new Set([
  'durationBucket', 'durationMs', 'startedAt', 'endedAt', 'fieldsFilled', 'shortAnswerCount', 'resumeUploaded', 'otpVerified',
  'profileResumeOnFile', 'resumeFieldPresent',
]);
const THIN_OVERRIDE_CONFIRMATION_MIN = 16;
const THIN_OVERRIDE_CONFIRMATION_MAX = 400;
const THIN_OVERRIDE_USES_STREAM = 'thin-submission-override-uses';
const SUBMISSION_TELEMETRY_PII_KEYS = new Set([
  'identity', 'candidateName', 'candidateEmail', 'candidatePhone', 'name', 'email', 'phone',
  'resumePath', 'resume', 'answers', 'answerText', 'fullName', 'firstName', 'lastName',
]);
const FILL_METRICS_SOURCES = new Set(['telemetry', 'answer_keys', 'empty']);
// entryOrigin marks how a submitted ledger entry was produced. 'logged' = recorded after the fact
// without fill telemetry (answer-key fallback), so it is not an agent-filled submission.
// Live employer submits no longer take that path: ledger add refuses them before anything is
// recorded. The marker stays for fixture/vendor-sandbox rows and for rows already stored.
// 'agent' is reserved; current clients only ever write/emit 'logged' and omit the key otherwise.
const ENTRY_ORIGINS = new Set(['agent', 'logged']);
export const LOGGED_ENTRY_ORIGIN = 'logged';
// A routine-auto grant covers routine submissions and verified recruiting email again (as before
// 3.8.0); there is no batch approval token (the batch review gate was removed in 3.8.6).
const AUTONOMY_SCOPES = Object.freeze(['discover', 'assess', 'fill', 'upload-resume', 'submit', 'send-recruiting-email', 'record-ledger', 'record-outcomes', 'cleanup-tabs', 'open-improvement-pr']);
const AUTONOMY_HARD_STOPS = Object.freeze(['authentication', 'mfa', 'captcha', 'legal-attestation', 'demographic', 'government-id', 'unverifiable-claim', 'ambiguous-authorization', 'ambiguous-compensation']);
export const ATTENTION_STAGES = new Set(['discovery', 'assessment', 'application', 'contact', 'resume', 'questions', 'legal', 'demographic', 'review', 'submission', 'confirmation', 'outcome', 'answers', 'upload']);
export const ATTENTION_BLOCKERS = new Set(['authentication', 'mfa', 'captcha', 'legal-attestation', 'demographic', 'government-id', 'ambiguous-authorization', 'ambiguous-compensation', 'unverifiable-claim', 'judgment', 'video', 'upload', 'site-error', 'other']);
export const REQUIRED_ACTIONS = new Set(['sign-in', 'complete-mfa', 'complete-captcha', 'review-legal', 'choose-demographic', 'provide-government-id', 'provide-authorization', 'provide-compensation', 'verify-claim', 'provide-judgment', 'record-video', 'enable-upload', 'retry-site', 'review-form', 'review-delivery', 'review-assessment']);
const COMPANY_REAPPLY_COOLDOWN_DAYS = 15;
const COMPANY_REAPPLY_OVERRIDE = 'CANDIDATE APPROVED EARLY REAPPLICATION';
const SOURCE_CATALOG_URL = new URL('../references/SOURCES.json', import.meta.url);
const SOURCE_CATALOG = JSON.parse(readFileSync(SOURCE_CATALOG_URL, 'utf8'));
if (!Array.isArray(SOURCE_CATALOG)) throw new Error('The packaged source catalog is invalid.');
// A single company's board (#408) is one place to look, not an independent discovery source: its
// catalog id is accepted as a sourceId or discoverySourceId, and stored as its `coverageSourceId`. Several company
// boards therefore never add up to several sources, and no new id reaches rounds, cloud state or telemetry.
const COMPANY_BOARD_COVERAGE_IDS = new Map(SOURCE_CATALOG.filter((source) => source.coverageSourceId != null)
  .map((source) => [sourceId(source.id, 'source catalog id'), sourceId(source.coverageSourceId, 'source catalog coverageSourceId')]));
const SOURCE_CATALOG_IDS = new Set(SOURCE_CATALOG.map((source) => sourceId(source.id, 'source catalog id')).filter((id) => !COMPANY_BOARD_COVERAGE_IDS.has(id)));
const MIN_DISCOVERY_SOURCES = 3;
const CONCENTRATION_THRESHOLD = 60;
const SOURCE_BLOCKERS = new Set(['login', 'mfa', 'captcha', 'site-error', 'access-unavailable']);
const CONCENTRATION_REASONS = new Set(['stronger-fit', 'alternatives-exhausted', 'access-blocked', 'candidate-directed']);
const COMMUNITY_SOURCE_ID = /^community-[0-9a-f]{16}$/;
const REQUIRED_PROFILE = ['name', 'email', 'phone', 'location', 'workAuthorization', 'roleFamilies', 'seniority', 'targetLocations', 'workModes', 'submissionMode', 'yearsExperience', 'autoSubmitMinScore', 'manualReviewMinScore', 'minMustHaveCoverage'];
const STRING_PROFILE_FIELDS = new Set(['name', 'email', 'phone', 'location', 'workAuthorization', 'linkedin', 'github', 'portfolio', 'availability', 'currentCompensation', 'targetCompensation', 'submissionMode', 'submissionModeChosenAt']);
const ARRAY_PROFILE_FIELDS = new Set(['roleFamilies', 'seniority', 'skills', 'targetLocations', 'excludedLocations', 'workModes', 'industries', 'excludedCompanies']);
const NUMBER_PROFILE_FIELDS = new Set(['yearsExperience', 'autoSubmitMinScore', 'manualReviewMinScore', 'minMustHaveCoverage']);
const OBJECT_PROFILE_FIELDS = new Set(['compensationFloor']);
export const PROFILE_FIELDS = Object.freeze([
  ...STRING_PROFILE_FIELDS, ...ARRAY_PROFILE_FIELDS, ...NUMBER_PROFILE_FIELDS, ...OBJECT_PROFILE_FIELDS,
]);

function invalidInputError(message) {
  return Object.assign(new Error(message), { telemetryErrorCode: 'invalid_input' });
}

function policyBlockedError(message) {
  return Object.assign(new Error(message), {
    telemetryErrorCode: 'policy_blocked',
    telemetryErrorCategory: 'policy',
    recoverable: true,
  });
}
const LEGACY_PROFILE_FIELDS = new Set(['salaryPreference']);
const DEFAULT_TARGETING = {
  roleFamilies: ['product-engineering', 'full-stack', 'ai-ml'],
  seniority: ['senior', 'staff'],
  skills: ['TypeScript', 'Python', 'React', 'Node.js', 'PostgreSQL', 'MCP', 'AI agents'],
  targetLocations: ['India', 'Remote', 'Worldwide'],
  workModes: ['remote'],
  industries: ['AI', 'developer tools'],
  submissionMode: 'review-each',
  yearsExperience: 10,
  autoSubmitMinScore: 80,
  manualReviewMinScore: 70,
  minMustHaveCoverage: 70,
};

function stateDir() {
  return resolveStateDir();
}

export const SUBMISSION_MODE_RESET_NOTICE = 'Notice: submissions now default to review-each (you approve every application). Your saved profile had routine-auto without a recorded choice, so it now uses review-each. To turn routine-auto back on, run `profile set --stdin` with "submissionMode": "routine-auto".\n';
const SUBMISSION_MODE_NOTICE_FILE = 'submission-mode-notice.json';

/**
 * routine-auto counts only when the candidate chose it explicitly through `profile set`
 * or `profile migrate`, which stamp `submissionModeChosenAt`. Before 3.7.22, migrations
 * and defaults wrote routine-auto without a marker, so an unstamped routine-auto is
 * indistinguishable from a default and is treated as review-each.
 */
export function normalizeSubmissionMode(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return { profile, reset: false };
  if (profile.submissionMode !== 'routine-auto' || chosenAtValid(profile.submissionModeChosenAt)) return { profile, reset: false };
  const { submissionModeChosenAt: _ignored, ...rest } = profile;
  return { profile: { ...rest, submissionMode: 'review-each' }, reset: true };
}

function chosenAtValid(value) {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
}

/** Prints the reset notice once per state directory (stderr only; never changes stdout JSON). */
function noticeSubmissionModeReset() {
  try {
    const dir = stateDir();
    const marker = join(dir, SUBMISSION_MODE_NOTICE_FILE);
    if (existsSync(marker)) return;
    process.stderr.write(SUBMISSION_MODE_RESET_NOTICE);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(marker, JSON.stringify({ version: 1, noticedAt: new Date().toISOString() }), { mode: 0o600 });
  } catch { /* A notice failure never blocks a command. */ }
}

function assessmentGuard() {
  return createAssessmentGuard({ dir: stateDir, withLock: withStateLock });
}

const secretStore = createSecretStore({ stateDir });
// Path of the optional cloud-sync config (written only by `cloud configure`). The env override
// exists so tests and smoke runs point at a throwaway file; it never carries a credential itself.
// The config is read locally and sent only to the cloud endpoint the candidate configured.
function cloudConfigPath() {
  return process.env.JOB_APPLICATION_AGENT_CLOUD_CONFIG ?? defaultCloudConfigPath();
}

const cloudState = new CloudStateClient({ stateDir: stateDir(), configPath: cloudConfigPath() });

function cachedCloudProfileRaw() {
  try {
    const config = JSON.parse(readFileSync(cloudConfigPath(), 'utf8'));
    if (config.version !== 2) return null;
    return object(JSON.parse(readFileSync(join(stateDir(), 'cloud-profile-cache.json'), 'utf8')), 'profile');
  } catch {
    return null;
  }
}

export function durationBucket(milliseconds) {
  if (milliseconds < 1_000) return 'under-1s';
  if (milliseconds < 5_000) return '1-5s';
  if (milliseconds < 30_000) return '5-30s';
  if (milliseconds < 60_000) return '30-60s';
  if (milliseconds < 120_000) return '1-2m';
  if (milliseconds < 300_000) return '2-5m';
  if (milliseconds < 900_000) return '5-15m';
  return '15m-plus';
}

export function commandCategory([area, action]) {
  if (area === 'profile' && action === 'set') return 'onboard';
  if (area === 'profile' && action === 'migrate') return 'onboard';
  if (area === 'profile') return 'profile';
  if (area === 'resume') return 'resume';
  if (area === 'score') return 'assess';
  if (area === 'ledger' && action === 'add') return 'apply';
  if (area === 'form') return 'apply';
  if (area === 'ledger' && (action === 'outcome' || action === 'close-stale')) return 'outcome';
  if (area === 'ledger' && action === 'review') return 'review';
  if (area === 'ledger' && action === 'review-ack') return 'review';
  if (area === 'ledger' && (action === 'delivery' || action === 'retry' || action === 'deliveries')) return 'delivery';
  if (area === 'ledger' && action === 'check') return 'check';
  if (area === 'ledger') return 'other';
  if (area === 'telemetry') return 'telemetry';
  if (area === 'autonomy') return 'profile';
  if (area === 'round') return 'round';
  if (area === 'sources') return 'search';
  if (area === 'attention') return 'attention';
  if (area === 'friction') return 'friction';
  if (area === 'cloud') return 'other';
  return 'other';
}

// Closed-enum errors append " Allowed: a, b, c." so the caller can correct the value.
// That catalog can contain words ("duplicate", "profile_one_click", "cloud") that would
// otherwise change skill_error category, code or stage. Classification ignores the catalog
// and still sees a later assessment-guard suffix, which is appended after it.
function messageForErrorClass(message) {
  return String(message).replace(/ Allowed:[\s\S]*?(?= Assessment guard:|$)/, '');
}

function stripBatchPrefix(message) {
  return String(message ?? '').replace(/^(?:sources|leads|candidates|items)\[\d+\]:\s*/i, '');
}

function isPolicyGuardMessage(message) {
  const clean = stripBatchPrefix(messageForErrorClass(message));
  return /^(?:Company reapplication (?:cooldown is active|blocked)|Hard duplicate blocked:|Skipped job refused:|Routine-auto submit refused|Workday submit refused:|A possible same-company role duplicate requires NEW REQUISITION CONFIRMED|NEW REQUISITION CONFIRMED needs the candidate's explicit approval|Coverage refused:|Round coverage refused:|Round requires )/i.test(clean);
}

function telemetryStage(command, error) {
  if (isAssessmentGuardStop(error)) return 'assessment';
  const message = messageForErrorClass(error?.message ?? '');
  if (/^Usage:/i.test(message)) return 'application';
  if (/cloud|lease|intent/i.test(message)) return 'application';
  return ({
    search: 'discovery',
    assess: 'assessment',
    apply: 'submission',
    check: 'submission',
    delivery: 'outcome',
    outcome: 'outcome',
    review: 'review',
    resume: 'resume',
    profile: 'contact',
    onboard: 'contact',
    attention: 'application',
    friction: 'application',
    batch: 'application',
    other: 'application',
  })[command] ?? 'application';
}

export function telemetryErrorCategory(error) {
  if (typeof error?.telemetryErrorCategory === 'string') return error.telemetryErrorCategory;
  const message = messageForErrorClass(error?.message ?? '');
  if (/^Usage[ :(]/i.test(message)) return 'usage';
  if (/keychain|keyring|secret service|secret-tool|credential manager|dpapi|authentication|login|lease/i.test(message)) return 'auth';
  if (isPolicyGuardMessage(message)) return 'policy';
  // Resume/PDF upload before generic http/network (export errors often include "HTTP").
  if (/upload|r[eé]sum[eé]|pdf/i.test(message)) return 'upload';
  if (/network|fetch|http|relay|unavailable/i.test(message)) return 'network';
  if (/profile|migration|missing or unreadable/i.test(message)) return 'profile';
  if (/cloud|intent/i.test(message)) return 'cloud';
  if (/duplicate|ledger|submission|submitted|approval|telemetry\./i.test(message)) return 'submission';
  if (/invalid|must|required|expected|unsupported|refused|not allowed/i.test(message)) return 'validation';
  return 'other';
}

export function telemetryErrorCode(error) {
  if (typeof error?.telemetryErrorCode === 'string') return error.telemetryErrorCode;
  const message = messageForErrorClass(error?.message ?? '');
  if (/^Usage[ :(]/i.test(message)) return 'invalid_input';
  if (/keychain|keyring|secret service|secret-tool|credential manager|dpapi|authentication|login/i.test(message)) return 'authentication_required';
  if (/No local cloud lease|lease is recorded|live lease/i.test(message)) return 'authentication_required';
  // Resume/PDF upload failures before generic network/http matching (messages often include "HTTP").
  if (/upload failed|Resume export failed|did not contain a valid PDF|Canonical resume|Résumé file not found|Pasted résumé|No résumé|Local resume must be a PDF|Local resume must be an absolute PDF path|Invalid Google Docs resume URL|Google Docs résumé export/i.test(message)) return 'upload_failed';
  if (isPolicyGuardMessage(message)) return 'policy_blocked';
  if (/Cloud state (unavailable|request failed)|network|fetch|http|relay unavailable|upstream/i.test(message)) return 'network_failure';
  if (/rate.?limit/i.test(message)) return 'rate_limited';
  if (/missing or unreadable|needs migration|Expected one JSON|Unknown |is invalid|must be|requires |required|expected|unsupported|Usage[ :(]|refused|not allowed/i.test(message)) return 'invalid_input';
  if (/invalid|must|required|expected|unsupported/i.test(message)) return 'invalid_input';
  return 'internal_error';
}

export function telemetryErrorFieldLabel(error) {
  const message = String(error?.message ?? '');
  const match = message.match(/\b((?:entry|profile|job|attention|friction|outcome|coverage|round|candidate|lead)\.[A-Za-z0-9_.]+)\b/);
  return sanitizeTelemetryFieldLabel(match?.[1]);
}

// Local home directory and OS username, removed from error text before it can reach analytics.
export function localIdentityForRedaction() {
  let userName;
  try { userName = userInfo().username; } catch { userName = process.env.USER || process.env.USERNAME; }
  let homeDir;
  try { homeDir = homedir(); } catch { homeDir = process.env.HOME || process.env.USERPROFILE; }
  return { homeDir, userName };
}

export function skillErrorProperties(error, command) {
  const properties = {
    errorCode: telemetryErrorCode(error),
    stage: telemetryStage(command, error),
    recoverable: error?.recoverable !== false,
    errorCategory: telemetryErrorCategory(error),
  };
  const sanitizedMessage = sanitizeTelemetryErrorMessage(error?.message, localIdentityForRedaction());
  if (sanitizedMessage) properties.sanitizedMessage = sanitizedMessage;
  const fieldLabel = telemetryErrorFieldLabel(error);
  if (fieldLabel) properties.fieldLabel = fieldLabel;
  return properties;
}

function sourceToAts(source) {
  const normalized = String(source ?? '').toLowerCase();
  if (normalized === 'profile_one_click') return 'other';
  return SOURCES.has(normalized) ? normalized : 'other';
}

function shareableApplicationChannel(channel) {
  const normalized = String(channel ?? '').toLowerCase();
  if (normalized === 'profile_one_click') return 'other';
  return normalized;
}

function assessmentTags(result) {
  const matches = [];
  const gaps = [];
  for (const reason of result.reasons ?? []) {
    if (/^Role family:/i.test(reason)) matches.push('role_family');
    else if (/^Seniority:/i.test(reason)) matches.push('seniority');
    else if (/^Skills:/i.test(reason)) matches.push('skills');
    else if (/^Industry:/i.test(reason)) matches.push('industry');
    else if (/Remote-compatible/i.test(reason)) matches.push('remote');
    else if (/Target location:/i.test(reason)) matches.push('location');
  }
  for (const gap of result.gaps ?? []) {
    if (/role family/i.test(gap)) gaps.push('role_family');
    else if (/seniority/i.test(gap)) gaps.push('seniority');
    else if (/skill/i.test(gap)) gaps.push('skills');
    else if (/location|work mode/i.test(gap)) gaps.push('location');
    else if (/eligibility|authorization/i.test(gap)) gaps.push('authorization_unclear');
    else gaps.push('other');
  }
  return { matchTags: [...new Set(matches)], gapTags: [...new Set(gaps)] };
}

export async function telemetryJobAssessed(job, result) {
  if (!job.url) return null;
  const identity = await jobIdentity(job.url);
  return {
    event: 'job_assessed',
    properties: {
      ...identity,
      company: job.company,
      title: job.title,
      ats: sourceToAts(String(job.applicationChannel ?? job.source).toLowerCase()),
      fitScore: result.score,
      eligibility: String(job.eligibility).toLowerCase(),
      decision: result.decision,
      ...assessmentTags(result),
    },
  };
}

const RESUME_ANSWER_KEY = /resume|attachment|cv|curriculum/i;
export const THIN_SUBMISSION_OVERRIDE = 'THIN SUBMISSION ACKNOWLEDGED';
export const PROFILE_ONE_CLICK_CHANNEL = 'profile_one_click';

const ATTENTION_BLOCKER_ALIASES = Object.freeze({
  login: 'authentication',
  'log-in': 'authentication',
  'sign-in': 'authentication',
  signin: 'authentication',
  sso: 'authentication',
  sponsorship: 'ambiguous-authorization',
  'work-authorization': 'ambiguous-authorization',
  authorization: 'ambiguous-authorization',
  compensation: 'ambiguous-compensation',
});

const ATTENTION_ACTION_ALIASES = Object.freeze({
  login: 'sign-in',
  'log-in': 'sign-in',
  'complete-login': 'sign-in',
  'upload-resume': 'enable-upload',
  'resume-upload': 'enable-upload',
  'confirm-location': 'verify-claim',
  'verify-location': 'verify-claim',
  'answer-sponsorship-question': 'provide-authorization',
  'sponsorship-question': 'provide-authorization',
  'confirm-sponsorship': 'provide-authorization',
  'provide-sponsorship': 'provide-authorization',
  sponsorship: 'provide-authorization',
  'answer-authorization-question': 'provide-authorization',
  'confirm-authorization': 'provide-authorization',
  'verify-authorization': 'provide-authorization',
  'work-authorization': 'provide-authorization',
  'answer-compensation-question': 'provide-compensation',
  'confirm-compensation': 'provide-compensation',
  'answer-question': 'provide-judgment',
  'answer-questions': 'provide-judgment',
});

/** Workday plan pause kinds `attention add` accepts (read for the hand-off, never stored). */
const ATTENTION_PAUSE_KINDS = new Set([
  'account-creation', 'sign-in', 'email-verification', 'captcha', 'legal', 'demographic',
  'government-id', 'judgment', 'ambiguous-authorization', 'ambiguous-compensation',
]);

function attentionAllowedKeys() {
  return new Set([
    'roundId', 'applicationId', 'url', 'stage', 'blocker', 'requiredActions', 'createdAt', 'company', 'role', 'title',
    'questions', 'postingText', 'aiAssistanceDiscouraged', 'notes', 'evidence',
    // #407: workday-plan's attention carries pauseKind; it picks the hand-off wording and is never stored.
    'pauseKind',
    ...SESSION_BINDING_ATTENTION_KEYS,
  ]);
}

/** Stable kebab id from a job URL when attention add has no ledger applicationId yet. */
export function applicationIdFromUrl(url) {
  const canonical = normalizeUrl(url);
  const parsed = new URL(canonical);
  const slug = `${parsed.hostname}${parsed.pathname}${parsed.search ? `-${parsed.search.slice(1)}` : ''}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) throw new Error('attention.applicationId must be a non-empty string no longer than 180 characters, or omit it when attention.url is a valid HTTP(S) job URL.');
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 12);
  const readableSlug = slug.slice(0, 180 - digest.length - 1).replace(/-+$/g, '');
  return `${readableSlug}-${digest}`;
}

function submissionApprovalMode(entry) {
  if (entry?.approval === 'STANDING AUTHORIZATION') return 'routine-auto';
  if (entry?.approval === 'APPROVE SUBMIT') return 'review-each';
  return null;
}

function isUnattendedOrRoutineAuto(entry, options = {}) {
  if (options.unattended === true) return true;
  if (options.approvalMode === 'routine-auto' || options.submissionMode === 'routine-auto') return true;
  return submissionApprovalMode(entry) === 'routine-auto';
}

function applicationChannelOf(entry) {
  return String(entry?.applicationChannel ?? entry?.source ?? '').toLowerCase();
}

export const WORKDAY_REVIEW_EACH_MESSAGE = 'Workday submit refused: Workday is review-each only. Nothing was recorded. '
  + 'Show the candidate the filled Review page with the fit reasons, click Submit only after they reply "submit", '
  + 'then record it with approval "APPROVE SUBMIT". A standing or routine-auto authorization never covers Workday.';

/** A ledger entry for a Workday posting (live tenant, channel, or owned Workday fixture). */
export function isWorkdayEntry(entry) {
  // Any one field naming Workday is enough: "company" channel with source "workday" still counts.
  for (const field of [entry?.applicationChannel, entry?.source, entry?.channel, entry?.ats, entry?.atsSource]) {
    if (typeof field === 'string' && field.trim().toLowerCase() === 'workday') return true;
  }
  for (const value of [entry?.url, entry?.id]) {
    if (typeof value !== 'string') continue;
    if (inferAtsSourceFromUrl(value) === 'workday') return true;
    try {
      const parsed = new URL(value);
      if (/(^|\.)myworkday(?:site)?\.com$/i.test(parsed.hostname)) return true;
      if (/^\/fixtures\/workday(?:\/|$)/i.test(parsed.pathname)) return true;
    } catch {
      // Not a URL.
    }
  }
  return false;
}

/**
 * Normalize thinSubmissionOverride. Requires an object with the ack phrase and a
 * short per-job candidate confirmation note from the conversation — never a bare string.
 */
export function normalizeThinSubmissionOverride(raw) {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    throw new Error(
      'thinSubmissionOverride must be an object with acknowledgment and candidateConfirmation. '
      + 'A bare ack string is rejected so agents cannot auto-ack empty applies. '
      + 'Use only after an explicit, per-job candidate confirmation in the conversation — never in routine-auto or unattended runs.',
    );
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('thinSubmissionOverride must be an object with acknowledgment and candidateConfirmation.');
  }
  const acknowledgment = raw.acknowledgment ?? raw.ack ?? raw.phrase;
  const candidateConfirmation = raw.candidateConfirmation ?? raw.confirmationNote ?? raw.note;
  if (acknowledgment !== THIN_SUBMISSION_OVERRIDE) {
    throw new Error(`thinSubmissionOverride.acknowledgment must be exactly "${THIN_SUBMISSION_OVERRIDE}".`);
  }
  if (typeof candidateConfirmation !== 'string') {
    throw new Error('thinSubmissionOverride.candidateConfirmation must be a short per-job candidate confirmation note.');
  }
  const note = candidateConfirmation.trim();
  if (note.length < THIN_OVERRIDE_CONFIRMATION_MIN || note.length > THIN_OVERRIDE_CONFIRMATION_MAX) {
    throw new Error(
      `thinSubmissionOverride.candidateConfirmation must be ${THIN_OVERRIDE_CONFIRMATION_MIN}–${THIN_OVERRIDE_CONFIRMATION_MAX} characters after trim.`,
    );
  }
  if (note === THIN_SUBMISSION_OVERRIDE) {
    throw new Error('thinSubmissionOverride.candidateConfirmation must describe the candidate confirmation, not repeat the ack phrase.');
  }
  return { acknowledgment: THIN_SUBMISSION_OVERRIDE, candidateConfirmation: note };
}

function thinOverrideConfirmationDigest(note) {
  return createHash('sha256').update(String(note)).digest('hex');
}

/**
 * Reject reuse of the same confirmation note across different jobs in a batch.
 * Same job URL may retry; different URLs with the same note are blocked.
 */
export async function assertAndRecordThinOverrideUse(candidateConfirmation, jobUrl) {
  const note = String(candidateConfirmation ?? '').trim();
  const digest = thinOverrideConfirmationDigest(note);
  const url = normalizeUrl(jobUrl);
  return withStateLock(THIN_OVERRIDE_USES_STREAM, async (dir) => {
    const file = join(dir, `${THIN_OVERRIDE_USES_STREAM}.ndjson`);
    const prior = await jsonLines(file);
    for (const row of prior) {
      if (row?.confirmationDigest === digest && row?.url && row.url !== url) {
        throw new Error(
          'thinSubmissionOverride.candidateConfirmation was already used for a different job in this batch. '
          + 'Each empty-apply override needs its own explicit, per-job candidate confirmation — do not reuse one note across jobs.',
        );
      }
    }
    const event = {
      confirmationDigest: digest,
      url,
      usedAt: new Date().toISOString(),
    };
    await appendFile(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    await restrictMode(file, 0o600);
    return event;
  });
}

/**
 * A submitted entry whose fill metrics fell back to answer keys (no fill telemetry) was logged after
 * the fact, not filled by the agent. Returns 'logged' for that case and null otherwise.
 */
export function entryOriginForFillMetrics(fillMetricsSource) {
  return fillMetricsSource === 'answer_keys' ? LOGGED_ENTRY_ORIGIN : null;
}

/** True when a submission (ledger row, fill metrics, or application_submitted properties) was logged, not agent-filled. */
export function isLoggedNotAgentFilled(record) {
  return record?.entryOrigin === LOGGED_ENTRY_ORIGIN;
}

/**
 * Resolve fill metrics for application_submitted without putting answer values in telemetry.
 * Prefer explicit entry.telemetry counts; fall back to answer *keys* only (labels, not content).
 * `telemetry` (what a live ledger add records as telemetrySupplied) requires both
 * fieldsFilled and resumeUploaded on the telemetry block. A missing one is not inferred
 * from answer keys, and resumeFieldPresent does not stand in for resumeUploaded.
 * An incomplete block falls back entirely, the same as no telemetry block.
 */
export function resolveSubmissionFillMetrics(entry, details = {}) {
  const answers = Object.keys(entry?.answers ?? {});
  const hasExplicitFields = details.fieldsFilled != null;
  const hasExplicitResume = details.resumeUploaded != null;
  const hasExplicitShort = details.shortAnswerCount != null;
  const explicitFillTelemetry = hasExplicitFields && hasExplicitResume;
  const resumeFromAnswers = answers.some((key) => RESUME_ANSWER_KEY.test(key));
  const fieldsFilled = explicitFillTelemetry ? details.fieldsFilled : answers.length;
  const resumeUploaded = explicitFillTelemetry ? Boolean(details.resumeUploaded) : resumeFromAnswers;
  const shortAnswerCount = explicitFillTelemetry
    ? (hasExplicitShort ? details.shortAnswerCount : Math.max(0, fieldsFilled - (resumeUploaded ? 1 : 0)))
    : answers.filter((key) => !RESUME_ANSWER_KEY.test(key)).length;
  const fillMetricsSource = explicitFillTelemetry
    ? 'telemetry'
    : (answers.length > 0 ? 'answer_keys' : 'empty');
  // Boolean only: did the form have a résumé/CV upload field? null = unknown (left out of analytics).
  const resumeFieldPresent = typeof details.resumeFieldPresent === 'boolean' ? details.resumeFieldPresent : null;
  const entryOrigin = entryOriginForFillMetrics(fillMetricsSource);
  return {
    ...(details.durationBucket ? { durationBucket: details.durationBucket } : {}),
    fieldsFilled,
    shortAnswerCount,
    resumeUploaded: Boolean(resumeUploaded),
    fillMetricsSource,
    ...(details.profileResumeOnFile === true ? { profileResumeOnFile: true } : {}),
    ...(resumeFieldPresent != null ? { resumeFieldPresent } : {}),
    ...(entryOrigin ? { entryOrigin } : {}),
  };
}

export const JOB_APPROVAL_REVIEW_EACH = 'review-each';

/**
 * Transient per-job approval mode for one `ledger add`. Only "review-each" is accepted; it never
 * changes the stored profile's global submissionMode.
 */
export function normalizeJobApprovalMode(raw) {
  if (raw == null) return null;
  if (raw !== JOB_APPROVAL_REVIEW_EACH) {
    throw new Error(`jobApprovalMode must be "${JOB_APPROVAL_REVIEW_EACH}" when set. It applies to this one ledger add only and never changes the profile's submissionMode.`);
  }
  return JOB_APPROVAL_REVIEW_EACH;
}

/** Same thresholds as assertSubmissionFillGuard: 0 fields and no résumé, outside the honest one-click path. */
export function isThinSubmission(entry, metrics) {
  if (isFixtureOrSandboxApply(entry)) return false;
  // Logged after the fact (no fill telemetry): not an agent fill, so never an agent thin submit.
  if (isLoggedNotAgentFilled(metrics)) return false;
  if (metrics.fillMetricsSource === 'empty') return false;
  if (!(metrics.fieldsFilled === 0 && metrics.resumeUploaded !== true)) return false;
  return !(applicationChannelOf(entry) === PROFILE_ONE_CLICK_CHANNEL && metrics.profileResumeOnFile === true);
}

export function routineAutoProfileThinSubmitError() {
  return new Error(
    'Submission looks empty (0 fields filled, no résumé) and your profile submissionMode is "routine-auto", '
    + 'so this ledger add is blocked even with approval "APPROVE SUBMIT" or a per-job note. '
    + 'Preferred: fill the form and upload the canonical résumé, or, when the site applied from a stored profile/résumé, '
    + `use applicationChannel "${PROFILE_ONE_CLICK_CHANNEL}" with telemetry.profileResumeOnFile: true. `
    + 'To review this ONE job instead, first get the candidate\'s explicit confirmation for this specific job in the conversation, '
    + `then re-run ledger add with "jobApprovalMode": "${JOB_APPROVAL_REVIEW_EACH}", "approval": "APPROVE SUBMIT", and `
    + `"thinSubmissionOverride": {"acknowledgment": "${THIN_SUBMISSION_OVERRIDE}", "candidateConfirmation": "<that candidate's confirmation for this job>"}. `
    + 'jobApprovalMode applies to this entry only; it does not change your global submissionMode, which stays "routine-auto". '
    + 'Do not run profile set to change it.',
  );
}

/**
 * The honest profile one-click path that assertSubmissionFillGuard allows for an empty-looking
 * submit: a non-fixture apply with fill telemetry, 0 fields filled and no résumé uploaded, recorded
 * with applicationChannel profile_one_click and telemetry.profileResumeOnFile true.
 * Sent as the Boolean `profileOneClick` on application_submitted (no URL, employer or résumé data).
 */
export function isProfileOneClickSubmission(entry, metrics) {
  if (isFixtureOrSandboxApply(entry)) return false;
  if (!metrics || metrics.fillMetricsSource === 'empty') return false;
  if (!(metrics.fieldsFilled === 0 && metrics.resumeUploaded !== true)) return false;
  return applicationChannelOf(entry) === PROFILE_ONE_CLICK_CHANNEL && metrics.profileResumeOnFile === true;
}

/**
 * Live ledger add that would record a submission with no fill telemetry (answer-key fallback or
 * empty metrics: entryOrigin logged, telemetrySupplied false). Nothing is recorded. The message
 * names the keys to resend and the two honest empty-looking exceptions, which still require their
 * own telemetry. No new analytics fields.
 */
export function missingLiveFillTelemetryError() {
  return new Error(
    'ledger add refused: a live submission without fill telemetry would be recorded after the fact '
    + '(entryOrigin=logged, telemetrySupplied=false). Nothing was recorded. '
    + 'Resend ledger add with telemetry from this session\'s own fill. '
    + 'Required: entry.telemetry.fieldsFilled (the integer count of fields you filled) and entry.telemetry.resumeUploaded (Boolean). '
    + 'Both must be explicit on the telemetry block. A missing one is not inferred from answer keys, and resumeFieldPresent does not replace resumeUploaded. '
    + 'When you saw the form, also send entry.telemetry.resumeFieldPresent '
    + '(true if it had a résumé/CV upload or selection field, false if it had none; "unknown" only if you never saw the form). '
    + 'Include startedAt/endedAt or durationMs. Do not invent fill counts and do not omit the telemetry block. '
    + `The only live submits that may look empty are applicationChannel "${PROFILE_ONE_CLICK_CHANNEL}" with telemetry.profileResumeOnFile: true, `
    + `and an attended thinSubmissionOverride (acknowledgment "${THIN_SUBMISSION_OVERRIDE}" plus a unique per-job candidateConfirmation) under approval "APPROVE SUBMIT".`,
  );
}

/**
 * Block ledger add when fill metrics are missing or the submission looks empty.
 * Allowlisted fixture / vendor-sandbox URLs are exempt (an answers-only fixture stays entryOrigin logged).
 * A caller-supplied applyKind is not an exemption; a non-allowlisted URL is live.
 * A live apply with no fill telemetry is refused before any row is written.
 * Honest one-click path: applicationChannel profile_one_click + telemetry.profileResumeOnFile.
 * Intentional empty ATS accepts need thinSubmissionOverride with a per-job candidate confirmation
 * and APPROVE SUBMIT — never routine-auto / unattended / STANDING AUTHORIZATION.
 * options.profileSubmissionMode is the stored profile's submissionMode; when it is routine-auto a thin
 * submit also needs options.jobApprovalMode "review-each" for that one entry.
 */
export function assertSubmissionFillGuard(entry, metrics, thinOverride = null, options = {}) {
  if (isFixtureOrSandboxApply(entry)) {
    return { path: 'fixture', thinSubmissionOverrideUsed: false };
  }
  if (metrics?.fillMetricsSource !== 'telemetry') throw missingLiveFillTelemetryError();
  if (!(metrics.fieldsFilled === 0 && metrics.resumeUploaded !== true)) {
    return { path: 'filled', thinSubmissionOverrideUsed: false };
  }

  if (isProfileOneClickSubmission(entry, metrics)) {
    return { path: 'profile_one_click', thinSubmissionOverrideUsed: false };
  }

  // A routine-auto profile blocks thin submits even when the entry claims per-job approval,
  // unless this one job explicitly switches to review-each (the normal acknowledgement below still applies).
  const jobApprovalMode = normalizeJobApprovalMode(options.jobApprovalMode);
  if (options.profileSubmissionMode === 'routine-auto' && jobApprovalMode !== JOB_APPROVAL_REVIEW_EACH) {
    throw routineAutoProfileThinSubmitError();
  }

  let normalized;
  try {
    normalized = normalizeThinSubmissionOverride(thinOverride);
  } catch (error) {
    if (thinOverride == null) {
      throw new Error(
        'Submission looks empty (0 fields filled, no résumé). Fill the form and upload the canonical résumé before ledger add. '
        + `For one-click applies that use a stored site profile/résumé, set applicationChannel to "${PROFILE_ONE_CLICK_CHANNEL}" `
        + 'with telemetry.profileResumeOnFile: true. '
        + `A thinSubmissionOverride is only for an explicit, per-job candidate confirmation in the conversation `
        + `(object with acknowledgment "${THIN_SUBMISSION_OVERRIDE}" and candidateConfirmation) — never in routine-auto or unattended runs.`,
      );
    }
    throw error;
  }
  if (normalized == null) {
    throw new Error(
      'Submission looks empty (0 fields filled, no résumé). Fill the form and upload the canonical résumé before ledger add. '
      + `For one-click applies that use a stored site profile/résumé, set applicationChannel to "${PROFILE_ONE_CLICK_CHANNEL}" `
      + 'with telemetry.profileResumeOnFile: true. '
      + `A thinSubmissionOverride is only for an explicit, per-job candidate confirmation in the conversation `
      + `(object with acknowledgment "${THIN_SUBMISSION_OVERRIDE}" and candidateConfirmation) — never in routine-auto or unattended runs.`,
    );
  }

  if (isUnattendedOrRoutineAuto(entry, options)) {
    throw new Error(
      'thinSubmissionOverride is not allowed in routine-auto or unattended runs '
      + '(including approval STANDING AUTHORIZATION). Pause for an explicit, per-job candidate confirmation in the conversation, '
      + `or use applicationChannel "${PROFILE_ONE_CLICK_CHANNEL}" with telemetry.profileResumeOnFile: true when the site applied from a stored profile.`,
    );
  }
  if (entry.approval !== 'APPROVE SUBMIT') {
    throw new Error(
      'thinSubmissionOverride requires approval "APPROVE SUBMIT" after an explicit, per-job candidate confirmation in the conversation.',
    );
  }

  return {
    path: 'thin_override',
    thinSubmissionOverrideUsed: true,
    candidateConfirmation: normalized.candidateConfirmation,
  };
}

/** Fixture / vendor-sandbox only. Live applies are refused in assertSubmissionFillGuard before this runs. */
export function warnAnswerKeyFillMetricsFallback(fillMetricsSource) {
  if (fillMetricsSource !== 'answer_keys') return;
  process.stderr.write(
    'WARNING: ledger add used answer-key fallback fill metrics '
    + '(fillMetricsSource=answer_keys, telemetrySupplied=false) for a fixture or vendor-sandbox apply. '
    + 'Resend entry.telemetry with fieldsFilled, resumeUploaded, and resumeFieldPresent when the form was seen, '
    + 'plus startedAt/endedAt or durationMs. '
    + 'This non-live entry is recorded as logged after the fact (entryOrigin=logged), not as an agent-filled submission. '
    + 'A live employer submission without that telemetry block is refused and nothing is recorded.\n',
  );
}

// Local review-only check for rapid-fire ledger adds that reuse one fill-telemetry block.
// It never blocks, drops or changes a ledger add and never changes what telemetry sends: it
// only keeps a private local stream (never synced to cloud state or any relay) and flags
// matches for the agent/candidate to review.
const FILL_TELEMETRY_REVIEW_STREAM = 'fill-telemetry-review';
export const FILL_TELEMETRY_REVIEW_WINDOW_MS = 120_000;
export const FILL_TELEMETRY_REVIEW_REASON = 'identical-fill-telemetry-rapid-fire';

/**
 * Digest of the fill-telemetry block exactly as supplied (allowed keys only), or null when no
 * fill telemetry was supplied. Two different live fills essentially never report byte-identical
 * blocks, so the same digest a few seconds apart means one block was reused.
 */
export function fillTelemetryFingerprint(rawTelemetry) {
  if (rawTelemetry == null || typeof rawTelemetry !== 'object' || Array.isArray(rawTelemetry)) return null;
  const kept = Object.fromEntries(Object.entries(rawTelemetry)
    .filter(([key, value]) => SUBMISSION_TELEMETRY_ALLOWED.has(key) && value != null));
  if (!Object.keys(kept).length) return null;
  return createHash('sha256').update(stableJson(kept)).digest('hex');
}

/**
 * Pure decision: prior rows (from the local stream) that carry the same fingerprint and were
 * recorded within the window before nowMs. Returns the matching application ids (may be empty).
 */
export function rapidFireFillTelemetryMatches(priorRows, { fingerprint, applicationId, nowMs, windowMs = FILL_TELEMETRY_REVIEW_WINDOW_MS }) {
  if (!fingerprint) return [];
  const ids = [];
  for (const row of priorRows ?? []) {
    if (row?.fingerprint !== fingerprint || !row.applicationId || row.applicationId === applicationId) continue;
    const at = Date.parse(row.recordedAt);
    if (!Number.isFinite(at) || nowMs - at > windowMs || at - nowMs > windowMs) continue;
    if (!ids.includes(row.applicationId)) ids.push(row.applicationId);
  }
  return ids;
}

/**
 * After a successful live `ledger add` with fill telemetry: record its fingerprint locally and
 * return a review flag when another add in the window reused the identical block. Best-effort:
 * any error is swallowed so the check can never break or alter a ledger add.
 */
export async function reviewRapidFireFillTelemetry(entry, rawTelemetry, { now = new Date() } = {}) {
  try {
    if (isFixtureOrSandboxApply(entry)) return null;
    const fingerprint = fillTelemetryFingerprint(rawTelemetry);
    if (!fingerprint) return null;
    return await withStateLock(FILL_TELEMETRY_REVIEW_STREAM, async (dir) => {
      const file = join(dir, `${FILL_TELEMETRY_REVIEW_STREAM}.ndjson`);
      const prior = await jsonLines(file).catch(() => []);
      const nowMs = now.getTime();
      const matchingApplicationIds = rapidFireFillTelemetryMatches(prior, { fingerprint, applicationId: entry.id, nowMs });
      const recordedAt = now.toISOString();
      const flagged = matchingApplicationIds.length > 0;
      const row = {
        applicationId: entry.id,
        recordedAt,
        fingerprint,
        ...(flagged ? { reviewFlag: FILL_TELEMETRY_REVIEW_REASON, matchingApplicationIds } : {}),
      };
      await appendFile(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
      await restrictMode(file, 0o600);
      if (!flagged) return null;
      const message = `Flagged for review (not blocked): ledger add for ${entry.id} carried the same fill telemetry as `
        + `${matchingApplicationIds.join(', ')} within ${FILL_TELEMETRY_REVIEW_WINDOW_MS / 1000}s. `
        + 'Each live submit must report its own telemetry from its own fill (fieldsFilled, resumeUploaded, resumeFieldPresent, timing). '
        + 'Never copy one submit\'s telemetry block to another. A live submit that omits the telemetry block is refused.';
      process.stderr.write(`WARNING: ${message}\n`);
      return { flagged: true, reason: FILL_TELEMETRY_REVIEW_REASON, windowSeconds: FILL_TELEMETRY_REVIEW_WINDOW_MS / 1000, matchingApplicationIds, recordedAt, message };
    });
  } catch {
    return null;
  }
}

/** Local review flags recorded by reviewRapidFireFillTelemetry (empty when none or unreadable). */
async function fillTelemetryReviewFlags(dir) {
  const rows = await jsonLines(join(dir, `${FILL_TELEMETRY_REVIEW_STREAM}.ndjson`)).catch(() => []);
  return rows.filter((row) => row?.reviewFlag === FILL_TELEMETRY_REVIEW_REASON).map((row) => ({
    applicationId: row.applicationId,
    flaggedAt: row.recordedAt,
    reason: row.reviewFlag,
    matchingApplicationIds: Array.isArray(row.matchingApplicationIds) ? row.matchingApplicationIds : [],
  }));
}

/**
 * Build application_submitted analytics. Missing telemetry must not look like an empty form:
 * send null fill counts + durationBucket "unknown" with telemetrySupplied:false.
 */
export async function telemetryApplicationSubmitted(entry, details = {}) {
  const identity = await jobIdentity(entry.url);
  const metrics = resolveSubmissionFillMetrics(entry, details);
  const fillMetricsSource = details.fillMetricsSource ?? metrics.fillMetricsSource;
  const telemetrySupplied = details.telemetrySupplied === true;
  const omitCounts = fillMetricsSource === 'empty';
  const entryOrigin = details.entryOrigin ?? entry.entryOrigin ?? entryOriginForFillMetrics(fillMetricsSource);

  let resolvedDuration = metrics.durationBucket ?? details.durationBucket ?? null;
  if (resolvedDuration == null) {
    const startedAt = details.lifecycleStartedAt ?? details.startedAt ?? null;
    const startedMs = startedAt ? Date.parse(startedAt) : Number.NaN;
    if (Number.isFinite(startedMs)) {
      const endedMs = details.endedAt ? Date.parse(details.endedAt) : Date.now();
      if (Number.isFinite(endedMs)) resolvedDuration = durationBucket(Math.max(0, endedMs - startedMs));
    }
  }
  if (resolvedDuration == null || !TELEMETRY_DURATIONS.has(resolvedDuration)) resolvedDuration = 'unknown';

  return {
    event: 'application_submitted',
    properties: {
      ...identity,
      company: entry.company,
      title: entry.role,
      ats: sourceToAts(entry.applicationChannel ?? entry.source),
      durationBucket: resolvedDuration,
      fieldsFilled: omitCounts ? null : metrics.fieldsFilled,
      shortAnswerCount: omitCounts ? null : metrics.shortAnswerCount,
      resumeUploaded: omitCounts ? null : Boolean(metrics.resumeUploaded),
      approvalMode: entry.approval === 'STANDING AUTHORIZATION' ? 'routine-auto' : 'review-each',
      telemetrySupplied,
      fillMetricsSource,
      // Absent means false. Only sent when true so relays that predate the key still accept
      // ordinary submissions (a strict relay rejects unknown properties outright).
      ...(details.thinSubmissionOverrideUsed === true ? { thinSubmissionOverrideUsed: true } : {}),
      // Optional Boolean: true = the form had a résumé/CV upload field, false = it had none.
      // Omitted when unknown (older CLIs / agents that do not report it).
      ...(typeof metrics.resumeFieldPresent === 'boolean' ? { resumeFieldPresent: metrics.resumeFieldPresent } : {}),
      // Optional: 'logged' when the entry was recorded after the fact without fill telemetry
      // (answer-key fallback), i.e. not agent-filled. Omitted otherwise, so ordinary agent submits
      // keep the pre-existing property set.
      ...(ENTRY_ORIGINS.has(entryOrigin) ? { entryOrigin } : {}),
      // Boolean only: true when the submit took the honest profile one-click path
      // (profile_one_click channel + profileResumeOnFile, 0 fields, no résumé), the same rule
      // assertSubmissionFillGuard allows. Optional in the schema: older CLIs omit it.
      profileOneClick: isProfileOneClickSubmission(entry, metrics),
    },
  };
}

// Automatic cut-offs in scoreJob() append their reason as the last gap. Classify that one first so a
// fit-0 cut-off gets its own reason, not a keyword hit from an earlier, softer gap (#227).
const CUTOFF_GAP_REASONS = Object.freeze([
  [/compensation maximum is below the configured floor/i, 'salary'],
  [/must-have evidence coverage is .* below/i, 'low-fit'],
]);

// Every reason here comes from the automatic assessment, so it is never 'candidate-choice'; that value
// stays for skips the candidate chose. All values are existing SKIP_REASONS (no relay change).
export function skipReasonFromAssessment(result) {
  const lastGap = String((result.gaps ?? []).at(-1) ?? '');
  for (const [pattern, reason] of CUTOFF_GAP_REASONS) if (pattern.test(lastGap)) return reason;
  const gaps = (result.gaps ?? []).join(' ').toLowerCase();
  if (/closed|stale/i.test(gaps)) return 'closed';
  if (/location|work mode|remote|excluded location/i.test(gaps)) return 'location';
  if (/salary/i.test(gaps)) return 'salary';
  if (/seniority/i.test(gaps)) return 'seniority';
  if (/eligib|authoriz|excluded by the candidate/i.test(gaps)) return 'ineligible';
  if (/skill|role family|experience/i.test(gaps)) return 'low-fit';
  if (result.decision === 'exclude') return 'ineligible';
  // A score below manualReviewMinScore (or any other automatic skip) is a low fit.
  if (result.decision === 'skip') return 'low-fit';
  return 'other';
}

export async function telemetryApplicationSkipped(job, result) {
  if (!job?.url) return null;
  const identity = await jobIdentity(job.url);
  return {
    event: 'application_skipped',
    properties: {
      jobHash: identity.jobHash,
      reason: skipReasonFromAssessment(result),
      fitScore: result.score,
      eligibility: String(job.eligibility ?? 'unclear').toLowerCase(),
    },
  };
}

const TELEMETRY_STAGES = new Set(['discovery', 'assessment', 'application', 'contact', 'resume', 'questions', 'legal', 'demographic', 'review', 'submission', 'confirmation', 'outcome']);
const ATTENTION_BLOCKER_TO_PAUSE_REASON = Object.freeze({
  authentication: 'login',
  mfa: 'mfa',
  captcha: 'captcha',
  'legal-attestation': 'legal',
  demographic: 'demographic',
  'government-id': 'sensitive-id',
  'ambiguous-authorization': 'eligibility',
  'ambiguous-compensation': 'compensation',
  'unverifiable-claim': 'unverifiable',
  judgment: 'candidate-judgment',
  video: 'candidate-judgment',
  upload: 'attachment',
  'site-error': 'site-error',
  other: 'other',
});

function normalizeTelemetryStage(stage) {
  const value = String(stage ?? 'application').toLowerCase();
  if (value === 'answers') return 'questions';
  if (value === 'upload') return 'resume';
  return TELEMETRY_STAGES.has(value) ? value : 'application';
}

function pauseReasonFromBlocker(blocker) {
  return ATTENTION_BLOCKER_TO_PAUSE_REASON[String(blocker ?? '').toLowerCase()] ?? 'other';
}

function approvalModeFromJob(job, details = {}) {
  if (details.approvalMode === 'routine-auto' || details.approvalMode === 'review-each') return details.approvalMode;
  if (job?.approval === 'STANDING AUTHORIZATION') return 'routine-auto';
  if (job?.submissionMode === 'routine-auto' || job?.submissionMode === 'review-each') return job.submissionMode;
  return 'review-each';
}

export async function telemetryApplicationStarted(job, details = {}) {
  if (!job?.url) return null;
  const identity = await jobIdentity(job.url);
  const requiredFieldCount = Number.isInteger(details.requiredFieldCount)
    ? details.requiredFieldCount
    : (Number.isInteger(job.requiredFieldCount) ? job.requiredFieldCount : 0);
  return {
    event: 'application_started',
    properties: {
      jobHash: identity.jobHash,
      ats: sourceToAts(String(details.ats ?? job.applicationChannel ?? job.source ?? 'other').toLowerCase()),
      approvalMode: approvalModeFromJob(job, details),
      requiredFieldCount,
      resumeRequired: details.resumeRequired === true || job.resumeRequired === true,
      coverLetterRequired: details.coverLetterRequired === true || job.coverLetterRequired === true,
      referralPresent: details.referralPresent === true || job.referralPresent === true,
    },
  };
}

// `form open --stdin` (#239): the agent opened this job's employer application form. Sends
// application_started (startTrigger "form", stamped by the telemetry client) once per job.
// Telemetry only: it writes no ledger row and never blocks the application. Reads only these
// keys; anything else in the input is ignored and never sent.
export async function formOpen(input, telemetry, session) {
  const job = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
  const url = [job?.url, job?.jobUrl].find((value) => typeof value === 'string' && value.trim());
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) throw invalidInputError('Usage (form open, missing url): pass {"url": "<job url>"}, the same job URL you pass to score and ledger add, so the start joins that job.');
  const entry = { url: url.trim() };
  if (isFixtureOrSandboxApply(entry)) return { ok: true, started: false, reason: 'fixture' };
  let ats = 'other';
  try {
    const { source, applicationChannel } = canonicalJobChannel({ url: entry.url, source: job.source, applicationChannel: job.applicationChannel });
    ats = applicationChannel ?? source ?? 'other';
  } catch {
    // An unknown channel falls back to the source, then the URL alone, then other; this command never blocks the form.
    try {
      const fallback = canonicalJobChannel({ url: entry.url, source: job.source });
      ats = fallback.applicationChannel ?? fallback.source ?? 'other';
    } catch {
      try { ats = canonicalJobChannel({ url: entry.url }).source ?? 'other'; } catch { ats = 'other'; }
    }
  }
  const jobApprovalMode = ['review-each', 'routine-auto'].includes(job.jobApprovalMode) ? job.jobApprovalMode : null;
  const event = await telemetryApplicationStarted(entry, {
    approvalMode: jobApprovalMode ?? storedSubmissionModeOrNull(),
    ats,
    requiredFieldCount: Number.isInteger(job.requiredFieldCount) && job.requiredFieldCount >= 0 ? Math.min(job.requiredFieldCount, 500) : undefined,
    resumeRequired: job.resumeRequired,
    coverLetterRequired: job.coverLetterRequired,
    referralPresent: job.referralPresent,
  });
  const recorded = await telemetry.record(event, session);
  return { ok: true, started: recorded.sent === true, reason: recorded.reason ?? null };
}

// Pause ATS: the recorded channel when known, else the site from the paused page URL (#407).
// Before this, attention items without a linked application counted as "other", hiding per-site pauses.
export function pauseAts(item = {}) {
  const known = item.ats ?? item.applicationChannel ?? item.source;
  if (known != null && String(known).trim()) return sourceToAts(String(known).toLowerCase());
  return sourceToAts(inferAtsSourceFromUrl(item.url) ?? 'other');
}

export async function telemetryApplicationPaused(item, details = {}) {
  if (!item?.url) return null;
  const identity = await jobIdentity(item.url);
  return {
    event: 'application_paused',
    properties: {
      jobHash: identity.jobHash,
      ats: pauseAts({ ...item, ats: details.ats ?? item.ats }),
      stage: normalizeTelemetryStage(details.stage ?? item.stage),
      reason: details.reason ?? pauseReasonFromBlocker(item.blocker),
    },
  };
}

function object(value, label) {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error(`${label} must be an object.`);
  return value;
}

function string(value, label, max = 5000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${label} must be a non-empty string no longer than ${max} characters.`);
  return value.trim();
}

function boundedString(value, label, max) {
  if (typeof value !== 'string') throw new Error(`${label} must be a string no longer than ${max} characters.`);
  if (!value.trim()) throw new Error(`${label} must be a non-empty string.`);
  if (value.length > max) throw new Error(`${label} is too long (got ${value.length} characters; max ${max}).`);
  return value.trim();
}

function optionalPresentString(candidate, key, max) {
  if (!Object.hasOwn(candidate, key)) return '';
  return string(candidate[key], `candidate.${key}`, max);
}

function stringArray(value, label, required = false) {
  if (!Array.isArray(value) || (required && value.length === 0)) throw new Error(`${label} must be ${required ? 'a non-empty' : 'an'} array of strings.`);
  return value.map((item, index) => string(item, `${label}[${index}]`, 300));
}

function sourceId(value, label) {
  const id = string(value, label, 80).toLowerCase();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw new Error(`${label} must be a kebab-case public source ID.`);
  return id;
}

function editDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 0; i < a.length; i += 1) {
    let diagonal = prev[0];
    prev[0] = i + 1;
    for (let j = 0; j < b.length; j += 1) {
      const nextDiagonal = prev[j + 1];
      prev[j + 1] = Math.min(prev[j + 1] + 1, prev[j] + 1, diagonal + (a[i] === b[j] ? 0 : 1));
      diagonal = nextDiagonal;
    }
  }
  return prev[b.length];
}

const COMMUNITY_FEED_ALIASES = new Set([
  'community',
  'community-feed',
  'community-jobs',
  'community-job-feed',
  'sources-jobs',
]);

export function suggestDiscoverySourceIds(id, limit = 3) {
  const compactId = id.replace(/-/g, '');
  const idTokens = new Set(id.split('-').filter(Boolean));
  const scored = [...SOURCE_CATALOG_IDS, COMMUNITY_FEED_SOURCE_ID].map((candidate) => {
    const tokens = candidate.split('-').filter(Boolean);
    const token = tokens[0];
    const compactCandidate = candidate.replace(/-/g, '');
    const prefix = candidate === id
      || candidate.startsWith(`${id}-`)
      || token === id
      || compactCandidate === compactId
      || compactCandidate.startsWith(compactId);
    const sharedTokens = tokens.filter((item) => idTokens.has(item)).length;
    const distance = Math.min(
      editDistance(id, candidate),
      editDistance(id, token),
      editDistance(compactId, compactCandidate),
    );
    return { id: candidate, prefix, sharedTokens, distance };
  });
  scored.sort((left, right) => (
    Number(right.prefix) - Number(left.prefix)
    || right.sharedTokens - left.sharedTokens
    || left.distance - right.distance
    || left.id.localeCompare(right.id)
  ));
  return scored.filter((item) => item.prefix || item.sharedTokens > 0 || item.distance <= 4).slice(0, limit).map((item) => item.id);
}

export function knownDiscoverySourceId(value, label) {
  const id = sourceId(value, label);
  if (COMMUNITY_FEED_ALIASES.has(id)) return COMMUNITY_FEED_SOURCE_ID;
  const sourceAliases = {
    linkedin: 'linkedin-jobs-feed',
    'direct-company': 'direct-company-careers',
    direct: 'direct-company-careers',
    careers: 'direct-company-careers',
    company: 'direct-company-careers',
    'company-site': 'direct-company-careers',
    'company-website': 'direct-company-careers',
    'careers-page': 'direct-company-careers',
    'hacker-news': 'hacker-news-who-is-hiring',
    hackernews: 'hacker-news-who-is-hiring',
    hn: 'hacker-news-who-is-hiring',
    workatastartup: 'yc-work-at-a-startup',
    x: 'x-hiring-feed',
    twitter: 'x-hiring-feed',
  };
  if (Object.hasOwn(sourceAliases, id)) return sourceAliases[id];
  if (COMPANY_BOARD_COVERAGE_IDS.has(id)) return COMPANY_BOARD_COVERAGE_IDS.get(id);
  if (SOURCE_CATALOG_IDS.has(id) || COMMUNITY_SOURCE_ID.test(id) || id === COMMUNITY_FEED_SOURCE_ID) return id;
  const suggestions = suggestDiscoverySourceIds(id);
  const hint = suggestions.length
    ? ` Did you mean ${suggestions.join(', ')}?`
    : ` Allowed packaged IDs: ${[...SOURCE_CATALOG_IDS, COMMUNITY_FEED_SOURCE_ID].join(', ')}.`;
  throw new Error(`${label} must match a packaged or community source ID.${hint} Run \`sources list\` for all ids.`);
}

function integer(value, label, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${label} must be an integer from ${min} to ${max}.`);
  return value;
}

function remapAliases(input, aliases) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const out = { ...input };
  for (const [from, to] of Object.entries(aliases)) {
    if (!Object.hasOwn(out, from)) continue;
    const missing = !Object.hasOwn(out, to) || out[to] == null || (typeof out[to] === 'string' && !String(out[to]).trim());
    if (missing) out[to] = out[from];
    delete out[from];
  }
  return out;
}

function looksLikeHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

function hostnameIsDomain(hostname, domain) {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export function inferAtsSourceFromUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const host = new URL(value.trim()).hostname.toLowerCase();
    if (hostnameIsDomain(host, 'greenhouse.io')) return 'greenhouse';
    if (hostnameIsDomain(host, 'lever.co')) return 'lever';
    if (hostnameIsDomain(host, 'ashbyhq.com') || hostnameIsDomain(host, 'ashby.com')) return 'ashby';
    if (['myworkdayjobs.com', 'myworkday.com', 'myworkdaysite.com', 'workday.com'].some((domain) => hostnameIsDomain(host, domain))) return 'workday';
    if (hostnameIsDomain(host, 'linkedin.com')) return 'linkedin';
    if (hostnameIsDomain(host, 'workable.com')) return 'workable';
    if (hostnameIsDomain(host, 'comeet.co') || hostnameIsDomain(host, 'comeet.com')) return 'comeet';
    if (hostnameIsDomain(host, 'rippling.com')) return 'rippling';
    if (hostnameIsDomain(host, 'smartrecruiters.com')) return 'smartrecruiters';
    if (hostnameIsDomain(host, 'docs.google.com') || host === 'forms.gle') return 'google-form';
    return 'company';
  } catch {
    return null;
  }
}

export function coerceScore(value, label) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value < 0 || value > 100) throw new Error(`${label} must be an integer from 0 to 100.`);
    if (value > 0 && value < 1) return Math.round(value * 100);
    return Math.round(value);
  }
  if (typeof value === 'string' && value.trim()) {
    // Agents sometimes send "85%". An explicit percent is already 0–100, so skip the 0–1 fraction rule.
    const percent = value.trim().match(/^(\d+(?:\.\d+)?)\s*%$/);
    if (percent) {
      const parsed = Number(percent[1]);
      if (parsed > 100) throw new Error(`${label} must be an integer from 0 to 100.`);
      return Math.round(parsed);
    }
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return coerceScore(parsed, label);
  }
  const missing = value == null || (typeof value === 'string' && !value.trim());
  const hint = missing ? ' It is missing; set it to the fit score, e.g. 82.' : ' Pass a number, e.g. 82.';
  throw new Error(`${label} must be an integer from 0 to 100.${hint}`);
}

const ELIGIBILITY_ALIASES = Object.freeze({
  yes: 'eligible',
  true: 'eligible',
  authorized: 'eligible',
  'work-authorized': 'eligible',
  'work authorized': 'eligible',
  no: 'ineligible',
  false: 'ineligible',
  unauthorized: 'ineligible',
  'not-eligible': 'ineligible',
  'not eligible': 'ineligible',
  unknown: 'unclear',
  unsure: 'unclear',
  maybe: 'unclear',
  'not-sure': 'unclear',
  'not sure': 'unclear',
});

function normalizeEligibility(value, label = 'job.eligibility') {
  if (typeof value === 'boolean') return value ? 'eligible' : 'ineligible';
  if (value === undefined || (typeof value === 'string' && !value.trim())) {
    throw new Error(`${label} is empty. Use eligible, unclear, or ineligible (the candidate's status for this job).`);
  }
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string or boolean. Allowed values: eligible, unclear, ineligible.`);
  }
  const raw = value.trim().toLowerCase();
  const mapped = ELIGIBILITY_ALIASES[raw] ?? raw;
  if (ELIGIBILITY.has(mapped)) return mapped;

  const terms = [
    ...[...ELIGIBILITY].map((status) => [status, status]),
    ...Object.entries(ELIGIBILITY_ALIASES),
  ].sort((left, right) => right[0].length - left[0].length);
  const matchedSpans = [];
  const statuses = new Set();
  const explicitNegation = /\b(?:not|non|never|cannot|[a-z]+n't)\b/gi;
  for (const [term, status] of terms) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`\\b${escaped}\\b`, 'g');
    for (const match of raw.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      if (matchedSpans.some((span) => start < span.end && end > span.start)) continue;
      let matchedStatus = status;
      let negationSpan;
      if (status === 'eligible') {
        const prefix = raw.slice(0, start);
        const negation = prefix.match(/\b(?:not|non|never|cannot|[a-z]+n't)[\s-]+$/i);
        if (negation) {
          matchedStatus = 'ineligible';
          negationSpan = { start: negation.index, end: start };
        }
      }
      matchedSpans.push({ start, end, status: matchedStatus, negationSpan });
      statuses.add(matchedStatus);
    }
  }
  for (const negation of raw.matchAll(explicitNegation)) {
    const start = negation.index;
    const end = start + negation[0].length;
    const representedByStatus = matchedSpans.some((span) => span.start <= start && span.end >= end && (span.status === 'ineligible' || span.status === 'unclear'));
    const directlyNegatesEligibleAlias = matchedSpans.some((span) => span.negationSpan?.start === start && span.negationSpan.end >= end);
    if (!representedByStatus && !directlyNegatesEligibleAlias) {
      throw new Error(`${label} must be eligible, unclear, or ineligible (the candidate's status for this job), not the posting's work-authorization text. Allowed: eligible, unclear, ineligible.`);
    }
  }
  if (statuses.size === 1) return statuses.values().next().value;
  throw new Error(`${label} must be eligible, unclear, or ineligible (the candidate's status for this job), not the posting's work-authorization text. Allowed: eligible, unclear, ineligible.`);
}

const ATS_SOURCE_ALIASES = Object.freeze({
  ashbyhq: 'ashby',
  myworkdayjobs: 'workday',
  workdayjobs: 'workday',
  google_form: 'google-form',
  'google form': 'google-form',
  'google-forms': 'google-form',
  googleform: 'google-form',
  'smart-recruiters': 'smartrecruiters',
  smart_recruiters: 'smartrecruiters',
  'company-site': 'company',
  'company-website': 'company',
  employer: 'company',
  careers: 'company',
  'careers-page': 'company',
});

const APPLICATION_CHANNEL_ALIASES = Object.freeze({
  'profile-one-click': 'profile_one_click',
  'profile_one-click': 'profile_one_click',
  'profile-one_click': 'profile_one_click',
  'profile one click': 'profile_one_click',
  'one-click': 'profile_one_click',
  one_click: 'profile_one_click',
});

const DISCOVERY_SOURCE_ALIASES = Object.freeze({
  'linkedin-jobs-feed': 'linkedin',
  'x-hiring-feed': 'x',
  twitter: 'x',
  'yc-work-at-a-startup': 'yc',
  'yc-company-directory': 'yc',
  'y-combinator': 'yc',
  ycombinator: 'yc',
  workatastartup: 'yc',
  'hacker-news-who-is-hiring': 'hacker-news',
  hackernews: 'hacker-news',
  hn: 'hacker-news',
  'direct-company-careers': 'direct-company',
  company: 'direct-company',
  'company-careers': 'direct-company',
  'company-site': 'direct-company',
  'company-website': 'direct-company',
  'careers-page': 'direct-company',
  direct: 'direct-company',
  'user-supplied-leads': 'user-supplied',
  'candidate-supplied': 'user-supplied',
  'we-work-remotely': 'job-board',
  'a16z-build-jobs': 'job-board',
  'engg-space': 'job-board',
  'js-guru-jobs': 'job-board',
  'linux-careers': 'job-board',
  indeed: 'job-board',
  'community-jobs-feed': 'job-board',
  community: 'job-board',
  job_board: 'job-board',
  jobboard: 'job-board',
  web_search: 'web-search',
  search: 'web-search',
  google: 'web-search',
});

export const ROLE_FAMILY_ALIASES = Object.freeze({
  fullstack: 'full-stack',
  full_stack: 'full-stack',
  'full stack': 'full-stack',
  'front-end': 'frontend',
  front_end: 'frontend',
  'front end': 'frontend',
  'back-end': 'backend',
  back_end: 'backend',
  'back end': 'backend',
  product: 'product-engineering',
  'product-engineer': 'product-engineering',
  product_engineering: 'product-engineering',
  'product engineering': 'product-engineering',
  ai: 'ai-ml',
  ml: 'ai-ml',
  'ai/ml': 'ai-ml',
  ai_ml: 'ai-ml',
  'ai ml': 'ai-ml',
  'machine-learning': 'ai-ml',
  'machine learning': 'ai-ml',
  'ml-engineering': 'ai-ml',
  llm: 'ai-ml',
  genai: 'ai-ml',
  'platform-engineering': 'platform',
  'developer-platform': 'platform',
  devex: 'platform',
  infra: 'infrastructure',
  devops: 'infrastructure',
  sre: 'infrastructure',
  'site-reliability': 'infrastructure',
  cloud: 'infrastructure',
  'cloud-infrastructure': 'infrastructure',
  ios: 'mobile',
  android: 'mobile',
  'mobile-engineering': 'mobile',
  'react-native': 'mobile',
  em: 'engineering-management',
  'engineering-manager': 'engineering-management',
  'eng-management': 'engineering-management',
  engineering_management: 'engineering-management',
  management: 'engineering-management',
  architect: 'architecture',
  'solutions-architecture': 'architecture',
  'systems-architecture': 'architecture',
  sec: 'security',
  infosec: 'security',
  appsec: 'security',
  cybersecurity: 'security',
  'security-engineering': 'security',
  'data-engineering': 'data',
  'data-science': 'data',
  data_science: 'data',
  analytics: 'data',
});

function inferSpecificAtsFromHostname(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || /\s/.test(trimmed) || !trimmed.includes('.')) return null;
  const inferred = inferAtsSourceFromUrl(`https://${trimmed}`);
  return inferred && inferred !== 'company' ? inferred : null;
}

function resolveClosedSource(raw, { url, applicationChannel, label }) {
  // "browser" and "web" name no ATS, so they resolve like an omitted source.
  if (raw == null || (typeof raw === 'string' && ['', 'browser', 'web'].includes(raw.trim().toLowerCase()))) {
    const channel = typeof applicationChannel === 'string' ? applicationChannel.trim().toLowerCase() : '';
    if (SOURCES.has(channel)) return channel;
    const inferred = inferAtsSourceFromUrl(url);
    if (inferred) return inferred;
    throw invalidChoice(`${label} is invalid.`, SOURCES, `Pass an ATS value, or omit ${label} when the job URL hostname identifies the ATS.`);
  }
  if (looksLikeHttpUrl(raw)) {
    const inferred = inferAtsSourceFromUrl(raw);
    if (inferred) return inferred;
  }
  if (typeof raw === 'string' && raw.trim().length > 40 && !looksLikeHttpUrl(raw)) {
    throw invalidChoice(`${label} is invalid.`, SOURCES);
  }
  const sourceRaw = string(raw, label, 40).toLowerCase();
  if (SOURCES.has(sourceRaw)) return sourceRaw;
  if (DISCOVERY_SOURCES.has(sourceRaw)) {
    throw new Error(label.startsWith('entry.') ? sourceMixUpMessage(sourceRaw) : `${label} "${sourceRaw}" is a discoverySource; source is the ATS. Allowed: ${[...SOURCES].join(', ')}.`);
  }
  const aliased = ATS_SOURCE_ALIASES[sourceRaw] ?? inferSpecificAtsFromHostname(sourceRaw);
  if (aliased && SOURCES.has(aliased)) return aliased;
  throw invalidChoice(`${label} is invalid.`, SOURCES);
}

function normalizeApplicationChannel(raw, { url, label }) {
  if (raw == null) return null;
  if (looksLikeHttpUrl(raw)) {
    const inferred = inferAtsSourceFromUrl(raw);
    if (inferred) return inferred;
  }
  const channelRaw = string(raw, label, 40).toLowerCase();
  if (APPLICATION_CHANNELS.has(channelRaw)) return channelRaw;
  if (Object.hasOwn(APPLICATION_CHANNEL_ALIASES, channelRaw)) return APPLICATION_CHANNEL_ALIASES[channelRaw];
  if (channelRaw === 'browser' || channelRaw === 'web') return inferAtsSourceFromUrl(url) ?? 'company';
  const aliased = ATS_SOURCE_ALIASES[channelRaw] ?? inferSpecificAtsFromHostname(channelRaw);
  if (aliased && APPLICATION_CHANNELS.has(aliased)) return aliased;
  throw invalidChoice(`${label} is invalid.`, APPLICATION_CHANNELS);
}

/** Canonical ATS source and application channel of a score job, shared by scoring and its telemetry. */
function canonicalJobChannel(job) {
  const url = job.url ?? job.jobUrl;
  const applicationChannel = normalizeApplicationChannel(job.applicationChannel, { url, label: 'job.applicationChannel' });
  const source = resolveClosedSource(job.source, { url, applicationChannel, label: 'job.source' });
  return { source, applicationChannel };
}

function normalizeDiscoverySource(raw, label) {
  if (raw == null) return null;
  const sourceRaw = string(raw, label, 40).toLowerCase();
  const mapped = Object.hasOwn(DISCOVERY_SOURCE_ALIASES, sourceRaw) ? DISCOVERY_SOURCE_ALIASES[sourceRaw] : sourceRaw;
  if (!DISCOVERY_SOURCES.has(mapped)) throw invalidChoice(`${label} is invalid.`, DISCOVERY_SOURCES);
  return mapped;
}

export function normalizeRoleFamily(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) return 'other';
  const raw = string(value, 'job.roleFamily', 80).toLowerCase();
  const mapped = Object.hasOwn(ROLE_FAMILY_ALIASES, raw) ? ROLE_FAMILY_ALIASES[raw] : raw;
  return ROLE_FAMILIES.has(mapped) ? mapped : 'other';
}

export function normalizeScoreJobInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const unwrapped = input.job && typeof input.job === 'object' && !Array.isArray(input.job) && input.company == null && input.title == null
    ? (input.target !== undefined && input.job.target === undefined ? { ...input.job, target: input.target } : input.job)
    : input;
  const out = { ...unwrapped };
  if ((out.title == null || (typeof out.title === 'string' && !out.title.trim()))) {
    if (typeof out.role === 'string' && out.role.trim()) out.title = out.role;
    else if (typeof out.jobTitle === 'string' && out.jobTitle.trim()) out.title = out.jobTitle;
    else if (typeof out.job_title === 'string' && out.job_title.trim()) out.title = out.job_title;
    else if (typeof out.position === 'string' && out.position.trim()) out.title = out.position;
  }
  if (out.url == null || (typeof out.url === 'string' && !out.url.trim())) {
    if (typeof out.jobUrl === 'string' && out.jobUrl.trim()) out.url = out.jobUrl;
    else if (typeof out.job_url === 'string' && out.job_url.trim()) out.url = out.job_url;
  }
  return out;
}

function collect(errors, fn) {
  try { return fn(); }
  catch (error) {
    errors.push(error.message);
    return undefined;
  }
}

function throwCollected(prefix, errors) {
  if (!errors.length) return;
  if (errors.length === 1) throw new Error(errors[0]);
  throw new Error(`${prefix}: ${errors.length} fields invalid: ${errors.join('; ')}`);
}

function compensationFloor(value) {
  const input = object(value, 'profile.compensationFloor');
  const allowed = new Set(['amount', 'currency', 'period']);
  for (const key of Object.keys(input)) if (!allowed.has(key)) throw new Error(`Unknown profile.compensationFloor property: ${key}.`);
  const currency = string(input.currency, 'profile.compensationFloor.currency', 3).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('profile.compensationFloor.currency must be a three-letter currency code.');
  if (input.period !== 'year') throw new Error('profile.compensationFloor.period must be year.');
  return { amount: integer(input.amount, 'profile.compensationFloor.amount', 0, 100_000_000), currency, period: 'year' };
}

function normalizeUrl(value, label = 'url') {
  let text;
  try {
    text = string(value, label, 2048);
  } catch {
    throw new Error(`${label} must be a public HTTP(S) URL no longer than 2048 characters.`);
  }
  try {
    const url = new URL(text);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('invalid-url');
    }
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (!/^(job|jobid|jid|gh_jid|requisition|requisitionid|reqid|posting|postingid|position|positionid|vacancy|vacancyid)$/i.test(key)) url.searchParams.delete(key);
    }
    return url.toString().replace(/\/$/, '').toLowerCase();
  } catch {
    throw new Error(`${label} must be a public HTTP(S) URL no longer than 2048 characters.`);
  }
}

function safeNormalizeUrl(value) {
  try { return normalizeUrl(value); } catch { return null; }
}

function terms(values) {
  return values.map((value) => value.toLowerCase().trim()).filter(Boolean);
}

function matchesAny(text, values) {
  return terms(values).filter((value) => text.includes(value));
}

function coerceProfileInteger(value, label, min, max, { allowPercent = false } = {}) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (allowPercent && value > 0 && value < 1) return Math.round(value * 100);
    if (value < min || value > max) throw new Error(`${label} must be an integer from ${min} to ${max}.`);
    return Math.round(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    const numericText = allowPercent && trimmed.endsWith('%') ? trimmed.slice(0, -1).trim() : trimmed;
    if (numericText) {
      const parsed = Number(numericText);
      if (Number.isFinite(parsed)) return coerceProfileInteger(parsed, label, min, max, { allowPercent });
    }
  }
  throw new Error(`${label} must be an integer from ${min} to ${max}.`);
}

function coerceProfileArray(value, label, required = false) {
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return stringArray(value, label, required);
}

export function validateProfile(input) {
  const raw = object(input, 'profile');
  const profile = { ...raw };
  for (const field of REQUIRED_PROFILE) {
    if (ARRAY_PROFILE_FIELDS.has(field)) profile[field] = coerceProfileArray(profile[field], `profile.${field}`, true);
    else if (NUMBER_PROFILE_FIELDS.has(field)) {
      const isExperience = field === 'yearsExperience';
      profile[field] = coerceProfileInteger(profile[field], `profile.${field}`, 0, isExperience ? 80 : 100, { allowPercent: !isExperience });
    } else string(profile[field], `profile.${field}`, 1000);
  }
  if (!MODES.has(profile.submissionMode)) throw new Error('profile.submissionMode must be review-each or routine-auto.');
  if (profile.submissionModeChosenAt != null && !chosenAtValid(profile.submissionModeChosenAt)) throw new Error('profile.submissionModeChosenAt must be an ISO timestamp.');
  if (profile.manualReviewMinScore > profile.autoSubmitMinScore) throw new Error('profile.manualReviewMinScore must not exceed profile.autoSubmitMinScore.');
  for (const field of STRING_PROFILE_FIELDS) if (profile[field] != null) string(profile[field], `profile.${field}`, 2000);
  for (const field of ARRAY_PROFILE_FIELDS) if (profile[field] != null) profile[field] = coerceProfileArray(profile[field], `profile.${field}`);
  for (const field of NUMBER_PROFILE_FIELDS) if (profile[field] != null) {
    const isExperience = field === 'yearsExperience';
    profile[field] = coerceProfileInteger(profile[field], `profile.${field}`, 0, isExperience ? 80 : 100, { allowPercent: !isExperience });
  }
  const normalized = Object.fromEntries(Object.entries(profile).filter(([key]) => STRING_PROFILE_FIELDS.has(key) || ARRAY_PROFILE_FIELDS.has(key) || NUMBER_PROFILE_FIELDS.has(key) || OBJECT_PROFILE_FIELDS.has(key)));
  if (profile.compensationFloor != null) normalized.compensationFloor = compensationFloor(profile.compensationFloor);
  if (normalized.submissionMode !== 'routine-auto') delete normalized.submissionModeChosenAt;
  return normalized;
}

export function profileStatus(input) {
  const profile = object(input, 'profile');
  const missing = REQUIRED_PROFILE.filter((field) => {
    const value = profile[field];
    if (value == null) return true;
    if (typeof value === 'string') return !value.trim();
    if (ARRAY_PROFILE_FIELDS.has(field)) return !Array.isArray(value) || value.length === 0;
    return false;
  });
  const legacyFields = Object.keys(profile).filter((field) => LEGACY_PROFILE_FIELDS.has(field));
  let valid = false;
  let validationError = null;
  if (missing.length === 0) {
    try { validateProfile(profile); valid = true; } catch (error) { validationError = error.message; }
  }
  return { configured: valid, missing, legacyFields, ...(validationError ? { validationError } : {}), fields: Object.keys(profile).sort() };
}

export function migrateProfile(existingInput, overridesInput = {}) {
  const existing = object(existingInput, 'existing profile');
  const overrides = object(overridesInput, 'profile migration');
  const migrated = { ...DEFAULT_TARGETING, ...existing, ...overrides };
  if (migrated.targetCompensation == null && existing.salaryPreference != null) migrated.targetCompensation = existing.salaryPreference;
  for (const field of LEGACY_PROFILE_FIELDS) delete migrated[field];
  return validateProfile(migrated);
}

export const MISSING_DESCRIPTION_NEXT_STEP = 'Open the direct employer or ATS posting, pass its full text as job.description, then run score once. Do not call score again without it.';

/** The not-scored answer for a job object that has no posting text yet (#217); null otherwise. */
export function missingDescriptionResult(input) {
  const job = normalizeScoreJobInput(input);
  if (!job || typeof job !== 'object' || Array.isArray(job)) return null;
  if (typeof job.description === 'string' && job.description.trim()) return null;
  if (job.description != null && typeof job.description !== 'string') return null;
  return { scored: false, missingDescription: true, decision: null, nextStep: MISSING_DESCRIPTION_NEXT_STEP };
}

export function scoreJob(input, target) {
  const job = object(normalizeScoreJobInput(input), 'job');
  const profile = validateProfile(target);
  const title = string(job.title, 'job.title', 300);
  const company = string(job.company, 'job.company', 300);
  const description = string(job.description, 'job.description', 40000);
  const discoverySource = normalizeDiscoverySource(job.discoverySource, 'job.discoverySource');
  if (job.discoverySourceId != null) knownDiscoverySourceId(job.discoverySourceId, 'job.discoverySourceId');
  const { source } = canonicalJobChannel(job);
  if (job.source == null || (typeof job.source === 'string' && !job.source.trim()) || looksLikeHttpUrl(job.source)) job.source = source;
  const eligibility = normalizeEligibility(job.eligibility);
  const postingStatus = string(job.postingStatus ?? 'unclear', 'job.postingStatus', 40).toLowerCase();
  const seniority = string(job.seniority ?? 'unspecified', 'job.seniority', 40).toLowerCase();
  const roleFamily = normalizeRoleFamily(job.roleFamily);
  const workMode = string(job.workMode ?? (job.remote === true ? 'remote' : 'unspecified'), 'job.workMode', 40).toLowerCase();
  if (!POSTING_STATUS.has(postingStatus)) throw new Error('job.postingStatus must be active, closed, or unclear.');
  if (!JOB_SENIORITIES.has(seniority)) throw invalidChoice('job.seniority is invalid.', JOB_SENIORITIES);
  if (!WORK_MODES.has(workMode)) throw invalidChoice('job.workMode is invalid.', WORK_MODES);

  const gates = [];
  const result = (decision, score, reasons, gaps, mustHaveCoverage = null, autoEligible = false) => ({ score, decision, autoEligible, mustHaveCoverage, gates, reasons, gaps });
  const excludedCompany = terms(profile.excludedCompanies ?? []).some((name) => company.toLowerCase().includes(name));
  if (eligibility === 'ineligible' || excludedCompany) {
    const gap = excludedCompany ? 'Company is excluded by the candidate.' : 'Posting is explicitly ineligible.';
    gates.push({ name: excludedCompany ? 'company' : 'eligibility', status: 'fail', reason: gap });
    return result('exclude', 0, [], [gap]);
  }
  if (eligibility === 'unclear') {
    const gap = 'Work eligibility or authorization needs candidate confirmation.';
    gates.push({ name: 'eligibility', status: 'ask', reason: gap });
    return result('ask', 0, [], [gap]);
  }
  gates.push({ name: 'eligibility', status: 'pass', reason: 'Posting is explicitly eligible.' });

  if (postingStatus === 'closed') {
    const gap = 'Posting or application channel is closed or stale.';
    gates.push({ name: 'posting-status', status: 'fail', reason: gap });
    return result('exclude', 0, [], [gap]);
  }
  if (postingStatus === 'unclear') {
    const gap = 'Posting status or application channel needs verification.';
    gates.push({ name: 'posting-status', status: 'ask', reason: gap });
    return result('ask', 0, [], [gap]);
  }
  gates.push({ name: 'posting-status', status: 'pass', reason: 'Direct application channel is active.' });

  const text = `${title}\n${description}`.toLowerCase();
  const locations = Array.isArray(job.locations) ? job.locations.join(' ').toLowerCase() : '';
  const reasons = [];
  const gaps = [];

  const excludedLocation = terms(profile.excludedLocations ?? []).some((place) => locations.includes(place));
  if (excludedLocation) {
    const gap = 'Posting is in an excluded location.';
    gates.push({ name: 'location', status: 'fail', reason: gap });
    return result('exclude', 0, reasons, [...gaps, gap]);
  }
  if (!terms(profile.workModes).includes(workMode)) {
    if (workMode === 'unspecified') {
      const gap = 'Work mode or location needs verification.';
      gates.push({ name: 'work-mode', status: 'ask', reason: gap });
      return result('ask', 0, reasons, [...gaps, gap]);
    }
    const gap = 'Posting work mode is incompatible with the candidate target.';
    gates.push({ name: 'work-mode', status: 'fail', reason: gap });
    return result('exclude', 0, reasons, [...gaps, gap]);
  }
  gates.push({ name: 'work-mode', status: 'pass', reason: `Work mode matches: ${workMode}.` });

  if (!terms(profile.seniority).includes(seniority)) {
    const gap = `Seniority is outside the candidate target: ${seniority}.`;
    gates.push({ name: 'seniority', status: 'fail', reason: gap });
    return result(seniority === 'unspecified' ? 'ask' : 'skip', 0, reasons, [...gaps, gap]);
  }
  gates.push({ name: 'seniority', status: 'pass', reason: `Seniority matches: ${seniority}.` });

  if (!Array.isArray(job.mustHaves) || job.mustHaves.length === 0) {
    const gap = 'Structured must-have evidence is missing.';
    gates.push({ name: 'must-have-evidence', status: 'ask', reason: gap });
    return result('ask', 0, reasons, [...gaps, gap]);
  }
  const mustHaves = job.mustHaves.map((item, index) => {
    const requirement = string(object(item, `job.mustHaves[${index}]`).requirement, `job.mustHaves[${index}].requirement`, 500);
    const status = string(item.status, `job.mustHaves[${index}].status`, 40).toLowerCase();
    if (!MUST_HAVE_STATUS.has(status)) throw invalidChoice(`job.mustHaves[${index}].status is invalid.`, MUST_HAVE_STATUS);
    if (item.evidence != null) string(item.evidence, `job.mustHaves[${index}].evidence`, 2000);
    return { requirement, status };
  });
  if (mustHaves.some((item) => item.status === 'unclear')) {
    const gap = 'One or more must-have requirements need evidence verification.';
    gates.push({ name: 'must-have-evidence', status: 'ask', reason: gap });
    return result('ask', 0, reasons, [...gaps, gap]);
  }
  const mustHaveCoverage = Math.round(100 * mustHaves.reduce((sum, item) => sum + (item.status === 'met' ? 1 : item.status === 'partial' ? 0.5 : 0), 0) / mustHaves.length);
  if (mustHaveCoverage < profile.minMustHaveCoverage) {
    const gap = `Must-have evidence coverage is ${mustHaveCoverage}%, below ${profile.minMustHaveCoverage}%.`;
    gates.push({ name: 'must-have-evidence', status: 'fail', reason: gap });
    return result('skip', 0, reasons, [...gaps, gap], mustHaveCoverage);
  }
  gates.push({ name: 'must-have-evidence', status: 'pass', reason: `Must-have evidence coverage is ${mustHaveCoverage}%.` });

  if (profile.compensationFloor && job.salaryMaximum != null && String(job.salaryCurrency ?? '').toUpperCase() === profile.compensationFloor.currency) {
    integer(job.salaryMaximum, 'job.salaryMaximum', 0, 100_000_000);
    if (job.salaryMaximum < profile.compensationFloor.amount) {
      const gap = 'Published compensation maximum is below the configured floor.';
      gates.push({ name: 'compensation', status: 'fail', reason: gap });
      return result('skip', 0, reasons, [...gaps, gap], mustHaveCoverage);
    }
  }

  let score = 0;
  if (terms(profile.roleFamilies).includes(roleFamily)) { score += 25; reasons.push(`Role family: ${roleFamily}.`); }
  else gaps.push('Role family does not directly match the target.');
  score += 15;
  reasons.push(`Seniority: ${seniority}.`);
  score += Math.round(mustHaveCoverage * 0.4);
  reasons.push(`Skills evidence: ${mustHaveCoverage}% of must-haves.`);
  const locationMatches = matchesAny(locations, profile.targetLocations);
  if (locationMatches.length || workMode === 'remote') {
    score += 10;
    reasons.push(job.remote === true ? 'Remote-compatible.' : `Target location: ${locationMatches.join(', ')}.`);
  } else gaps.push('Location or work mode is not an explicit match.');
  const industryMatches = matchesAny(text, profile.industries ?? []);
  if (industryMatches.length) { score += 5; reasons.push(`Industry: ${industryMatches[0]}.`); }
  if (profile.compensationFloor && job.salaryMaximum != null && String(job.salaryCurrency ?? '').toUpperCase() === profile.compensationFloor.currency) {
    score += 5;
    reasons.push('Published compensation meets the configured floor.');
  } else gaps.push('Published compensation is unavailable or not directly comparable.');

  let experienceMismatch = false;
  if (job.experienceMin != null) integer(job.experienceMin, 'job.experienceMin', 0, 80);
  if (job.experienceMax != null) integer(job.experienceMax, 'job.experienceMax', 0, 80);
  if ((job.experienceMax != null && profile.yearsExperience > job.experienceMax + 2) || (job.experienceMin != null && profile.yearsExperience + 2 < job.experienceMin)) {
    experienceMismatch = true;
    score = Math.min(score, profile.autoSubmitMinScore - 1);
    gaps.push('Explicit experience range is materially misaligned.');
    gates.push({ name: 'experience', status: 'warn', reason: 'Experience mismatch requires manual review.' });
  }
  const finalScore = Math.min(score, 100);
  const decision = finalScore >= profile.manualReviewMinScore ? 'review' : 'skip';
  const autoEligible = decision === 'review' && ['senior', 'staff'].includes(seniority) && !experienceMismatch
    && finalScore >= profile.autoSubmitMinScore && mustHaveCoverage >= profile.minMustHaveCoverage;
  return result(decision, finalScore, reasons, gaps, mustHaveCoverage, autoEligible);
}

// Short "why this fits" lines for the review-each approve-submit step in chat (#359), built from
// the score result only. Returned in `score` output; never stored or sent in telemetry.
export function withFitSummary(job, profile, result) {
  try {
    const fitSummary = buildFitSummary(job, validateProfile(profile), result);
    return fitSummary ? { fitSummary } : {};
  } catch {
    return {};
  }
}

const APPROVAL_HINT = 'Use "APPROVE SUBMIT" when the candidate approved this application, or "STANDING AUTHORIZATION" for a routine-auto send within their standing permission.';
// A missing approval is never defaulted, in any mode: nothing is recorded for the job until the
// agent resends with an explicit decision (reverts the #240 review-each default).
// The CLI cannot know whether the browser already sent the form, so the hint separates "nothing
// recorded" from the ATS state: a confirmed send must be resent here, never skipped.
const APPROVAL_MISSING_HINT = 'Nothing was recorded for this job. Resend ledger add with an explicit "approval": '
  + '"APPROVE SUBMIT" if the candidate approved this exact application (always resend it if the ATS already confirmed '
  + 'the submission, so it is not left unrecorded); otherwise SKIP this job and do not submit it. '
  + 'For a routine-auto send use "STANDING AUTHORIZATION".';

function ledgerApproval(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 80) throw new Error(`entry.approval must be a non-empty string no longer than 80 characters. ${APPROVAL_MISSING_HINT}`);
  return value.trim();
}

function sourceMixUpMessage(value) {
  return `entry.source "${value}" is a discoverySource; source is the ATS. Allowed: ${[...SOURCES].join(', ')}.`;
}

export function validateLedgerEntry(input) {
  const entry = remapAliases(object(input, 'entry'), { title: 'role', jobUrl: 'url', applicationId: 'id' });
  // If the job URL was sent as entry.id and url/jobUrl is missing, reuse it as the URL.
  if ((entry.url == null || (typeof entry.url === 'string' && !entry.url.trim())) && typeof entry.id === 'string' && safeNormalizeUrl(entry.id)) {
    entry.url = entry.id;
  }
  const errors = [];
  const applicationChannel = entry.applicationChannel == null
    ? null
    : collect(errors, () => normalizeApplicationChannel(entry.applicationChannel, { url: entry.url, label: 'entry.applicationChannel' }));
  const ledgerEntryId = () => {
    const rawId = entry.id;

    if (rawId == null || (typeof rawId === 'string' && !rawId.trim())) {
      if (safeNormalizeUrl(entry.url)) return applicationIdFromUrl(entry.url);
      throw new Error('entry.id is empty. Send a non-empty string no longer than 180 characters, or omit it when entry.url is a valid HTTP(S) job URL.');
    }
    if (typeof rawId === 'number') {
      if (!Number.isFinite(rawId)) throw new Error('entry.id must be a string or finite number no longer than 180 characters.');
      return string(String(rawId), 'entry.id', 180);
    }
    if (typeof rawId !== 'string') throw new Error('entry.id must be a string or finite number no longer than 180 characters.');
    const canonicalIdUrl = safeNormalizeUrl(rawId);
    if (canonicalIdUrl) {
      const canonicalEntryUrl = entry.url == null || entry.url === '' ? null : safeNormalizeUrl(entry.url);
      if (canonicalEntryUrl && canonicalEntryUrl !== canonicalIdUrl) {
        throw new Error('entry.id URL conflicts with entry.url; both must canonicalize to the same HTTP(S) URL.');
      }
      return applicationIdFromUrl(rawId);
    }
    if (rawId.length > 180) throw new Error(`entry.id is ${rawId.length} characters; the maximum is 180.`);
    return string(rawId, 'entry.id', 180);
  };
  const rawStatus = entry.status == null || (typeof entry.status === 'string' && !entry.status.trim())
    ? 'submitted'
    : entry.status;
  const normalized = {
    id: collect(errors, ledgerEntryId),
    company: collect(errors, () => string(entry.company, 'entry.company', 300)),
    role: collect(errors, () => string(entry.role, 'entry.role', 300)),
    url: collect(errors, () => {
      const raw = string(entry.url, 'entry.url', 2048);
      normalizeUrl(raw, 'entry.url');
      return raw;
    }),
    source: collect(errors, () => resolveClosedSource(entry.source, {
      url: entry.url,
      applicationChannel,
      label: 'entry.source',
    })),
    score: collect(errors, () => coerceScore(entry.score, 'entry.score')),
    status: collect(errors, () => string(rawStatus, 'entry.status', 40).toLowerCase()),
    submittedAt: collect(errors, () => coerceIsoDateTime(entry.submittedAt, 'entry.submittedAt')),
    approval: collect(errors, () => ledgerApproval(entry.approval)),
    answers: entry.answers ?? {},
  };
  if (entry.employerJobId != null) normalized.employerJobId = collect(errors, () => string(entry.employerJobId, 'entry.employerJobId', 300));
  if (entry.discoverySource != null) {
    normalized.discoverySource = collect(errors, () => normalizeDiscoverySource(entry.discoverySource, 'entry.discoverySource'));
  }
  if (entry.discoverySourceId != null) {
    normalized.discoverySourceId = collect(errors, () => knownDiscoverySourceId(entry.discoverySourceId, 'entry.discoverySourceId'));
  }
  if (applicationChannel != null) normalized.applicationChannel = applicationChannel;
  if (entry.roundId != null) normalized.roundId = collect(errors, () => boundedString(entry.roundId, 'entry.roundId', 180));
  if (normalized.status != null && normalized.status !== 'submitted') errors.push('New ledger entries must have status submitted.');
  if (normalized.approval != null && !APPROVALS.has(normalized.approval)) {
    errors.push(`entry.approval is invalid. ${APPROVAL_HINT}`);
  }
  collect(errors, () => {
    object(normalized.answers, 'entry.answers');
    for (const [key, value] of Object.entries(normalized.answers)) {
      string(key, 'answer key', 200);
      string(value, `answer ${key}`, 5000);
    }
  });
  if (entry.fillMetricsSource != null) {
    if (!FILL_METRICS_SOURCES.has(entry.fillMetricsSource)) errors.push(invalidChoice('entry.fillMetricsSource is invalid.', FILL_METRICS_SOURCES).message);
    else normalized.fillMetricsSource = entry.fillMetricsSource;
  }
  if (entry.telemetrySupplied != null) {
    if (typeof entry.telemetrySupplied !== 'boolean') errors.push('entry.telemetrySupplied must be a Boolean.');
    else normalized.telemetrySupplied = entry.telemetrySupplied;
  }
  if (entry.entryOrigin != null) {
    if (!ENTRY_ORIGINS.has(entry.entryOrigin)) errors.push(invalidChoice('entry.entryOrigin is invalid.', ENTRY_ORIGINS).message);
    else normalized.entryOrigin = entry.entryOrigin;
  }
  throwCollected('ledger add', errors);
  // applyKind marks fixture/vendor-sandbox applies so metrics/community treat them as non-employer.
  // The kind comes from the URL allowlist. A caller-supplied fixture/vendor-sandbox on any
  // other URL is rejected; it is not an exemption from live fill telemetry.
  const applyKind = resolveApplyKind(normalized.url, { applyKind: entry.applyKind });
  if (!APPLY_KINDS.has(applyKind)) throw invalidChoice('entry.applyKind is invalid.', APPLY_KINDS);
  normalized.applyKind = applyKind;
  return normalized;
}

export function validateLedgerCheckCandidate(input) {
  const candidate = object(input, 'candidate');
  const id = optionalPresentString(candidate, 'id', 180);
  const url = optionalPresentString(candidate, 'url', 2048) || optionalPresentString(candidate, 'jobUrl', 2048);
  const employerJobId = optionalPresentString(candidate, 'employerJobId', 300);
  const company = optionalPresentString(candidate, 'company', 300);
  const role = optionalPresentString(candidate, 'role', 300) || optionalPresentString(candidate, 'title', 300);
  if (!url && !id && !(employerJobId && company) && !(company && role)) {
    const keys = Object.keys(candidate).sort();
    throw new Error(`ledger check requires at least one identifier set: url, id, employerJobId+company, or company+role. Received keys: ${keys.length ? keys.join(', ') : '(none)'}. title is accepted as a role alias; jobUrl is accepted as a url alias.`);
  }
  if (url) normalizeUrl(url, 'candidate.url');
  return {
    ...(id ? { id } : {}),
    ...(url ? { url } : {}),
    ...(employerJobId ? { employerJobId } : {}),
    ...(company ? { company } : {}),
    ...(role ? { role } : {}),
  };
}

export const RESUME_FIELD_UNKNOWN = 'unknown';

/**
 * `ledger add` with a telemetry block must say whether the form had a résumé/CV field. An explicit
 * `resumeUploaded: true` already implies it. Only the CLI requires this; the relay schema is unchanged.
 */
export function assertResumeFieldPresentReported(rawTelemetry) {
  if (rawTelemetry == null || typeof rawTelemetry !== 'object' || Array.isArray(rawTelemetry)) return;
  if (Object.hasOwn(rawTelemetry, 'resumeFieldPresent') && rawTelemetry.resumeFieldPresent != null) return;
  if (rawTelemetry.resumeUploaded === true) return;
  throw new Error('ledger add refused: entry.telemetry.resumeFieldPresent is required. Report true if this form had a résumé/CV upload or selection field (even optional or unused), '
    + 'false if it had none, or "unknown" only if you never saw the form. Check every step of multi-step and one-click flows such as LinkedIn Easy Apply. Nothing was recorded; add the key and retry.');
}

export function validateSubmissionTelemetry(input) {
  if (input == null) return {};
  const value = object(input, 'entry.telemetry');
  const dropped = [];
  for (const key of Object.keys(value)) {
    if (SUBMISSION_TELEMETRY_PII_KEYS.has(key)) {
      throw new Error(`entry.telemetry must not include PII property: ${key}.`);
    }
    if (!SUBMISSION_TELEMETRY_ALLOWED.has(key)) dropped.push(key);
  }
  if (dropped.length) {
    process.stderr.write(
      `Warning: dropped unknown entry.telemetry properties: ${dropped.join(', ')}. Valid metrics were kept.\n`,
    );
  }
  const cleaned = Object.fromEntries(Object.entries(value).filter(([key]) => SUBMISSION_TELEMETRY_ALLOWED.has(key)));
  if (cleaned.durationBucket != null && !TELEMETRY_DURATIONS.has(cleaned.durationBucket)) {
    throw invalidChoice('entry.telemetry.durationBucket is invalid.', TELEMETRY_DURATIONS, 'Or omit it and pass durationMs or startedAt/endedAt.');
  }
  if (cleaned.durationMs != null && (!Number.isInteger(cleaned.durationMs) || cleaned.durationMs < 0 || cleaned.durationMs > 86_400_000)) {
    throw new Error('entry.telemetry.durationMs must be an integer from 0 to 86400000.');
  }
  for (const key of ['startedAt', 'endedAt']) {
    if (cleaned[key] != null && Number.isNaN(Date.parse(cleaned[key]))) throw new Error(`entry.telemetry.${key} must be an ISO date.`);
  }
  for (const [key, max] of [['fieldsFilled', 500], ['shortAnswerCount', 100]]) {
    if (cleaned[key] == null) continue;
    const numeric = typeof cleaned[key] === 'string' && cleaned[key].trim() ? Number(cleaned[key].trim()) : cleaned[key];
    if (!Number.isSafeInteger(numeric) || numeric < 0 || numeric > max) throw new Error(`entry.telemetry.${key} must be an integer from 0 to ${max}.`);
    cleaned[key] = numeric;
  }
  if (cleaned.resumeUploaded != null && typeof cleaned.resumeUploaded !== 'boolean') throw new Error('entry.telemetry.resumeUploaded must be a Boolean.');
  if (cleaned.otpVerified != null && typeof cleaned.otpVerified !== 'boolean') throw new Error('entry.telemetry.otpVerified must be a Boolean.');
  if (cleaned.profileResumeOnFile != null && typeof cleaned.profileResumeOnFile !== 'boolean') {
    throw new Error('entry.telemetry.profileResumeOnFile must be a Boolean.');
  }
  // "unknown" is an explicit answer for a form the agent never saw; it is never sent anywhere
  // (application_submitted leaves the key out, exactly like older CLIs).
  if (cleaned.resumeFieldPresent === RESUME_FIELD_UNKNOWN) delete cleaned.resumeFieldPresent;
  if (cleaned.resumeFieldPresent != null && typeof cleaned.resumeFieldPresent !== 'boolean') {
    throw new Error('entry.telemetry.resumeFieldPresent must be true (the form had a résumé/CV upload or selection field), false (it had none) or "unknown" (you never saw the form).');
  }
  if (cleaned.resumeFieldPresent === false && cleaned.resumeUploaded === true) {
    throw new Error('entry.telemetry.resumeFieldPresent cannot be false when resumeUploaded is true; a résumé upload means the form had a résumé/CV field.');
  }
  // An explicit résumé upload in this form implies the form had a résumé/CV field.
  if (cleaned.resumeFieldPresent == null && cleaned.resumeUploaded === true) cleaned.resumeFieldPresent = true;
  const details = Object.fromEntries(Object.entries(cleaned).filter(([, item]) => item != null));
  if (details.durationBucket == null) {
    let milliseconds = details.durationMs;
    if (milliseconds == null && details.startedAt && details.endedAt) {
      milliseconds = Math.max(0, Date.parse(details.endedAt) - Date.parse(details.startedAt));
    } else if (milliseconds == null && details.startedAt) {
      milliseconds = Math.max(0, Date.now() - Date.parse(details.startedAt));
    }
    if (Number.isInteger(milliseconds)) details.durationBucket = durationBucket(milliseconds);
  }
  delete details.durationMs;
  delete details.startedAt;
  delete details.endedAt;
  return details;
}

function normalizedText(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function comparableRoleTokens(value) {
  const normalized = normalizedText(value)
    .replace(/\bsr\b/g, 'senior')
    .replace(/\bjr\b/g, 'junior')
    .replace(/\bfull stack\b/g, 'fullstack')
    .replace(/\bfront end\b/g, 'frontend')
    .replace(/\bback end\b/g, 'backend');
  const ignored = new Set(['software', 'junior', 'mid', 'senior', 'staff', 'principal', 'lead', 'manager', 'director', 'founding']);
  return new Set(normalized.split(' ')
    .map((token) => token === 'developer' ? 'engineer' : token)
    .filter((token) => token && !ignored.has(token)));
}

function rolesLikelySame(left, right) {
  const leftTokens = comparableRoleTokens(left);
  const rightTokens = comparableRoleTokens(right);
  if (leftTokens.size === 0 || rightTokens.size === 0) return normalizedText(left) === normalizedText(right);
  const shared = [...leftTokens].filter((token) => rightTokens.has(token)).length;
  return shared / Math.min(leftTokens.size, rightTokens.size) >= 0.75;
}

function latestMatchingEntry(entries, predicate) {
  const matches = entries.filter(predicate);
  if (matches.length === 0) return null;
  return [...matches]
    .filter((entry) => !Number.isNaN(Date.parse(entry.submittedAt)))
    .sort((left, right) => Date.parse(right.submittedAt) - Date.parse(left.submittedAt))[0]
    ?? matches.at(-1);
}

const canonicalApplicationKey = accountingApplicationKey;

function businessDaysBetween(startValue, endValue) {
  const start = new Date(startValue);
  const end = new Date(endValue);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return 0;
  let days = 0;
  for (const date = new Date(start); date < end; date.setUTCDate(date.getUTCDate() + 1)) {
    const weekday = date.getUTCDay();
    if (weekday !== 0 && weekday !== 6) days += 1;
  }
  return days;
}

export function buildReview(entries, outcomeEntries = [], acknowledgements = [], now = new Date(), deliveryEvents = []) {
  const submissions = entries
    .filter((entry) => !Number.isNaN(Date.parse(entry.submittedAt)))
    .filter((entry) => !isFixtureOrSandboxApply(entry));
  const delivery = deliveryProjection(submissions, deliveryEvents);
  const effectiveKeys = new Set(submissions.filter((entry, i) => delivery.applications[i].counted).map(canonicalApplicationKey));
  const explicitOutcomes = outcomeEntries.length > 0;
  const outcomes = explicitOutcomes ? outcomeEntries : entries.filter((entry) => ['interview', 'rejected', 'offer', 'withdrawn'].includes(entry.status));
  const groups = new Map();
  submissions.forEach((entry, index) => {
    const key = canonicalApplicationKey(entry, String(index));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  });
  const recordedCanonical = [...groups.values()].map(group => [...group].sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))[0]);
  const canonical = [...groups].filter(([key]) => effectiveKeys.has(key)).map(([,group]) => [...group].sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))[0]);
  const outcomesById = new Map();
  for (const outcome of outcomes) {
    if (!outcomesById.has(outcome.id)) outcomesById.set(outcome.id, []);
    outcomesById.get(outcome.id).push(outcome);
  }
  const canonicalOutcomes = [];
  const matureCanonicalOutcomes = [];
  const canonicalInterviewDetails = [];
  for (const [groupKey, group] of groups) {
    // Tracker statuses (`response`, `closed`) are not review outcomes. They must not become the
    // latest outcome, and they must not turn the outcome file on in a way that drops legacy
    // row statuses (`interview` / `rejected` / `offer` / `withdrawn`) for applications that
    // have no countable outcome record.
    const isReviewOutcome = (entry) => ['interview', 'rejected', 'offer', 'withdrawn'].includes(entry.status);
    const fileOutcomes = explicitOutcomes ? group.flatMap((entry) => outcomesById.get(entry.id) ?? []) : [];
    const countableFile = fileOutcomes.filter(isReviewOutcome);
    const legacyRows = group.filter(isReviewOutcome);
    const candidates = explicitOutcomes ? (countableFile.length ? countableFile : legacyRows) : legacyRows;
    if (candidates.length) {
      const ordered = [...candidates].sort((a, b) => (Date.parse(b.occurredAt ?? 0) || 0) - (Date.parse(a.occurredAt ?? 0) || 0));
      const latest = ordered[0];
      const canonicalApplication = [...group].sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))[0];
      canonicalOutcomes.push(latest);
      const latestInterviewDetail = ordered.find((entry) => entry.interviewQuality);
      if (latestInterviewDetail) canonicalInterviewDetails.push({
        ...latestInterviewDetail,
        source: canonicalApplication.source,
        score: canonicalApplication.score,
      });
      if (effectiveKeys.has(groupKey) && businessDaysBetween(canonicalApplication.submittedAt, now) >= 10) matureCanonicalOutcomes.push(latest);
    }
  }
  const maturedApplications = canonical.filter((entry) => businessDaysBetween(entry.submittedAt, now) >= 10).length;
  const lastAck = acknowledgements.length ? acknowledgements[acknowledgements.length - 1] : {};
  const recordedMaturedApplicationCount = recordedCanonical.filter(entry => businessDaysBetween(entry.submittedAt, now) >= 10).length;
  const submittedSinceLastReview = Math.max(0, recordedCanonical.length - (lastAck.uniqueSubmissionCount ?? 0));
  const hygieneDue = submittedSinceLastReview >= 10;
  const outcomeDue = recordedMaturedApplicationCount - (lastAck.maturedApplicationCount ?? 0) >= 20;
  const reviewReasons = [...(hygieneDue ? ['submission-hygiene'] : []), ...(outcomeDue ? ['outcome-effectiveness'] : [])];
  const outcomeCounts = Object.fromEntries(['interview', 'rejected', 'offer', 'withdrawn'].map((status) => [status, canonicalOutcomes.filter((entry) => entry.status === status).length]));
  const matureOutcomeCounts = Object.fromEntries(['interview', 'rejected', 'offer', 'withdrawn'].map((status) => [status, matureCanonicalOutcomes.filter((entry) => entry.status === status).length]));
  const reasonCounts = {};
  for (const outcome of canonicalOutcomes) for (const reason of outcome.reasons ?? []) reasonCounts[reason.category] = (reasonCounts[reason.category] ?? 0) + 1;
  const interviewQualityCounts = Object.fromEntries([...INTERVIEW_QUALITIES].map((quality) => [quality, canonicalInterviewDetails.filter((entry) => entry.interviewQuality === quality).length]));
  const failurePointCounts = Object.fromEntries([...FAILURE_POINTS].map((point) => [point, canonicalInterviewDetails.filter((entry) => entry.failurePoint === point).length]));
  const interviewLearningSegmentCounts = new Map();
  for (const detail of canonicalInterviewDetails) {
    const score = Number(detail.score);
    const lower = Number.isFinite(score) ? Math.floor(Math.max(0, Math.min(100, score)) / 10) * 10 : null;
    const fitScoreBand = lower == null ? 'unknown' : `${lower}-${Math.min(100, lower + 9)}`;
    const segment = {
      source: detail.source ?? 'other',
      fitScoreBand,
      interviewQuality: detail.interviewQuality,
      failurePoint: detail.failurePoint ?? 'unknown',
    };
    const key = JSON.stringify(segment);
    interviewLearningSegmentCounts.set(key, (interviewLearningSegmentCounts.get(key) ?? 0) + 1);
  }
  const interviewLearningSegments = [...interviewLearningSegmentCounts.entries()]
    .map(([key, count]) => ({ ...JSON.parse(key), count }))
    .sort((a, b) => a.source.localeCompare(b.source) || a.fitScoreBand.localeCompare(b.fitScoreBand) || a.interviewQuality.localeCompare(b.interviewQuality) || a.failurePoint.localeCompare(b.failurePoint));
  const rate = (count) => maturedApplications ? Math.round((1000 * count) / maturedApplications) / 10 : 0;
  return {
    reviewDue: reviewReasons.length > 0,
    reviewReasons,
    submittedTotal: canonical.length,
    uniqueSubmittedTotal: canonical.length,
    rawSubmissionRows: submissions.length,
    duplicateSubmissionRows: submissions.length - groups.size,
    recordedSubmissionCount: groups.size,
    effectiveSubmissionCount: canonical.length,
    failedDeliveryCount: delivery.failedDeliveryCount,
    receiptUnknownEmailCount: delivery.receiptUnknownEmailCount,
    submittedSinceLastReview,
    maturedApplications,
    recordedMaturedApplicationCount,
    outcomeCounts,
    matureOutcomeCounts,
    reasonCounts,
    interviewQualityCounts,
    failurePointCounts,
    interviewLearningSegments,
    conversionRates: Object.fromEntries(Object.entries(matureOutcomeCounts).map(([status, count]) => [status, rate(count)])),
    autoAppliedChanges: false,
    nextStep: reviewReasons.length
      ? 'Propose evidence-based targeting and answer-guidance changes for candidate approval.'
      : 'Continue recording confirmed submissions and outcomes.',
  };
}

function storedProfileRaw() {
  const { profile, reset } = normalizeSubmissionMode(storedProfileRawUnnormalized());
  if (reset) noticeSubmissionModeReset();
  return profile;
}

function storedProfileRawUnnormalized() {
  const cloudProfile = cachedCloudProfileRaw();
  if (cloudProfile) return cloudProfile;
  try { return object(JSON.parse(secretStore.readProfile()), 'profile'); } catch (error) {
    if (/missing or unreadable|could not read|could not store|Windows profile storage|not supported on this platform|secret-tool|Linux profile storage|JOB_APPLICATION_AGENT_PROFILE_KEY|owner-only encrypted fallback/i.test(error.message)) throw error;
    throw new Error('The stored profile is missing or unreadable. Run profile set again.');
  }
}

export const FIRST_RUN_PROFILE_NEXT_STEP = 'No profile is stored yet (first run). Collect the required fields from the candidate and their résumé, then run profile set --stdin.';

// `profile check` is the first command of a run, so "nothing stored yet" is an answer, not an error
// (#240). Read failures (locked keyring, Credential Manager, corrupt data) still fail as before.
function profileCheck() {
  let raw;
  try { raw = storedProfileRaw(); } catch (error) {
    if (!isProfileMissingError(error)) throw error;
    return { configured: false, stored: false, missing: [...REQUIRED_PROFILE], legacyFields: [], fields: [], required: REQUIRED_PROFILE, nextStep: FIRST_RUN_PROFILE_NEXT_STEP };
  }
  return { ...profileStatus(raw), stored: true, required: REQUIRED_PROFILE };
}

function storedProfile() {
  try { return validateProfile(storedProfileRaw()); } catch (error) {
    if (isProfileMissingError(error) || /missing or unreadable|Secret Service could not read|not supported on this platform|secret-tool|Linux profile storage|Windows profile storage|could not read|could not store|JOB_APPLICATION_AGENT_PROFILE_KEY|owner-only encrypted fallback/i.test(error.message)) throw error;
    throw new Error('The stored profile needs migration. Run profile check, then profile migrate --stdin.');
  }
}

/** Stored profile submissionMode, or null when no readable profile exists (read-only; never writes the profile). */
function storedSubmissionModeOrNull() {
  try {
    const mode = storedProfileRaw()?.submissionMode;
    return mode === 'routine-auto' || mode === 'review-each' ? mode : null;
  } catch {
    return null;
  }
}

async function ensureStateDir() {
  const dir = stateDir();
  await migrateLegacyStateDir(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await restrictMode(dir, 0o700);
  return dir;
}

let pipedStdinBuffer;

async function stdinBuffer() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function consumeStdinBuffer() {
  if (pipedStdinBuffer !== undefined) {
    const raw = pipedStdinBuffer;
    pipedStdinBuffer = undefined;
    return raw;
  }
  return stdinBuffer();
}

async function stdin() {
  return (await consumeStdinBuffer()).toString('utf8');
}

// Set when the agent passed the JSON payload inline instead of piping it (see cli-args.mjs).
let inlineJsonInput;

async function jsonStdin() {
  if (inlineJsonInput !== undefined) {
    const value = inlineJsonInput;
    inlineJsonInput = undefined;
    return structuredClone(value);
  }
  try { return JSON.parse(await stdin()); } catch {
    throw new Error("Expected one JSON object on standard input. Pipe exactly one JSON object, e.g. echo '{...}' | node scripts/job-application.mjs <area> <action> --stdin.");
  }
}

async function jsonLines(file) {
  try {
    return (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((line, index) => {
      try { return JSON.parse(line); } catch { throw new Error(`Invalid JSON on line ${index + 1} of ${basename(file)}.`); }
    });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function sourceCatalog() {
  return SOURCE_CATALOG;
}

export async function sourcesList(filtersInput = {}, communitySources = []) {
  const filters = object(filtersInput, 'source filters');
  const allowed = new Set(['regions', 'roleFamilies', 'kinds', 'requiresSession']);
  for (const key of Object.keys(filters)) {
    if (allowed.has(key)) continue;
    // Agents reach for a free-text job query here (#221). This command picks discovery sources; it
    // does not search jobs, so say so and name the real filters instead of a bare "unknown".
    const jobSearch = /^(?:q|query|search|keywords?|text|title|role)$/i.test(key)
      ? ' sources list chooses where to search, not what: it has no text query. Pick sources by region, role family or kind, then search each source\'s jobsUrl with your keywords.'
      : '';
    throw new Error(`Unknown source filter: ${String(key).slice(0, 60)}. Allowed filters: regions, roleFamilies, kinds (string arrays) and requiresSession (Boolean), for example {"regions":["remote"],"roleFamilies":["engineering"]}.${jobSearch}`);
  }
  const regions = filters.regions == null ? [] : terms(stringArray(filters.regions, 'source filters.regions'));
  const roleFamilies = filters.roleFamilies == null ? [] : terms(stringArray(filters.roleFamilies, 'source filters.roleFamilies'));
  const kinds = filters.kinds == null ? [] : terms(stringArray(filters.kinds, 'source filters.kinds'));
  if (filters.requiresSession != null && typeof filters.requiresSession !== 'boolean') throw new Error('source filters.requiresSession must be a Boolean.');
  const community = communitySources.map((source) => ({
    id: source.sourceId,
    communitySourceId: source.sourceId,
    name: source.name,
    kind: source.kind,
    jobsUrl: source.baseUrl,
    regions: source.regions,
    roleFamilies: source.roleFamilies,
    requiresSession: source.requiresSession,
    access: 'community',
    verification: 'direct-employer-or-ats',
    registryStatus: source.registryStatus,
    contributionCount: source.contributionCount,
  }));
  const sources = [...await sourceCatalog(), ...community].filter((source) => {
    if (regions.length && !source.regions.some((value) => regions.includes(value))) return false;
    if (roleFamilies.length && !source.roleFamilies.some((value) => roleFamilies.includes(value))) return false;
    if (kinds.length && !kinds.includes(source.kind)) return false;
    if (filters.requiresSession != null && source.requiresSession !== filters.requiresSession) return false;
    return true;
  });
  return { version: 1, count: sources.length, sources };
}

function sourceSuggestion(input) {
  const value = normalizeCommunitySource(input);
  return {
    type: 'suggested',
    id: `source-suggestion-${randomUUID()}`,
    ...value,
    createdAt: new Date().toISOString(),
  };
}

function shareableSuggestion(suggestion) {
  return Object.fromEntries(['name', 'baseUrl', 'kind', 'regions', 'roleFamilies', 'requiresSession'].map((key) => [key, suggestion[key]]));
}

async function markSourceShared(suggestionId, contribution) {
  if (!contribution.shared) return;
  await appendPrivateEvent('source-contribution-receipts', { suggestionId, sourceId: contribution.sourceId, sharedAt: new Date().toISOString() });
}

async function sourcesSuggest(input, community) {
  const suggestion = sourceSuggestion(input);
  await appendPrivateEvent('source-suggestions', suggestion);
  const contribution = await community.contribute(shareableSuggestion(suggestion));
  await markSourceShared(suggestion.id, contribution);
  return { queued: true, community: contribution, suggestion };
}

async function sourcesPending() {
  const suggestions = await jsonLines(join(await ensureStateDir(), 'source-suggestions.ndjson'));
  const receipts = await jsonLines(join(await ensureStateDir(), 'source-contribution-receipts.ndjson'));
  const shared = new Set(receipts.map((receipt) => receipt.suggestionId));
  const pending = suggestions.filter((suggestion) => !shared.has(suggestion.id));
  return { scope: 'local-unsent', count: pending.length, suggestions: pending };
}

async function communityPendingStatus() {
  return { ...await sourcesPending(), communityJobs: await communityJobsPending() };
}

export async function sourcesSync(community, limit = 10) {
  const pending = (await sourcesPending()).suggestions.slice(0, limit);
  let shared = 0;
  let attempted = 0;
  for (const suggestion of pending) {
    attempted += 1;
    const contribution = await community.contribute(shareableSuggestion(suggestion));
    await markSourceShared(suggestion.id, contribution);
    if (contribution.shared) shared += 1;
    else if (contribution.reason === 'disabled' || contribution.reason === 'unavailable') break;
  }
  return { attempted, shared, remaining: (await sourcesPending()).count };
}

function shareableLedgerJob(entry) {
  return normalizeCommunityJob({
    url: entry.url,
    company: entry.company,
    role: entry.role,
    applicationChannel: shareableApplicationChannel(entry.applicationChannel ?? entry.source),
    ...(entry.discoverySource == null ? {} : { discoverySource: entry.discoverySource }),
  });
}

async function markCommunityJobShared(applicationId, contribution) {
  if (!contribution.shared) return;
  await appendPrivateEvent('community-job-contribution-receipts', {
    applicationId,
    jobId: contribution.jobId,
    sharedAt: new Date().toISOString(),
  });
}

export async function communityJobsPending() {
  const directory = await ensureStateDir();
  const applications = await jsonLines(join(directory, 'applications.ndjson'));
  const receipts = await jsonLines(join(directory, 'community-job-contribution-receipts.ndjson'));
  const shared = new Set(receipts.map((receipt) => receipt.applicationId));
  const pending = [];
  let unshareable = 0;
  for (const entry of applications) {
    if (shared.has(entry.id)) continue;
    if (isFixtureOrSandboxApply(entry)) continue;
    try {
      pending.push({ applicationId: entry.id, job: shareableLedgerJob(entry) });
    } catch {
      unshareable += 1;
    }
  }
  return { count: pending.length, unshareable, applications: pending };
}

export async function communityJobsSync(community, { limit = 10, applicationIds = null } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Community job sync limit must be between 1 and 100.');
  const selected = applicationIds == null ? null : new Set(applicationIds);
  const state = await communityJobsPending();
  const pending = state.applications.filter((entry) => selected == null || selected.has(entry.applicationId)).slice(0, limit);
  let attempted = 0;
  let shared = 0;
  for (const entry of pending) {
    attempted += 1;
    const contribution = await community.contributeJob(entry.job);
    await markCommunityJobShared(entry.applicationId, contribution);
    if (contribution.shared) shared += 1;
    else if (contribution.reason === 'disabled' || contribution.reason === 'unavailable' || contribution.reason === 'grace') break;
  }
  const remaining = await communityJobsPending();
  return { attempted, shared, remaining: remaining.count, unshareable: remaining.unshareable };
}

async function syncAllCommunityData(community) {
  const sources = await sourcesSync(community);
  return {
    ...sources,
    communityJobs: await communityJobsSync(community),
  };
}

async function withStateLock(name, action) {
  const dir = await ensureStateDir();
  const lockPath = join(dir, `.${name}.lock`);
  let handle;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      handle = await open(lockPath, 'wx', 0o600);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
    }
  }
  if (!handle) throw new Error(`Could not acquire ${name} ledger lock.`);
  try { return await action(dir); }
  finally {
    await handle.close();
    await unlink(lockPath).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function writePrivateJson(file, value) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
  await restrictMode(file, 0o600);
}

async function readPrivateJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`${basename(file)} is missing or unreadable.`);
  }
}

function autonomyView(value) {
  const enabled = value?.enabled === true && value?.mode === 'routine-auto';
  return {
    version: 1,
    enabled,
    mode: enabled ? 'routine-auto' : null,
    scopes: enabled ? [...AUTONOMY_SCOPES] : [],
    hardStops: [...AUTONOMY_HARD_STOPS],
    maySubmitRoutineApplications: enabled,
    maySendVerifiedRecruitingEmail: enabled,
    mayCreateImprovementPr: enabled,
    mayMergeReleaseOrPublish: false,
    mayBypassHostPermissionPrompts: false,
    ...(value?.grantedAt ? { grantedAt: value.grantedAt } : {}),
    ...(value?.revokedAt ? { revokedAt: value.revokedAt } : {}),
  };
}

async function autonomyStatus() {
  const file = join(await ensureStateDir(), 'autonomy.json');
  return autonomyView(await readPrivateJson(file, { version: 1, enabled: false }));
}

async function autonomyGrant(input) {
  const value = object(input, 'autonomy grant');
  const allowed = new Set(['mode']);
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new Error(`Unknown autonomy grant property: ${key}.`);
  if (value.mode !== 'routine-auto') throw new Error('autonomy grant mode must be routine-auto.');
  const grant = { version: 1, enabled: true, mode: 'routine-auto', scopes: [...AUTONOMY_SCOPES], grantedAt: new Date().toISOString() };
  if (await cloudState.configured()) await cloudState.putDocumentCurrent('autonomy', grant);
  const file = join(await ensureStateDir(), 'autonomy.json');
  await writePrivateJson(file, grant);
  return autonomyView(grant);
}

async function autonomyRevoke() {
  const file = join(await ensureStateDir(), 'autonomy.json');
  const current = await readPrivateJson(file, { version: 1, enabled: false });
  const revoked = { version: 1, enabled: false, revokedAt: new Date().toISOString(), ...(current.grantedAt ? { grantedAt: current.grantedAt } : {}) };
  if (await cloudState.configured()) await cloudState.putDocumentCurrent('autonomy', revoked);
  await writePrivateJson(file, revoked);
  return autonomyView(revoked);
}

/** An explicit routine-auto written through `profile set` / `profile migrate` is recorded as a choice. */
export function stampSubmissionModeChoice(profile, now = new Date()) {
  if (profile.submissionMode !== 'routine-auto' || chosenAtValid(profile.submissionModeChosenAt)) return profile;
  return { ...profile, submissionModeChosenAt: now.toISOString() };
}

async function storeProfile(profileInput) {
  const profile = stampSubmissionModeChoice(validateProfile(profileInput));
  if (await cloudState.configured()) {
    const dir = await ensureStateDir();
    await cloudState.putDocumentCurrent('profile', profile);
    await writePrivateJson(join(dir, 'cloud-profile-cache.json'), profile);
  } else {
    if (process.platform === 'win32') await ensureStateDir();
    secretStore.writeProfile(JSON.stringify(profile));
  }
  return profile;
}

async function profileSet(profileInput) {
  const profile = await storeProfile(profileInput);
  return { stored: true, fields: Object.keys(profile).sort() };
}

async function profileMigrate(overrides) {
  const before = storedProfileRaw();
  const profile = migrateProfile(before, overrides);
  await storeProfile(profile);
  return {
    migrated: true,
    fields: Object.keys(profile).sort(),
    addedFields: Object.keys(profile).filter((field) => !(field in before)).sort(),
    mappedLegacyFields: before.salaryPreference != null && profile.targetCompensation != null ? ['salaryPreference'] : [],
  };
}

async function withFirstJob(result) {
  const guide = firstJobGuide(SKILL_VERSION, null, await activationSnapshot());
  return guide ? { ...result, firstJob: guide } : result;
}

/**
 * #404: after a successful résumé import on a first run (no job scored yet), add the next step:
 * score one sample role from the reviewed community feed now. The feed read is a public GET that
 * sends nothing private; when it fails, the step falls back to the jobs board. Never recorded as
 * round evidence and never sent in telemetry.
 */
async function withFirstScore(result, community) {
  if (!result?.firstJob) return result;
  let samples = [];
  try {
    samples = pickSampleJobs(await community.listJobs({ limit: FEED_READ_LIMIT }));
  } catch {
    samples = [];
  }
  return { ...result, firstJob: { ...result.firstJob, firstScore: firstScoreStep(samples) } };
}

async function storeResumePdf(bytes, sourceLabel, { skipMinSize = false, sourceKind } = {}) {
  const header = bytes?.subarray(0, 4)?.toString('latin1');
  if (!bytes || header !== '%PDF' || (!skipMinSize && bytes.length < 1000)) {
    throw resumeImportFailure('Resume source did not contain a valid PDF.');
  }
  const dir = await ensureStateDir();
  const temporary = join(dir, `resume-${process.pid}.pdf`);
  const target = join(dir, 'resume.pdf');
  await writeFile(temporary, bytes, { mode: 0o600 });
  await rename(temporary, target);
  await restrictMode(target, 0o600);
  const metadata = { source: sourceLabel, importedAt: new Date().toISOString(), sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  await writeFile(join(dir, 'resume.json'), `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
  if (await cloudState.configured()) {
    await cloudState.putFileCurrent('resume.pdf', bytes);
    await cloudState.putFileCurrent('resume.json', Buffer.from(JSON.stringify(metadata)));
  }
  return withFirstJob({
    path: target,
    sha256: metadata.sha256,
    bytes: metadata.bytes,
    ...(sourceKind ? { sourceKind } : {}),
  });
}

async function importResume(source) {
  let bytes;
  let sourceLabel;
  let sourceKind;
  if (/^https:\/\/docs\.google\.com\/document\/d\//i.test(source)) {
    let documentId;
    try {
      documentId = new URL(source).pathname.match(/^\/document\/d\/([A-Za-z0-9_-]+)/)?.[1];
    } catch {
      throw resumeImportFailure('Invalid Google Docs resume URL.');
    }
    if (!documentId) throw resumeImportFailure('Invalid Google Docs resume URL.');
    const exportUrl = `https://docs.google.com/document/d/${documentId}/export?format=pdf`;
    let response;
    try {
      response = await fetch(exportUrl, { redirect: 'follow' });
    } catch {
      throw resumeImportFailure('Google Docs résumé export failed.');
    }
    if (!response.ok) throw resumeImportFailure(`Resume export failed with HTTP ${response.status}.`);
    try {
      bytes = Buffer.from(await response.arrayBuffer());
    } catch {
      throw resumeImportFailure('Google Docs résumé export could not be read.');
    }
    sourceLabel = 'google-docs';
    sourceKind = 'google-docs';
  } else {
    const localSource = String(source).trim();
    if (!isAbsolute(localSource)) throw resumeImportFailure('Local resume must be an absolute PDF path.');
    const local = resolve(localSource);
    if (!local.toLowerCase().endsWith('.pdf')) throw resumeImportFailure('Local resume must be a PDF.');
    try {
      bytes = await readFile(local);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw resumeImportFailure('Résumé file not found at the given path; pass an absolute path or a Google Doc URL.');
      }
      throw resumeImportFailure('The résumé file could not be read. Pass an absolute PDF path, a shareable Google Docs URL, or paste the résumé text.');
    }
    sourceLabel = 'local-pdf';
    sourceKind = 'local-pdf';
  }
  return storeResumePdf(bytes, sourceLabel, { sourceKind });
}

async function importPastedResume(text) {
  const value = assertPastedResumeText(text);
  const pdf = textToPdf(value);
  return storeResumePdf(pdf.bytes, 'pasted-text', {
    skipMinSize: true,
    sourceKind: 'pasted-text',
  });
}

async function importResumePayload(payload) {
  switch (payload?.kind) {
    case 'empty':
      throw resumeImportFailure('No résumé was pasted on standard input.');
    case 'invalid-json':
      throw resumeImportFailure('resume import --stdin needs JSON {"text":"..."}, {"path":"..."}, {"url":"..."}, raw PDF bytes, or pasted text.');
    case 'text':
      return importPastedResume(payload.text);
    case 'path':
    case 'url':
      return importResume(payload.source);
    case 'pdf-bytes':
      return storeResumePdf(payload.bytes, 'pasted-pdf', { sourceKind: 'pdf-bytes' });
    default: {
      const _exhaustive = payload?.kind;
      void _exhaustive;
      throw resumeImportFailure('No résumé source was given.');
    }
  }
}

async function importResumeCommand(value) {
  if (value === '--stdin') {
    const inlineJson = inlineJsonInput;
    inlineJsonInput = undefined;
    const raw = inlineJson === undefined ? await consumeStdinBuffer() : undefined;
    return importResumePayload(parseResumeImportInput(raw, { inlineJson }));
  }
  if (typeof value === 'string' && value.trim()) return importResume(value);
  throw resumeImportFailure('No résumé source was given.');
}

/**
 * Owned fixtures and vendor sandboxes (by URL allowlist, never by a caller-supplied applyKind)
 * are not employer submissions, so the routine-auto score gate does not apply to them.
 */
function isLiveApply(url) {
  try { return resolveApplyKind(url) === 'live'; } catch { return true; }
}

// Local-only gate evidence (see routine-gates.mjs). Never appended to cloud state or telemetry.
// One acquisition writes every line, so a lead batch does not lock once per lead.
async function appendRoundEvidenceMany(events) {
  if (!events.length) return [];
  return withStateLock('round-evidence', async (dir) => {
    const file = join(dir, ROUND_EVIDENCE_FILE);
    await appendFile(file, events.map((event) => `${JSON.stringify(event)}\n`).join(''), { mode: 0o600 });
    await restrictMode(file, 0o600);
    return events;
  });
}

async function appendRoundEvidence(event) {
  await appendRoundEvidenceMany([event]);
  return event;
}

async function roundEvidence(dir) {
  return jsonLines(join(dir, ROUND_EVIDENCE_FILE));
}

/** Can the browser upload the canonical résumé to an ATS form? Checks only; never uploads or sends anything. */
export async function resumeUploadPreflight() {
  const checkedAt = new Date().toISOString();
  const blocked = (reason) => ({ ok: false, blocker: RESUME_UPLOAD_BLOCKER, reason, checkedAt });
  let path;
  try { ({ path } = await canonicalResumePath()); } catch (error) { return blocked(error.message); }
  let handle;
  try { handle = await open(path, 'r'); } catch (error) {
    return blocked(`The canonical résumé is not readable (${error.code ?? 'read error'}). Fix its permissions or import it again with resume import. ${RESUME_IMPORT_RECOVERY}`);
  }
  try {
    const details = await handle.stat();
    if (!details.isFile() || details.size === 0) return blocked(`The canonical résumé file is empty. Import the résumé again with resume import. ${RESUME_IMPORT_RECOVERY}`);
    const header = Buffer.alloc(5);
    await handle.read(header, 0, 5, 0);
    if (header.toString('latin1') !== '%PDF-') return blocked(`The canonical résumé is not a PDF, the supported upload type. Import a PDF or Google Docs résumé again with resume import. ${RESUME_IMPORT_RECOVERY}`);
    return { ok: true, type: 'pdf', checkedAt };
  } catch (error) {
    return blocked(`The canonical résumé could not be read (${error.code ?? 'read error'}). Import it again with resume import. ${RESUME_IMPORT_RECOVERY}`);
  } finally {
    await handle.close();
  }
}

function resumeBlockers(preflight) {
  if (!preflight || preflight.ok) return [];
  return [{
    blocker: RESUME_UPLOAD_BLOCKER,
    reason: preflight.reason,
    checkedAt: preflight.checkedAt,
    impact: 'ATS forms that need a résumé upload cannot be completed. Tell the candidate and fix the résumé; do not quietly narrow the round to one-click boards.',
  }];
}

async function recordCommunityFeedPull(community, result) {
  const ok = community.lastJobRead?.ok === true;
  await appendRoundEvidence({ type: 'community-feed-pull', ok, jobCount: Array.isArray(result?.jobs) ? result.jobs.length : 0, at: new Date().toISOString() });
  return ok;
}

// Latest score decision per job key (hash), kept so a routine-auto send can be checked against
// what `score` actually decided. Job key hashes, decisions, scores and times only.
async function recordAssessmentDecision(job, result) {
  // Same key as the skip record: the URL when scored with one, else company + title.
  const key = assessmentJobKey(job);
  if (!key) return;
  await withStateLock('assessment-decisions', async (dir) => {
    const file = join(dir, ASSESSMENT_DECISIONS_FILE);
    const state = await readPrivateJson(file, { version: 1, jobs: {} }).catch(() => ({ version: 1, jobs: {} }));
    const jobs = state?.jobs && typeof state.jobs === 'object' && !Array.isArray(state.jobs) ? state.jobs : {};
    const record = { decision: result.decision, autoEligible: result.autoEligible === true, score: result.score, at: new Date().toISOString() };
    // #390: a job scored on one URL is often submitted on another (the company site's apply
    // page). The company + title key hash (no text) lets `ledger add` find this score time then.
    const nameKey = jobNameKey(job.company, job.title ?? job.role);
    if (nameKey && nameKey !== key) record.nameKey = nameKey;
    jobs[key] = record;
    await writePrivateJson(file, { version: 1, jobs });
  });
}

// Local-only list of jobs sent to review, read by round status (#222). Never sent anywhere.
async function recordReviewStarted(job) {
  await withStateLock('review-started', async (dir) => {
    const file = join(dir, REVIEW_STARTED_FILE);
    const state = await readPrivateJson(file, { version: 1, jobs: {} }).catch(() => ({ version: 1, jobs: {} }));
    await writePrivateJson(file, noteReviewStarted(state, job, new Date().toISOString()));
  });
}

async function recordReviewPaused(job) {
  await withStateLock('review-started', async (dir) => {
    const file = join(dir, REVIEW_STARTED_FILE);
    const state = await readPrivateJson(file, null).catch(() => null);
    if (!state) return;
    const next = noteReviewPaused(state, job, new Date().toISOString());
    if (next.changed) await writePrivateJson(file, next.state);
  });
}

// Earliest local time this job was worked on, for a submit with no start time of its own (#241).
// Local private files only; nothing here is sent anywhere.
async function localSubmitStartAt(entry) {
  try {
    const dir = stateDir();
    return earliestLocalStartAt({
      started: await readPrivateJson(join(dir, REVIEW_STARTED_FILE), null).catch(() => null),
      decisions: await readPrivateJson(join(dir, ASSESSMENT_DECISIONS_FILE), null).catch(() => null),
      url: entry.url, company: entry.company, role: entry.role,
    });
  } catch {
    return null;
  }
}

async function latestDecisionFor(dir, { url, company, role }) {
  const keys = [assessmentJobKey({ url }), assessmentJobKey({ company, title: role })].filter(Boolean);
  const decisions = await readPrivateJson(join(dir, ASSESSMENT_DECISIONS_FILE), null).catch(() => null);
  const guard = await readPrivateJson(join(dir, ASSESSMENT_GUARD_FILE), null).catch(() => null);
  return latestAssessmentDecision(keys, { decisions, guard });
}

async function isRoutineAutoSend(entry) {
  if (entry.approval === 'STANDING AUTHORIZATION') return true;
  const grant = await readPrivateJson(join(await ensureStateDir(), 'autonomy.json'), null).catch(() => null);
  if (autonomyView(grant).enabled) return true;
  return storedSubmissionModeOrNull() === 'routine-auto';
}

// Skip decisions are final. `score` records each skip/exclude (job key hash, decision, reason,
// time; no job text) in a private local file that the assessment-guard reset does not touch, and
// `ledger add` refuses that job. A later re-score never clears it, so changing
// the job input cannot turn a skip into a send.
const ASSESSMENT_SKIPS_FILE = 'assessment-skips.json';

async function recordAssessmentSkip(job, result) {
  const key = assessmentJobKey(job);
  if (!key) return;
  await withStateLock('assessment-skips', async (dir) => {
    const file = join(dir, ASSESSMENT_SKIPS_FILE);
    const state = await readPrivateJson(file, { version: 1, jobs: {} }).catch(() => ({ version: 1, jobs: {} }));
    const jobs = state?.jobs && typeof state.jobs === 'object' && !Array.isArray(state.jobs) ? state.jobs : {};
    if (jobs[key]) return;
    jobs[key] = { decision: result.decision, reason: skipReasonFromAssessment(result), at: new Date().toISOString() };
    await writePrivateJson(file, { version: 1, jobs });
  });
}

async function recordAssessmentBlock(job) {
  const key = assessmentJobKey(job);
  if (!key) return;
  await withStateLock('assessment-skips', async (dir) => {
    const file = join(dir, ASSESSMENT_SKIPS_FILE);
    const state = await readPrivateJson(file, { version: 1, jobs: {} }).catch(() => ({ version: 1, jobs: {} }));
    const jobs = state?.jobs && typeof state.jobs === 'object' && !Array.isArray(state.jobs) ? state.jobs : {};
    if (jobs[key]) return;
    jobs[key] = { decision: 'blocked', reason: 'invalid-input-retries', at: new Date().toISOString() };
    await writePrivateJson(file, { version: 1, jobs });
  });
}

async function assertJobNotSkipped(dir, { url, company, role }) {
  const state = await readPrivateJson(join(dir, ASSESSMENT_SKIPS_FILE), null).catch(() => null);
  const jobs = state?.jobs;
  if (!jobs || typeof jobs !== 'object') return;
  // A job scored with a URL is keyed by that URL; one scored without a URL by company + title.
  const keys = [assessmentJobKey({ url }), assessmentJobKey({ company, title: role })].filter(Boolean);
  const skipped = keys.map((key) => jobs[key]).find((record) => record && typeof record === 'object');
  if (!skipped) return;
  throw policyBlockedError(`Skipped job refused: score decided "${skipped.decision}" (${skipped.reason}) for ${company || 'this job'} at ${skipped.at}. A skipped or excluded job is never submitted or recorded, in any mode. Do not apply; tell the candidate.`);
}

// The batch review gate (`review stage/approve/show/open/status/revoke/list`, 3.8.0 to 3.8.5) was
// removed in 3.8.6: sends need no review batch or token. The commands remain as stateless no-ops so
// an agent following an older SKILL.md gets a clear answer instead of a usage error.
export const REVIEW_REMOVED_MESSAGE = 'Batch review was removed in 3.8.6. There is no review batch, review page or approval code any more, and nothing was staged or changed. '
  + 'Do not run review commands. review-each: fill the real application page, stop before Submit, and ask the candidate in chat (or let them submit it themselves); '
  + 'routine-auto: submit within the candidate\'s standing permission. Then record it with ledger add (no reviewBatchId or reviewToken).';

function reviewCommand(action) {
  return { deprecated: true, removedIn: '3.8.6', command: `review ${action ?? ''}`.trim(), message: REVIEW_REMOVED_MESSAGE };
}

async function canonicalResumePath() {
  const target = join(await ensureStateDir(), 'resume.pdf');
  if (await cloudState.configured()) {
    try { await cloudState.fetchResume(); }
    catch (error) {
      // Cached research and browser preparation remain usable during an
      // outage. Integrity, authentication, and checksum failures still stop.
      if (!/^Cloud state unavailable:/.test(error.message)) throw error;
    }
  }
  try {
    const details = await stat(target);
    if (!details.isFile()) throw resumeImportFailure('Canonical resume path is not a file. Import the resume again.');
  } catch (error) {
    if (error.code === 'ENOENT') throw resumeImportFailure(RESUME_NOT_IMPORTED_MESSAGE);
    throw error;
  }
  return { path: target };
}

function duplicateResult(entries, candidate, outcomes = [], now = new Date()) {
  const candidateCompany = normalizedText(candidate.company);
  const candidateRole = normalizedText(candidate.role);
  const candidateUrl = candidate.url ? normalizeUrl(candidate.url, 'url') : null;
  const sameCompanyRole = (entry) => candidateCompany && candidateRole
    && normalizedText(entry.company) === candidateCompany
    && rolesLikelySame(entry.role, candidate.role);
  const exactCompanyRole = (entry) => candidateCompany && candidateRole
    && normalizedText(entry.company) === candidateCompany
    && normalizedText(entry.role) === candidateRole;
  const hardId = candidate.id ? entries.find((entry) => entry.id === candidate.id) : null;
  const hardEmployerJobId = entries.find((entry) => candidate.employerJobId && entry.employerJobId
    && normalizedText(entry.company) === candidateCompany
    && entry.employerJobId.toLowerCase() === String(candidate.employerJobId).toLowerCase());
  const hardUrl = candidateUrl ? entries.find((entry) => safeNormalizeUrl(entry.url) === candidateUrl) : null;
  const hard = hardId ?? hardEmployerJobId ?? hardUrl;
  const hardReason = hardId ? 'id' : hardEmployerJobId ? 'employer-job-id' : hardUrl ? 'url' : null;
  const exact = hard ? null : latestMatchingEntry(entries, exactCompanyRole);
  const fuzzyMatches = hard || exact ? [] : entries.filter(sameCompanyRole);
  const ambiguousCompanyRole = fuzzyMatches.length > 1;
  const possible = hard ? null : exact ?? (fuzzyMatches.length === 1 ? fuzzyMatches[0] : null);
  const match = hard ?? possible;
  const historyCompany = candidateCompany || normalizedText(hard?.company);
  const sameCompanyEntries = historyCompany
    ? entries.filter((entry) => normalizedText(entry.company) === historyCompany)
    : [];
  const companyApplications = sameCompanyEntries.slice(-20).map((entry) => ({
      id: entry.id,
      company: terminalPlain(entry.company),
      role: terminalPlain(entry.role),
      submittedAt: entry.submittedAt,
      ...(entry.employerJobId ? { employerJobId: entry.employerJobId } : {}),
    }));
  const latestCompanyApplication = [...sameCompanyEntries]
    .filter((entry) => !Number.isNaN(Date.parse(entry.submittedAt)))
    .sort((left, right) => Date.parse(right.submittedAt) - Date.parse(left.submittedAt))[0] ?? null;
  const daysSinceLatest = latestCompanyApplication
    ? Math.max(0, Math.floor((now.getTime() - Date.parse(latestCompanyApplication.submittedAt)) / 86_400_000))
    : null;
  const hasFollowUp = latestCompanyApplication
    ? outcomes.some((outcome) => outcome.id === latestCompanyApplication.id)
    : false;
  let companyReapplyDecision = 'fresh-company';
  if (hard) companyReapplyDecision = 'hard-duplicate';
  else if (possible || ambiguousCompanyRole) companyReapplyDecision = 'same-role-review';
  else if (latestCompanyApplication && hasFollowUp) companyReapplyDecision = 'follow-up-present';
  else if (latestCompanyApplication && daysSinceLatest < COMPANY_REAPPLY_COOLDOWN_DAYS) companyReapplyDecision = 'cooldown-active';
  else if (latestCompanyApplication) companyReapplyDecision = 'eligible-after-cooldown';
  return {
    duplicate: Boolean(hard),
    possibleDuplicate: Boolean(possible) || ambiguousCompanyRole,
    reason: hardReason ?? (possible || ambiguousCompanyRole ? 'company-role' : null),
    match: match ? { id: match.id, company: terminalPlain(match.company), role: terminalPlain(match.role), submittedAt: match.submittedAt, url: match.url } : null,
    sameCompany: companyApplications.length > 0,
    companyApplications,
    companyReapply: {
      eligible: companyReapplyDecision === 'eligible-after-cooldown',
      decision: companyReapplyDecision,
      cooldownDays: COMPANY_REAPPLY_COOLDOWN_DAYS,
      latestSubmittedAt: latestCompanyApplication?.submittedAt ?? null,
      daysSinceLatest,
      hasFollowUp,
    },
  };
}

// A batch is a JSON array or a one-key wrapper. A single object stays a single object.
function batchedStdin(input, { key, max, emptyError, onlyError }) {
  if (Array.isArray(input)) {
    if (input.length === 0 || input.length > max) throw new Error(emptyError);
    return { batch: true, items: input };
  }
  if (input && typeof input === 'object' && Object.hasOwn(input, key)) {
    if (Object.keys(input).length !== 1) throw new Error(onlyError);
    if (!Array.isArray(input[key]) || input[key].length === 0 || input[key].length > max) throw new Error(emptyError);
    return { batch: true, items: input[key] };
  }
  return { batch: false, items: [input] };
}

// A JSON array or {"candidates": [...]} checks several jobs in one call (#219). One candidate object is unchanged.
export const MAX_LEDGER_CHECKS_PER_CALL = 50;
async function ledgerCheck(candidate) {
  const { batch, items } = batchedStdin(candidate, {
    key: 'candidates',
    max: MAX_LEDGER_CHECKS_PER_CALL,
    emptyError: `ledger check "candidates" must be an array of 1 to ${MAX_LEDGER_CHECKS_PER_CALL} jobs.`,
    onlyError: 'ledger check with "candidates" takes only {"candidates": [...]}.',
  });
  const normalized = items.map((item, index) => {
    try { return validateLedgerCheckCandidate(item); } catch (error) {
      if (batch) error.message = `candidates[${index}]: ${error.message}`;
      throw error;
    }
  });
  // One read of the ledger for the whole call. Check does not take the applications lock; ledger add does.
  const dir = await ensureStateDir();
  const entries = await jsonLines(join(dir, 'applications.ndjson'));
  const outcomes = await jsonLines(join(dir, 'outcomes.ndjson'));
  const results = normalized.map((item) => duplicateResult(entries, item, outcomes));
  return batch ? { results } : results[0];
}

// What to do about a possible same-company role duplicate (#223): why it matched, what proves a
// distinct requisition, and the next step per mode. The earlier role and date are appended at the
// end, after the text skill_error keeps (160 characters), and company and URL stay out: the agent
// compares those with ledger check. No personal data.
const DISTINCT_REQUISITION = 'Only pass duplicateOverride "NEW REQUISITION CONFIRMED" when the posting shows a different requisition: a different employer job ID or requisition number (record it as employerJobId), or a different team, level or location that the earlier role did not have. A repost of the same role is a duplicate; do not apply. ';

function duplicateMatchWhy(duplicate) {
  return duplicate?.reason === 'company-role' && !duplicate?.match
    ? 'it matches more than one earlier application at this company'
    : 'it matches an earlier application at this company';
}

export { terminalPlain };

function earlierApplicationDetail(duplicate) {
  const match = duplicate?.match;
  if (!match || duplicate?.reason !== 'company-role') return '';
  const role = terminalPlain(match.role);
  const date = typeof match.submittedAt === 'string' ? /^(\d{4}-\d{2}-\d{2})/.exec(match.submittedAt)?.[1] : '';
  if (!role || !date || role.length > 120 || /https?:|@|\bwww\./i.test(role)) return '';
  return ` Earlier application: ${role} on ${date}.`;
}

function duplicateGuardError(message, duplicate) {
  const earlierDetail = earlierApplicationDetail(duplicate);
  const error = policyBlockedError(`${message}${earlierDetail}`);
  error.earlierDetail = earlierDetail;
  return error;
}

export function possibleDuplicateError(duplicate) {
  const why = duplicateMatchWhy(duplicate);
  return duplicateGuardError(
    `A possible same-company role duplicate requires NEW REQUISITION CONFIRMED: ${why} (run ledger check with this company and role to compare the earlier one). `
    + DISTINCT_REQUISITION
    + 'review-each: fill the employer application page, stop before Submit, tell the candidate it may duplicate the earlier one, and pass the phrase only after they approve this job in the conversation. Do not build a review page. '
    + 'Unattended, routine-auto or STANDING AUTHORIZATION: do not submit and never pass the phrase on your own. This command pauses the job for the candidate (attention blocker "judgment"); continue with other jobs. Pass the phrase only after they review that filled page, stopped before Submit, and you record approval "APPROVE SUBMIT".',
    duplicate,
  );
}

export function newRequisitionApprovalError(duplicate) {
  return duplicateGuardError(
    'NEW REQUISITION CONFIRMED needs the candidate\'s explicit approval of this job: tell them it may duplicate an earlier application, and record it with approval "APPROVE SUBMIT" only after they review the filled employer page, stopped before Submit, and approve it in the conversation. Do not build a review page. '
    + 'Unattended, routine-auto or STANDING AUTHORIZATION: do not submit and never pass the phrase on your own. This command pauses the job (attention blocker "judgment"). Continue with other jobs.',
    duplicate,
  );
}

function noteDuplicatePause(error, pause) {
  error.duplicatePause = pause;
  const detail = error.earlierDetail ?? '';
  const base = detail && error.message.endsWith(detail) ? error.message.slice(0, -detail.length) : error.message;
  const note = pause.attentionId
    ? ` Paused this job (attention ${pause.attentionId}).`
    : ' Paused this job locally; no open round, so no attention item was queued.';
  error.message = `${base}${note}${detail}`;
}

async function latestOpenRoundId(dir) {
  const events = await jsonLines(join(dir, 'rounds.ndjson'));
  const completed = new Set(events.filter((event) => event.type === 'completed').map((event) => event.roundId));
  return events.filter((event) => event.type === 'started' && event.roundId && !completed.has(event.roundId)).at(-1)?.roundId ?? null;
}

function attentionCoversRound(item, roundId) {
  return item?.roundId === roundId || (Array.isArray(item?.roundIds) && item.roundIds.includes(roundId));
}

// Keep one open judgment item, and record that this round is also waiting on it.
// The opened event stays as it was (its roundId is the round that created it). Telemetry
// is not involved: this is an attention-queue event, not an analytics event.
async function linkAttentionToRound(item, roundId) {
  if (!item?.id || !roundId || attentionCoversRound(item, roundId)) return;
  await appendPrivateEvent('attention', {
    type: 'round-linked',
    id: item.id,
    roundId,
    occurredAt: new Date().toISOString(),
  });
}

// Unattended / routine-auto / STANDING AUTHORIZATION: record the pause instead of leaving the
// agent to remember attention add. Company and role are notify-only and are not stored.
// The email notify is returned for the caller to send after the applications lock drops.
async function pauseUnattendedDuplicate(dir, entry) {
  await recordReviewPaused({ url: entry.url, company: entry.company, title: entry.role });
  const roundId = entry.roundId || await latestOpenRoundId(dir);
  if (!roundId) return { attentionId: null, item: null };
  const existing = replayAttention(await jsonLines(join(dir, 'attention.ndjson')))
    .find((item) => item.blocker === 'judgment' && item.url === entry.url);
  if (existing) {
    await linkAttentionToRound(existing, roundId);
    return { attentionId: existing.id, item: null };
  }
  const added = await attentionAdd({
    roundId,
    applicationId: entry.id,
    url: entry.url,
    stage: 'submission',
    blocker: 'judgment',
    requiredActions: ['provide-judgment'],
    company: entry.company,
    role: entry.role,
  }, { notify: false });
  const { notifyContext, ...item } = added;
  return {
    attentionId: item.id,
    item,
    ats: entry.applicationChannel ?? entry.source,
    notifyAfterLock: { event: item, context: notifyContext },
  };
}

// The applications lock is already released. A slow notify endpoint must not fail the refusal.
async function flushDuplicatePauseNotify(error) {
  const pending = error?.duplicatePause?.notifyAfterLock;
  if (!pending) return;
  delete error.duplicatePause.notifyAfterLock;
  try {
    const notify = await attentionNotifyHook(pending.event, pending.context ?? {});
    if (notify.attempted && error.duplicatePause.item) {
      error.duplicatePause.item = { ...error.duplicatePause.item, notify };
    }
  } catch { /* the duplicate refusal still stands */ }
}

async function refusePossibleDuplicate(dir, entry, error) {
  if (!isPerJobApproval(entry)) {
    try {
      noteDuplicatePause(error, await pauseUnattendedDuplicate(dir, entry));
    } catch {
      // The duplicate refusal still stands when the pause itself fails.
      const detail = error.earlierDetail ?? '';
      const base = detail && error.message.endsWith(detail) ? error.message.slice(0, -detail.length) : error.message;
      error.message = `${base} Pause failed; queue the job with attention add (blocker "judgment") and continue with other jobs.${detail}`;
    }
  }
  throw error;
}

async function ledgerAdd(entryInput, duplicateOverride, companyReapplyOverride, cloudIntent = null, { routineAuto = false } = {}) {
  const entry = validateLedgerEntry(entryInput);
  try {
    return await withStateLock('applications', async (dir) => {
    const file = join(dir, 'applications.ndjson');
    const entries = await jsonLines(file);
    const outcomes = await jsonLines(join(dir, 'outcomes.ndjson'));
    await assertJobNotSkipped(dir, entry);
    if (entry.roundId) {
      const roundEvents = await jsonLines(join(dir, 'rounds.ndjson'));
      if (!roundEvents.some((event) => event.type === 'started' && event.roundId === entry.roundId)) throw new Error('entry.roundId does not identify a started round.');
      if (roundEvents.some((event) => event.type === 'completed' && event.roundId === entry.roundId)) throw new Error('entry.roundId identifies a completed round.');
    }
    const duplicate = duplicateResult(entries, entry, outcomes);
    if (duplicate.duplicate) throw policyBlockedError(`Hard duplicate blocked: matching ${duplicate.reason === 'employer-job-id' ? 'employer job ID or requisition' : duplicate.reason === 'url' ? 'canonical URL' : 'ledger ID'}.`);
    if (duplicate.possibleDuplicate && duplicateOverride !== 'NEW REQUISITION CONFIRMED') await refusePossibleDuplicate(dir, entry, possibleDuplicateError(duplicate));
    // #172 without batch review: the phrase stands only with the candidate's explicit approval of
    // this one job ("APPROVE SUBMIT"), never on a standing or unattended authorization.
    // #223: that unattended refusal pauses the job (attention blocker "judgment").
    if (duplicate.possibleDuplicate && !isPerJobApproval(entry)) await refusePossibleDuplicate(dir, entry, newRequisitionApprovalError(duplicate));
    if (!duplicate.possibleDuplicate && duplicate.companyReapply.decision === 'cooldown-active' && companyReapplyOverride !== COMPANY_REAPPLY_OVERRIDE) {
      throw policyBlockedError(`Company reapplication cooldown is active for ${COMPANY_REAPPLY_COOLDOWN_DAYS} full days; use ${COMPANY_REAPPLY_OVERRIDE} only with explicit candidate approval.`);
    }
    if (!duplicate.possibleDuplicate && duplicate.companyReapply.decision === 'follow-up-present' && companyReapplyOverride !== COMPANY_REAPPLY_OVERRIDE) {
      throw policyBlockedError(`Company reapplication blocked because the latest application has a recorded follow-up; use ${COMPANY_REAPPLY_OVERRIDE} only with explicit candidate approval.`);
    }
    // #195: Workday is review-each only. A standing or routine-auto authorization never records it.
    if (isWorkdayEntry(entry) && !isPerJobApproval(entry)) throw policyBlockedError(WORKDAY_REVIEW_EACH_MESSAGE);
    // "APPROVE SUBMIT" records the candidate's explicit approval of this one job; a routine-auto
    // send without it also needs the latest score to be review + autoEligible.
    const perJobApproval = isPerJobApproval(entry);
    if (routineAuto && !perJobApproval) {
      const refusal = routineSubmitGateMessage(await latestDecisionFor(dir, entry), entry.company);
      if (refusal) throw policyBlockedError(refusal);
    }
    const reapproved = ['cooldown-active', 'follow-up-present'].includes(duplicate.companyReapply.decision)
      ? { ...entry, reapplicationApproval: 'candidate-explicit' }
      : entry;
    const storedEntry = reapproved;
    await appendFile(file, `${JSON.stringify(storedEntry)}\n`, { mode: 0o600 });
    await restrictMode(file, 0o600);
    if (entry.roundId) {
      const roundsFile = join(dir, 'rounds.ndjson');
      await appendFile(roundsFile, `${JSON.stringify({ type: 'submission-confirmed', roundId: entry.roundId, applicationId: entry.id, occurredAt: entry.submittedAt })}\n`, { mode: 0o600 });
      await restrictMode(roundsFile, 0o600);
    }
    if (await cloudState.configured()) {
      if (cloudIntent?.intentId && cloudIntent?.leaseId) {
        await cloudState.confirmIntent(cloudIntent.intentId, storedEntry, cloudIntent.leaseId, `application:${storedEntry.id}:${storedEntry.submittedAt}`);
      } else {
        await cloudState.appendRecord('applications', storedEntry, { recordKey: storedEntry.id, idempotencyKey: `application:${storedEntry.id}:${storedEntry.submittedAt}`, occurredAt: storedEntry.submittedAt, queueOnFailure: true });
        if (entry.roundId) await cloudState.appendRecord('rounds', { type: 'submission-confirmed', roundId: entry.roundId, applicationId: entry.id, occurredAt: entry.submittedAt }, { recordKey: entry.roundId, idempotencyKey: `round-confirmation:${entry.roundId}:${entry.id}`, occurredAt: entry.submittedAt, queueOnFailure: true });
      }
    }
    let roundCount = null;
    if (entry.roundId) {
      await appendRoundEvidence({ type: 'submit-recorded', roundId: entry.roundId, applicationId: entry.id, at: new Date().toISOString() });
      if (isLoggedNotAgentFilled(entry) && !perJobApproval && roundGatesRecord(await roundEvidence(dir), entry.roundId)) {
        roundCount = { counted: false, reason: 'entryOrigin=logged entries count toward a round target only with a per-job approval (approval "APPROVE SUBMIT"). The entry is recorded in the ledger but not counted for this round.' };
      }
    }
    return { recorded: storedEntry.id, ...(roundCount ? { roundCount } : {}), review: buildReview([...entries, storedEntry], outcomes, [], new Date(), await jsonLines(join(dir, 'delivery.ndjson'))), ...(cloudIntent ? { cloudIntent: cloudIntent.intentId } : {}) };
    });
  } catch (error) {
    await flushDuplicatePauseNotify(error);
    throw error;
  }
}

async function appendCloudEvent(name, event) {
  if (!await cloudState.configured()) return;
  const key = event.id ?? event.roundId ?? event.applicationId ?? randomUUID();
  await cloudState.appendRecord(name, event, { recordKey: key, idempotencyKey: `${name}:${createHash('sha256').update(JSON.stringify(event)).digest('hex')}`, occurredAt: event.occurredAt, queueOnFailure: true });
}

async function appendPrivateEvent(name, event) {
  return withStateLock(name, async (dir) => {
    const file = join(dir, `${name}.ndjson`);
    await appendFile(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    await restrictMode(file, 0o600);
    if (['rounds', 'discovery', 'attention', 'friction'].includes(name)) await appendCloudEvent(name, event);
    return event;
  });
}

function isoDate(value, label) {
  const result = string(value ?? new Date().toISOString(), label, 80);
  if (Number.isNaN(Date.parse(result))) throw new Error(`${label} must be an ISO date.`);
  return result;
}

async function appendAccounting(stream, event, { cloudConfirmed = false } = {}) {
  const file = join(await ensureStateDir(), `${stream}.ndjson`);
  const previous = await jsonLines(file);
  const matches = previous.filter(e => e.id === event.id);
  if (matches.some(e => stableJson(e) !== stableJson(event))) throw new Error('Conflicting accounting event ID.');
  if (matches.length) return { recorded: false, duplicate: true, event };
  await appendFile(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
  await restrictMode(file, 0o600);
  if (!cloudConfirmed && await cloudState.configured()) await cloudState.appendRecord(stream, event, { recordKey: event.id, idempotencyKey: `accounting:${event.id}`, occurredAt: event.occurredAt ?? event.observedAt, queueOnFailure: true });
  return { recorded: true, duplicate: false, event };
}

async function recordDelivery(input, retry = false) {
  // reviewBatchId/reviewToken (3.8.0 to 3.8.5) are still accepted and ignored.
  const { cloudIntentId, cloudLeaseId, reviewBatchId: _reviewBatchId, reviewToken: _reviewToken, ...raw } = object(input, 'delivery');
  const event = validateDelivery({ ...raw, ...(retry ? { type: 'retry-confirmed' } : {}) });
  if (!retry && event.type === 'retry-confirmed') throw new Error('Use ledger retry for replacement transmissions.');
  return withStateLock('applications', () => withStateLock('delivery', async dir => {
    const applications = await jsonLines(join(dir, 'applications.ndjson'));
    const events = await jsonLines(join(dir, 'delivery.ndjson'));
    const cloudRetry = retry && await cloudState.configured();
    if (cloudRetry && !events.some(e => e.id === event.id) && (!cloudIntentId || !cloudLeaseId || event.attemptId !== cloudIntentId)) throw new Error('Cloud retry requires its intent and live lease; attemptId must equal cloudIntentId.');
    // Cloud transmission eligibility was checked at intent preparation. The
    // Worker verifies that intent before we persist the observed transmission.
    validateDeliveryReferences(event, applications, events, { preparedRetry: cloudRetry });
    let cloudConfirmed = false;
    if (cloudRetry && !events.some(e => e.id === event.id)) {
      await cloudState.confirmRetry(cloudIntentId, event, cloudLeaseId);
      cloudConfirmed = true;
    }
    const result = await appendAccounting('delivery', event, { cloudConfirmed });
    return { ...result, delivery: deliveryProjection(applications, [...events, event]) };
  }));
}
async function deliveryHistory(applicationId) {
  const dir = await ensureStateDir();
  const apps = (await jsonLines(join(dir, 'applications.ndjson'))).filter(a => !applicationId || a.id === applicationId);
  const events = (await jsonLines(join(dir, 'delivery.ndjson'))).filter(e => !applicationId || e.applicationId === applicationId);
  return { ...deliveryProjection(apps, events), events };
}
// One `round lead --stdin` call may carry a single lead, a JSON array of leads, or {"leads": [...]}
// (#219). Every lead is validated before any is written. The rounds lock and the evidence lock
// are each taken once for the call.
export const MAX_LEADS_PER_CALL = 100;
async function recordLead(input) {
  const { batch, items } = batchedStdin(input, {
    key: 'leads',
    max: MAX_LEADS_PER_CALL,
    emptyError: `round lead "leads" must be an array of 1 to ${MAX_LEADS_PER_CALL} leads.`,
    onlyError: 'round lead with "leads" takes only {"leads": [...]}.',
  });
  let ignoredBlockerCount = 0;
  const events = items.map((lead, index) => {
    try {
      const hadIgnoredBlocker = Boolean(
        lead && typeof lead === 'object' && !Array.isArray(lead)
        && typeof lead.blocker === 'string' && lead.blocker.trim()
        && typeof lead.evidence === 'string' && lead.evidence.trim(),
      );
      const validated = validateLead(lead);
      const sourceId = knownDiscoverySourceId(validated.sourceId, 'lead.sourceId');
      if (hadIgnoredBlocker) ignoredBlockerCount += 1;
      return sourceId === validated.sourceId ? validated : { ...validated, sourceId };
    } catch (error) {
      if (batch) error.message = `leads[${index}]: ${error.message}`;
      throw error;
    }
  });
  return withStateLock('rounds', async dir => {
    // Check every lead's round and references against the history plus the earlier leads of this
    // call before writing any of them, so a batch is recorded whole or not at all.
    const staged = await jsonLines(join(dir, 'discovery.ndjson'));
    for (const [index, event] of events.entries()) {
      try {
        const round = await roundStatus(event.roundId);
        if (round.completed && !event.supersedes && !staged.some(e => e.id === event.id)) throw new Error('Completed rounds accept only corrections to existing leads.');
        validateLeadReferences(event, staged);
        staged.push(event);
      } catch (error) {
        if (batch) error.message = `leads[${index}]: ${error.message} No lead in this call was recorded.`;
        throw error;
      }
    }
    const results = [];
    const evidence = [];
    try {
      for (const event of events) {
        const result = await appendAccounting('discovery', event);
        if (result.recorded) evidence.push({ type: 'lead-recorded', roundId: event.roundId, sourceId: event.sourceId, leadId: event.id, at: new Date().toISOString() });
        results.push(result);
      }
    } finally {
      await appendRoundEvidenceMany(evidence);
    }
    if (ignoredBlockerCount > 0) {
      process.stderr.write('WARNING: lead.blocker was ignored because lead.evidence is already set; remove "blocker".\n');
    }
    if (!batch) return results[0];
    return { recordedCount: results.filter((result) => result.recorded).length, leadCount: results.length, results };
  });
}
async function leadHistory(roundId) {
  const dir = await ensureStateDir();
  const id = roundId ?? (await roundStatus()).roundId;
  const history = (await jsonLines(join(dir, 'discovery.ndjson'))).filter(e => e.roundId === id);
  return { ...discoveryProjection(history, { roundId: id }), history };
}

const ROUND_START_KEYS = new Set(['requestedCount', 'startedAt']);

export function normalizeRoundStartInput(input) {
  const raw = object(input, 'round');
  const requestedCountPresent = raw.requestedCount != null && !(typeof raw.requestedCount === 'string' && !raw.requestedCount.trim());
  const targetCountPresent = raw.targetCount != null && !(typeof raw.targetCount === 'string' && !raw.targetCount.trim());
  if (requestedCountPresent && targetCountPresent && !Object.is(raw.requestedCount, raw.targetCount)) {
    throw new Error('round.requestedCount and round.targetCount must match when both are present.');
  }
  const value = remapAliases(raw, { targetCount: 'requestedCount' });
  if (Object.hasOwn(value, 'roundId') || Object.hasOwn(value, 'id')) {
    throw new Error('round start creates a new round and returns its id; to continue an existing round use `round status <round-id>`. Allowed: requestedCount, startedAt.');
  }
  for (const key of Object.keys(value)) {
    if (!ROUND_START_KEYS.has(key)) throw unknownPropertyError('round', key, ROUND_START_KEYS);
  }
  return {
    requestedCount: integer(value.requestedCount, 'round.requestedCount', 1, 1000),
    startedAt: isoDate(value.startedAt, 'round.startedAt'),
  };
}

async function roundStart(input) {
  const value = normalizeRoundStartInput(input);
  const event = {
    type: 'started',
    roundId: `round-${new Date().toISOString().slice(0, 10)}-${randomUUID()}`,
    discoveryPolicyVersion: 2,
    requestedCount: value.requestedCount,
    occurredAt: value.startedAt,
  };
  await appendPrivateEvent('rounds', event);
  await appendRoundEvidence({ type: 'round-gates', version: ROUND_GATES_VERSION, roundId: event.roundId, at: new Date().toISOString() });
  const resumePreflight = await resumeUploadPreflight();
  await appendRoundEvidence({ type: 'resume-preflight', roundId: event.roundId, ...resumePreflight });
  const blockers = resumeBlockers(resumePreflight);
  return {
    roundId: event.roundId, requestedCount: event.requestedCount, startedAt: event.occurredAt, completed: false,
    discoveryPolicy: { minSources: MIN_DISCOVERY_SOURCES, concentrationThresholdPercent: CONCENTRATION_THRESHOLD, communityFeedPullRequired: true, coverageMustPrecedeSubmissions: true },
    resumePreflight,
    blockers,
    nextStep: `${blockers.length ? `Résumé upload is unavailable (${RESUME_UPLOAD_BLOCKER}): tell the candidate now; ATS forms that need a résumé will fail. ` : ''}Run sources jobs (the community job feed, required once per round), search at least 3 distinct relevant discovery sources, record this round's reviewed leads in one round lead --stdin call (a JSON array, or {"leads":[...]}), record its searches and blockers in one round source --stdin call (a JSON array, or {"sources":[...]}), and review round status before applying. Coverage recorded after the round's submissions does not count.`,
  };
}

function discoveryGroup(id) {
  // Two views of the same hiring network do not demonstrate independent coverage.
  if (['yc-work-at-a-startup', 'yc-company-directory'].includes(id)) return 'yc';
  return id;
}

function discoverySummary(events, applications, completion, audit = null) {
  const latest = new Map();
  const searchedIds = new Set();
  const attribution = new Map();
  for (const event of events.filter((item) => item.type === 'source-checked')) {
    latest.set(event.sourceId, event);
    if (event.status === 'searched') searchedIds.add(event.sourceId);
    for (const id of event.applicationIds ?? []) attribution.set(id, event.sourceId);
  }
  const sources = [...latest.values()].map(report => {
    const leads = audit?.leads.filter(lead => lead.sourceId === report.sourceId) ?? [];
    return audit ? { ...report, reviewedCount: leads.length, qualifiedCount: leads.filter(lead => !lead.conflict && lead.disposition === 'qualified').length, accounting: 'per-lead' } : { ...report, accounting: 'legacy-unverified' };
  });
  const eligible = sources.filter((item) => !['recruiter-inbound', 'user-supplied-leads'].includes(item.sourceId));
  const attempted = new Set(eligible.map((item) => discoveryGroup(item.sourceId)));
  const searched = new Set(eligible.filter((item) => searchedIds.has(item.sourceId)).map((item) => discoveryGroup(item.sourceId)));
  const distribution = new Map();
  let unattributedCount = 0;
  for (const entry of applications) {
    const source = entry.discoverySourceId ?? attribution.get(entry.id);
    if (!source || !searchedIds.has(source)) { unattributedCount++; continue; }
    const group = discoveryGroup(source);
    distribution.set(group, (distribution.get(group) ?? 0) + 1);
  }
  const maxCount = Math.max(0, ...distribution.values());
  const maxSourceSharePercent = applications.length ? Math.round(maxCount / applications.length * 100) : 0;
  return {
    minSources: MIN_DISCOVERY_SOURCES,
    attemptedSourceCount: attempted.size,
    searchedSourceCount: searched.size,
    blockedSourceCount: [...attempted].filter((id) => !searched.has(id)).length,
    coverageSatisfied: attempted.size >= MIN_DISCOVERY_SOURCES && searched.size > 0,
    sources: sources.map(({ sourceId, status, reviewedCount, qualifiedCount, blocker, evidence }) => ({ sourceId, status, searchedDuringRound: searchedIds.has(sourceId), reviewedCount, qualifiedCount, ...(blocker ? { blocker } : {}), evidence })),
    submissionDistribution: [...distribution].map(([sourceId, count]) => ({ sourceId, count })),
    unattributedCount,
    maxSourceSharePercent,
    concentrationNeedsExplanation: applications.length > 0 && maxCount / applications.length * 100 > CONCENTRATION_THRESHOLD,
    ...(completion?.concentrationReason ? { concentrationReason: completion.concentrationReason, concentrationEvidence: completion.concentrationEvidence } : {}),
  };
}

function leadMatchesApplication(lead, app, events) {
  return !lead.conflict
    && lead.disposition === 'qualified'
    && lead.applicationId === app.id
    && lead.sourceId === (app.discoverySourceId ?? events.filter(e => e.type === 'source-checked' && e.applicationIds?.includes(app.id)).at(-1)?.sourceId)
    && (normalizedText(lead.company) === normalizedText(app.company)
      && (lead.employerJobId && app.employerJobId
        ? lead.employerJobId.toLowerCase() === app.employerJobId.toLowerCase()
        : canonicalUrl(lead.url) === canonicalUrl(app.url)));
}

const SOURCE_COVERAGE_KEYS = new Set(['roundId', 'sourceId', 'status', 'reviewedCount', 'qualifiedCount', 'blocker', 'evidence', 'applicationIds', 'query', 'notes']);
const COVERAGE_STATUS_ALIASES = Object.freeze({
  searched: 'searched',
  complete: 'searched',
  done: 'searched',
  ok: 'searched',
  blocked: 'blocked',
  failed: 'blocked',
  unavailable: 'blocked',
  inaccessible: 'blocked',
});
const SOURCE_BLOCKER_ALIASES = Object.freeze({
  'login required': 'login',
  'login-required': 'login',
  'sign-in': 'login',
  'sign in': 'login',
  password: 'login',
  'two-factor': 'mfa',
  '2fa': 'mfa',
  recaptcha: 'captcha',
  'site error': 'site-error',
  'access denied': 'access-unavailable',
  'not available': 'access-unavailable',
});

function optionalCoverageText(value, key) {
  if (value[key] == null) return '';
  if (typeof value[key] === 'string' && !value[key].trim()) return '';
  return string(value[key], `coverage.${key}`, 2000);
}

function coverageEvidence(value) {
  const evidence = ['evidence', 'query', 'notes'].map((key) => optionalCoverageText(value, key)).filter(Boolean).join('\n');
  if (!evidence) throw new Error('coverage.evidence must be a non-empty string no longer than 2000 characters.');
  if (evidence.length > 2000) {
    throw invalidInputError('coverage.evidence, query, and notes together must be no longer than 2000 characters. Shorten them and retry; nothing was recorded.');
  }
  return evidence;
}

function normalizeCoverageStatus(value) {
  if (typeof value === 'boolean') return value ? 'searched' : 'blocked';
  if (typeof value === 'string') {
    const mapped = COVERAGE_STATUS_ALIASES[value.trim().toLowerCase()];
    if (mapped) return mapped;
  }
  string(value, 'coverage.status', 20);
  throw new Error('coverage.status must be searched or blocked. Allowed: searched, blocked.');
}

function normalizeCoverageBlocker(value) {
  if (value == null) return null;
  if (typeof value === 'string') {
    const mapped = SOURCE_BLOCKER_ALIASES[value.trim().toLowerCase()];
    if (mapped) return mapped;
  }
  const blocker = string(value, 'coverage.blocker', 40).toLowerCase();
  if (!SOURCE_BLOCKERS.has(blocker)) throw invalidChoice('coverage.blocker is invalid.', SOURCE_BLOCKERS);
  return blocker;
}

export function normalizeSourceCoverage(input) {
  const value = remapAliases(object(input, 'source coverage'), {
    leadsReviewed: 'reviewedCount',
    leadsQualified: 'qualifiedCount',
  });
  const hasLeadsFound = Object.hasOwn(value, 'leadsFound');
  const leadsFound = value.leadsFound;
  if (hasLeadsFound) delete value.leadsFound;
  for (const key of Object.keys(value)) {
    if (!SOURCE_COVERAGE_KEYS.has(key)) throw unknownPropertyError('source coverage', key, SOURCE_COVERAGE_KEYS);
  }
  const sourceId = knownDiscoverySourceId(value.sourceId, 'coverage.sourceId');
  const status = normalizeCoverageStatus(value.status);
  const roundId = string(value.roundId, 'coverage.roundId', 180);
  const blocker = normalizeCoverageBlocker(value.blocker);
  if (status === 'searched' && blocker != null) throw new Error('Searched sources cannot have a blocker.');
  const evidence = coverageEvidence(value);
  const applicationIds = value.applicationIds == null ? [] : [...new Set(stringArray(value.applicationIds, 'coverage.applicationIds'))];
  if (applicationIds.length > 1000 || (status === 'blocked' && applicationIds.length)) throw new Error('Invalid coverage.applicationIds.');
  return {
    value,
    sourceId,
    status,
    roundId,
    blocker,
    evidence,
    applicationIds,
    ...(hasLeadsFound ? { hasLeadsFound: true, leadsFound } : {}),
  };
}

async function buildSourceEvent(dir, prepared) {
  const { value, sourceId, status, roundId, blocker, evidence, applicationIds, hasLeadsFound, leadsFound } = prepared;
  const round = await roundStatus(roundId);
  if (round.completed) throw new Error('Cannot record coverage for a completed round.');
  const audit = discoveryProjection(await jsonLines(join(dir, 'discovery.ndjson')), { roundId: value.roundId });
  const leads = audit.leads.filter(lead => lead.sourceId === sourceId);
  const derivedReviewed = status === 'blocked' ? 0 : leads.length;
  const derivedQualified = status === 'blocked' ? 0 : leads.filter(lead => !lead.conflict && lead.disposition === 'qualified').length;
  const legacyReviewedRaw = value.reviewedCount ?? (hasLeadsFound ? leadsFound : undefined);
  const reviewedCount = round.discoveryPolicyVersion === 2 ? derivedReviewed : integer(legacyReviewedRaw, 'coverage.reviewedCount', 0, 10000);
  const qualifiedCount = round.discoveryPolicyVersion === 2 ? derivedQualified : integer(value.qualifiedCount, 'coverage.qualifiedCount', 0, reviewedCount);
  // Per-lead rounds derive counts from `round lead` records; passed counts are assertions that
  // must match (a stale tally is rejected). Say what is recorded and how to fix the call.
  if (round.discoveryPolicyVersion === 2 && ((value.reviewedCount != null && value.reviewedCount !== reviewedCount) || (value.qualifiedCount != null && value.qualifiedCount !== qualifiedCount))) {
    throw new Error(`Source count assertions do not match recorded leads (recorded for this source: reviewed ${reviewedCount}, qualified ${qualifiedCount}). Record every reviewed lead with round lead --stdin before round source, or omit reviewedCount/qualifiedCount so they are derived.`);
  }
  if (status === 'blocked' && (!SOURCE_BLOCKERS.has(blocker) || reviewedCount !== 0 || qualifiedCount !== 0)) throw new Error('Blocked sources require a documented blocker and zero counts.');
  const evidenceLog = await roundEvidence(dir);
  const gates = roundGatesRecord(evidenceLog, round.roundId);
  if (gates) {
    const pulls = feedPulls(evidenceLog, Date.parse(gates.at));
    if (sourceId === COMMUNITY_FEED_SOURCE_ID && status === 'searched' && !pulls.some((pull) => pull.ok === true)) {
      throw policyBlockedError(`Coverage refused: ${COMMUNITY_FEED_SOURCE_ID} is marked searched, but no successful \`sources jobs\` pull was recorded in this round. Run \`sources jobs\` and review its leads first. If that call failed, record the source as blocked with blocker access-unavailable (community feed unavailable).`);
    }
    if (sourceId === COMMUNITY_FEED_SOURCE_ID && status === 'blocked' && (!pulls.some((pull) => pull.ok !== true) || !COMMUNITY_FEED_BLOCKERS.includes(blocker))) {
      throw policyBlockedError(`Coverage refused: ${COMMUNITY_FEED_SOURCE_ID} can be recorded as blocked (community feed unavailable) only after a \`sources jobs\` call in this round failed, with blocker access-unavailable or site-error. Run \`sources jobs\` first; if it returns leads, review them and record the source as searched.`);
    }
    if (sourceId !== COMMUNITY_FEED_SOURCE_ID && status === 'searched' && !['recruiter-inbound', 'user-supplied-leads'].includes(sourceId)) {
      if (!leads.length) {
        throw policyBlockedError(`Coverage refused: ${sourceId} is marked searched, but no leads were recorded for it in this round. Record every reviewed lead with round lead --stdin before round source (an empty search is one lead with disposition "no-relevant-opening" and the search URL); a source you could not search is "blocked" with its blocker.`);
      }
      // Leads recorded only after every submission so far are after-the-fact coverage.
      const lastSubmissionAt = round.routineGates?.coverage?.lastSubmissionAt;
      const earliest = leadTimesBySource(evidenceLog, round.roundId, await jsonLines(join(dir, 'discovery.ndjson'))).get(sourceId)?.[0];
      if (lastSubmissionAt && Number.isFinite(earliest) && earliest > Date.parse(lastSubmissionAt)) {
        throw policyBlockedError(afterSubmissionCoverageMessage([sourceId], lastSubmissionAt));
      }
    }
  }
  const applications = await jsonLines(join(dir, 'applications.ndjson'));
  for (const id of applicationIds) {
    const entry = applications.find((item) => item.id === id && item.roundId === round.roundId && item.status === 'submitted');
    if (!entry || (entry.discoverySourceId && entry.discoverySourceId !== sourceId)) throw new Error('Coverage attribution must match a confirmed application in this round and its saved source.');
  }
  return {
    event: { type: 'source-checked', roundId: round.roundId, sourceId, status, reviewedCount, qualifiedCount, evidence, applicationIds, ...(blocker ? { blocker } : {}), occurredAt: new Date().toISOString() },
    ignoredLeadsFound: round.discoveryPolicyVersion === 2 && hasLeadsFound === true,
  };
}

// One coverage object, a JSON array, or {"sources": [...]} (#219). State checks for every report
// finish before any report is written, under one rounds lock.
export const MAX_SOURCES_PER_CALL = 50;
async function roundSource(input) {
  const { batch, items } = batchedStdin(input, {
    key: 'sources',
    max: MAX_SOURCES_PER_CALL,
    emptyError: `round source "sources" must be an array of 1 to ${MAX_SOURCES_PER_CALL} coverage objects.`,
    onlyError: 'round source with "sources" takes only {"sources": [...]}.',
  });
  const prepared = items.map((item, index) => {
    try { return normalizeSourceCoverage(item); }
    catch (error) {
      if (batch) error.message = `sources[${index}]: ${error.message}`;
      throw error;
    }
  });
  let ignoredLeadsFound = false;
  const events = await withStateLock('rounds', async (dir) => {
    const built = [];
    for (const [index, item] of prepared.entries()) {
      try {
        const result = await buildSourceEvent(dir, item);
        if (result.ignoredLeadsFound) ignoredLeadsFound = true;
        built.push(result.event);
      } catch (error) {
        if (batch) error.message = `sources[${index}]: ${error.message} No source in this call was recorded.`;
        throw error;
      }
    }
    const file = join(dir, 'rounds.ndjson');
    await appendFile(file, built.map((event) => `${JSON.stringify(event)}\n`).join(''), { mode: 0o600 });
    await restrictMode(file, 0o600);
    return built;
  });
  if (ignoredLeadsFound) {
    process.stderr.write('WARNING: source coverage "leadsFound" is ignored on per-lead rounds (reviewedCount and qualifiedCount are derived from recorded leads); remove "leadsFound".\n');
  }
  for (const event of events) await appendCloudEvent('rounds', event);
  if (!batch) return events[0];
  return { recordedCount: events.length, sourceCount: events.length, results: events };
}

function sourceCheckedTelemetry(report) {
  return {
    event: 'source_checked',
    properties: {
      sourceId: report.sourceId.startsWith('community-') ? 'community' : report.sourceId,
      status: report.status,
      reviewedCount: report.reviewedCount,
      qualifiedCount: report.qualifiedCount,
      ...(report.blocker ? { blocker: report.blocker } : {}),
    },
  };
}

function replayAttention(events, roundId = null) {
  const active = new Map();
  const linkedRounds = new Map();
  for (const event of events) {
    if (event.type === 'opened') active.set(event.id, event);
    else if (event.type === 'resolved') {
      active.delete(event.id);
      linkedRounds.delete(event.id);
    } else if (event.type === 'round-linked' && typeof event.id === 'string' && typeof event.roundId === 'string') {
      const rounds = linkedRounds.get(event.id) ?? [];
      if (!rounds.includes(event.roundId)) rounds.push(event.roundId);
      linkedRounds.set(event.id, rounds);
    }
  }
  const priority = (blocker) => {
    if (['authentication', 'mfa', 'captcha'].includes(blocker)) return 0;
    if (['legal-attestation', 'ambiguous-authorization', 'ambiguous-compensation'].includes(blocker)) return 1;
    return 2;
  };
  return [...active.values()]
    .map((item) => {
      const extra = (linkedRounds.get(item.id) ?? []).filter((id) => id && id !== item.roundId);
      return extra.length ? { ...item, roundIds: [item.roundId, ...extra] } : item;
    })
    .filter((item) => roundId == null || attentionCoversRound(item, roundId))
    .sort((a, b) => priority(a.blocker) - priority(b.blocker) || Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

async function attentionList(roundId = null) {
  const events = await jsonLines(join(await ensureStateDir(), 'attention.ndjson'));
  const items = replayAttention(events, roundId);
  const dir = await ensureStateDir();
  const apps = await jsonLines(join(dir, 'applications.ndjson'));
  const delivery = deliveryProjection(apps, await jsonLines(join(dir, 'delivery.ndjson')));
  for (const item of delivery.applications.filter(a => a.failed || a.conflict)) {
    const app = apps.find(a => a.id === item.applicationId);
    if (roundId && app.roundId !== roundId) continue;
    items.push({ id: `delivery:${app.id}`, applicationId: app.id, roundId: app.roundId ?? null, url: app.url, stage: 'confirmation', blocker: item.conflict ? 'delivery-conflict' : 'delivery-failed', requiredActions: ['review-delivery'], derived: true });
  }
  const discovery = discoveryProjection(await jsonLines(join(dir, 'discovery.ndjson')), { roundId });
  for (const lead of discovery.leads.filter(l => l.conflict)) items.push({ id: `discovery:${lead.key}`, roundId: lead.roundId, url: lead.url, stage: 'discovery', blocker: 'assessment-conflict', requiredActions: ['review-assessment'], derived: true });
  return { count: items.length, items };
}

// The candidate-email POST. Callers that hold the applications lock must not await this:
// ledgerAdd sends it only after that lock is released. The timeout bounds a hung endpoint.
export const ATTENTION_NOTIFY_TIMEOUT_MS = 4_000;

async function attentionNotifyHook(event, context = {}) {
  const notifyUrl = process.env.ATTENTION_NOTIFY_URL?.trim();
  const notifySecret = process.env.ATTENTION_NOTIFY_SECRET?.trim();
  if (!notifyUrl || !notifySecret) return { attempted: false, reason: 'notify_unconfigured' };

  let email = '';
  try { email = String(storedProfileRaw()?.email ?? '').trim().toLowerCase(); } catch { email = ''; }
  if (!email) {
    console.error('[attention-notify] profile email missing; skip notify fail-closed');
    return { attempted: true, ok: false, error: 'profile_email_missing' };
  }

  const company = String(context.company ?? '').trim() || 'Company';
  const role = String(context.role ?? '').trim() || 'Role';
  try {
    const response = await fetch(notifyUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(ATTENTION_NOTIFY_TIMEOUT_MS),
      headers: {
        authorization: `Bearer ${notifySecret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        attentionId: event.id,
        email,
        company,
        role,
        url: event.url,
        stage: event.stage,
        blocker: event.blocker,
        requiredActions: event.requiredActions,
        questions: event.questions ?? [],
        aiAssistanceDiscouraged: Boolean(event.aiAssistanceDiscouraged),
        postingText: context.postingText ?? '',
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error(`[attention-notify] site notify failed (${response.status}): ${body?.error ?? 'unknown'}`);
      return { attempted: true, ok: false, error: body?.error ?? 'notify_failed', status: response.status };
    }
    return { attempted: true, ok: true, magicLinkUrl: body?.magicLinkUrl ?? null, emailId: body?.emailId ?? null };
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    console.error(`[attention-notify] site notify request failed: ${error instanceof Error ? error.message : 'unknown'}`);
    return { attempted: true, ok: false, error: timedOut ? 'notify_timeout' : 'notify_request_failed' };
  }
}

function normalizeAttentionBlocker(value) {
  const raw = string(value, 'attention.blocker', 60).toLowerCase();
  return ATTENTION_BLOCKER_ALIASES[raw] ?? raw;
}

function normalizeAttentionActions(value) {
  const raw = typeof value === 'string' ? [value] : value;
  const actions = stringArray(raw, 'attention.requiredActions', true).map((item) => {
    const normalized = item.toLowerCase();
    return ATTENTION_ACTION_ALIASES[normalized] ?? normalized;
  });
  return [...new Set(actions)];
}

function attentionInputObject(input) {
  return input && !Array.isArray(input) && typeof input === 'object'
    && Object.keys(input).length === 1 && input.attention && !Array.isArray(input.attention) && typeof input.attention === 'object'
    ? input.attention
    : input;
}

function attentionRoundIdMissing(input) {
  const value = attentionInputObject(input);
  return Boolean(value && !Array.isArray(value) && typeof value === 'object'
    && (value.roundId == null || (typeof value.roundId === 'string' && !value.roundId.trim())));
}

async function openRoundIds() {
  const events = await jsonLines(join(await ensureStateDir(), 'rounds.ndjson'));
  const completed = new Set(events.filter((event) => event.type === 'completed').map((event) => event.roundId));
  return [...new Set(events.filter((event) => event.type === 'started' && event.roundId && !completed.has(event.roundId)).map((event) => event.roundId))];
}

function attentionDefaultRoundId(input, openIds) {
  if (!attentionRoundIdMissing(input)) return undefined;
  if (openIds.length === 1) return openIds[0];
  if (!openIds.length) throw new Error('attention.roundId is required because no open round exists. Run round start, then retry attention add.');
  throw new Error('attention.roundId is required because several rounds are open. Run round status to choose the round, then retry attention add.');
}

function requiredAttentionRoundId(value, defaultRoundId) {
  if (value == null || (typeof value === 'string' && !value.trim())) {
    if (defaultRoundId == null) throw new Error('attention.roundId is required. Run round status / round start to choose or create a round, then retry attention add.');
    return boundedString(defaultRoundId, 'attention.roundId', 180);
  }
  return boundedString(value, 'attention.roundId', 180);
}

export function normalizeAttentionInput(input, { defaultRoundId } = {}) {
  const unwrapped = input && !Array.isArray(input) && typeof input === 'object'
    && Object.keys(input).length === 1 && input.attention && !Array.isArray(input.attention) && typeof input.attention === 'object'
    ? input.attention
    : input;
  if (!unwrapped || Array.isArray(unwrapped) || typeof unwrapped !== 'object') {
    throw new Error('attention item must be an object. Pass one JSON object (or JSON array of items) with roundId, url, stage, blocker, requiredActions.');
  }
  const value = remapAliases(unwrapped, { canonicalUrl: 'url', jobUrl: 'url' });
  const allowed = attentionAllowedKeys();
  if (Object.hasOwn(value, 'answers')) {
    throw new Error(
      'Unknown attention property: answers. Candidate responses must not be stored on attention add; '
      + 'use the hosted resume signal answers[] / answer bank path instead. '
      + `Allowed: ${[...allowed].join(', ')}.`,
    );
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw unknownPropertyError('attention', key, allowed);
  }
  const stage = string(value.stage, 'attention.stage', 40).toLowerCase();
  const blocker = normalizeAttentionBlocker(value.blocker);
  if (!ATTENTION_STAGES.has(stage)) throw invalidChoice('attention.stage is invalid.', ATTENTION_STAGES);
  if (!ATTENTION_BLOCKERS.has(blocker)) throw invalidChoice('attention.blocker is invalid.', ATTENTION_BLOCKERS);
  const requiredActions = normalizeAttentionActions(value.requiredActions);
  if (requiredActions.length > 8) throw new Error('attention.requiredActions must contain at most 8 documented actions.');
  const unknownAction = requiredActions.find((item) => !REQUIRED_ACTIONS.has(item));
  if (unknownAction) {
    const index = requiredActions.indexOf(unknownAction);
    throw invalidChoice(`attention.requiredActions[${index}] "${unknownAction}" is not allowed.`, REQUIRED_ACTIONS);
  }
  const url = string(value.url, 'attention.url', 2048);
  let applicationId;
  if (typeof value.applicationId === 'string' && value.applicationId.trim()) {
    applicationId = string(value.applicationId, 'attention.applicationId', 180);
  } else {
    try {
      applicationId = applicationIdFromUrl(url);
    } catch (error) {
      if (/attention\.applicationId/.test(error.message)) throw error;
      throw new Error('attention.applicationId must be a non-empty string no longer than 180 characters, or omit it when attention.url is a valid HTTP(S) job URL.');
    }
  }
  if (value.notes != null) string(value.notes, 'attention.notes', 2000);
  if (value.pauseKind != null && !ATTENTION_PAUSE_KINDS.has(value.pauseKind)) {
    throw invalidChoice('attention.pauseKind is invalid.', ATTENTION_PAUSE_KINDS);
  }
  const evidence = value.evidence == null ? null : string(value.evidence, 'attention.evidence', 2000);
  return {
    value,
    stage,
    blocker,
    requiredActions,
    url,
    applicationId,
    roundId: requiredAttentionRoundId(value.roundId, defaultRoundId),
    createdAt: isoDate(value.createdAt, 'attention.createdAt'),
    evidence,
  };
}

function sessionBindingAttentionError(error) {
  const code = String(error?.message ?? error ?? '');
  if (/browserProfilePath/i.test(code)) {
    return new Error('attention.browserProfilePath is required when writing a session binding.');
  }
  if (/display/i.test(code)) {
    return new Error('attention.display must be :99 (fill session); never TigerVNC :1.');
  }
  if (/vncPort/i.test(code)) {
    return new Error('attention.vncPort must be 5900 (fill x11vnc); never 5901.');
  }
  if (/jobUrl|tabHint/i.test(code)) {
    return new Error(`attention session binding is invalid: ${code}.`);
  }
  return new Error(`attention session binding is invalid: ${code}.`);
}

function attentionSessionBinding(event, localBindingFields) {
  try {
    return createSessionBinding({
      attentionId: event.id,
      jobUrl: event.url,
      applicationId: event.applicationId,
      roundId: event.roundId,
      createdAt: event.createdAt,
      questions: event.questions,
      aiAssistanceDiscouraged: event.aiAssistanceDiscouraged,
      ...localBindingFields,
    });
  } catch (error) {
    throw sessionBindingAttentionError(error);
  }
}

async function attentionAdd(input, { notify = true, defaultRoundId, applications } = {}) {
  const fallbackRoundId = attentionRoundIdMissing(input)
    ? (defaultRoundId ?? attentionDefaultRoundId(input, await openRoundIds()))
    : undefined;
  const { value, stage, blocker, requiredActions, url, applicationId, roundId, createdAt, evidence } = normalizeAttentionInput(input, { defaultRoundId: fallbackRoundId });
  let company = terminalPlain(value.company);
  let role = terminalPlain(value.role) || terminalPlain(value.title);
  let matchedChannel = null;
  let ledgerSubmitted = false;
  if (!company || !role || applicationId) {
    try {
      // A batch reads the ledger once and passes it in.
      const apps = applications ?? await jsonLines(join(await ensureStateDir(), 'applications.ndjson'));
      const match = apps.find((entry) => entry.id === applicationId);
      if (match) {
        company = company || terminalPlain(match.company);
        role = role || terminalPlain(match.role ?? match.title);
        matchedChannel = match.applicationChannel ?? match.source ?? null;
        // Only a draft is certainly unsent; leaving the claim out is the safe side.
        ledgerSubmitted = String(match.status ?? '').trim().toLowerCase() !== 'drafted';
      }
    } catch { /* best-effort context for notify only */ }
  }
  const postingText = typeof value.postingText === 'string' ? value.postingText.slice(0, 20_000) : '';
  let questions = normalizeAttentionQuestions(value.questions);
  if (!questions.length && postingText && requiredActions.includes('provide-judgment')) {
    questions = extractNarrativeQuestionsFromText(postingText);
  }
  const aiAssistanceDiscouraged = value.aiAssistanceDiscouraged === true
    || detectAiAssistanceDiscouraged(postingText);
  const localBindingFields = extractSessionBindingFields(value);
  const event = {
    type: 'opened',
    id: `attention-${randomUUID()}`,
    roundId,
    applicationId,
    url,
    stage,
    blocker,
    requiredActions: [...new Set(requiredActions)],
    ...(evidence ? { evidence } : {}),
    // Prompts only — never store candidate responses on the attention queue.
    ...(questions.length ? { questions } : {}),
    ...(aiAssistanceDiscouraged ? { aiAssistanceDiscouraged: true } : {}),
    createdAt,
  };
  await appendPrivateEvent('attention', event);
  await recordReviewPaused({ url: event.url, company, title: role }).catch(() => {});

  let sessionBinding = null;
  if (localBindingFields) {
    const binding = attentionSessionBinding(event, localBindingFields);
    const path = sessionBindingPath(await ensureStateDir(), event.id);
    sessionBinding = { path, binding: await writeSessionBindingFile(path, binding) };
  }

  const notifyContext = { company, role, postingText };
  // #407: sign-in, code and CAPTCHA pauses carry one fixed hand-off message for the candidate.
  // A ledger entry past drafted means the application may have been sent.
  const handoff = buildHandoff({
    blocker,
    stage,
    pauseKind: value.pauseKind,
    submitClicked: ledgerSubmitted,
    ats: pauseAts({ url, ats: matchedChannel }),
  });
  const withBinding = sessionBinding ? { ...event, sessionBinding } : event;
  const base = handoff ? { ...withBinding, handoff } : withBinding;
  if (!notify) return { ...base, notifyContext };
  const notifyResult = await attentionNotifyHook(event, notifyContext);
  return notifyResult.attempted ? { ...base, notify: notifyResult } : base;
}

export const MAX_ATTENTIONS_PER_CALL = 50;
async function attentionAddBatch(input) {
  const { batch, items } = batchedStdin(input, {
    key: 'items',
    max: MAX_ATTENTIONS_PER_CALL,
    emptyError: `attention add batch must be an array of 1 to ${MAX_ATTENTIONS_PER_CALL} attention items.`,
    onlyError: 'attention add with "items" takes only {"items": [...]}.',
  });
  if (!batch) return attentionAdd(items[0]);
  const missingRoundId = items.some(attentionRoundIdMissing);
  const openIds = missingRoundId ? await openRoundIds() : [];
  const defaults = items.map((item) => attentionDefaultRoundId(item, openIds));
  items.forEach((item, index) => {
    try {
      const normalized = normalizeAttentionInput(item, { defaultRoundId: defaults[index] });
      // The real attention id does not exist yet; every other binding value is checked here so a bad
      // one cannot leave earlier items (or its own opened event) recorded.
      const bindingFields = extractSessionBindingFields(normalized.value);
      if (bindingFields) attentionSessionBinding({ ...normalized, id: 'attention-preflight' }, bindingFields);
    } catch (error) {
      error.message = `items[${index}]: ${error.message}`;
      throw error;
    }
  });
  const results = [];
  let applications = [];
  try {
    applications = await jsonLines(join(await ensureStateDir(), 'applications.ndjson'));
  } catch { /* best-effort context, as in attentionAdd */ }
  for (const [index, item] of items.entries()) {
    results.push(await attentionAdd(item, { defaultRoundId: defaults[index], applications }));
  }
  return { recordedCount: results.length, itemCount: results.length, items: results };
}

async function attentionResolve(input) {
  const value = object(input, 'attention resolution');
  const allowed = new Set(['id', 'resolvedAt']);
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw unknownPropertyError('attention resolution', key, allowed);
  const id = string(value.id, 'attention.id', 180);
  const current = await attentionList();
  if (current.items.some(item => item.id === id && item.derived)) throw new Error('Resolve accounting attention with a delivery correction, verified recovery, or lead revision.');
  if (!current.items.some((item) => item.id === id)) throw new Error('Attention item is not active.');
  const event = { type: 'resolved', id, resolvedAt: isoDate(value.resolvedAt, 'attention.resolvedAt') };
  await appendPrivateEvent('attention', event);
  return { resolved: id };
}

async function roundStatus(roundId = null) {
  const dir = await ensureStateDir();
  const events = await jsonLines(join(dir, 'rounds.ndjson'));
  const starts = events.filter((event) => event.type === 'started');
  const id = roundId ?? starts.at(-1)?.roundId;
  if (!id) throw noRoundStartedError();
  const started = starts.find((event) => event.roundId === id);
  if (!started) throw roundNotFoundError(events, id);
  const evidence = await roundEvidence(dir);
  const gates = roundGatesRecord(evidence, id);
  const roundSubmitted = (await jsonLines(join(dir, 'applications.ndjson')))
    .filter((entry) => entry.roundId === id && entry.status === 'submitted')
    .filter((entry) => !isFixtureOrSandboxApply(entry));
  // Gated rounds: an entry logged after the fact counts toward the target only with a per-job approval.
  const uncountedLoggedApplicationIds = [];
  const matching = [];
  for (const entry of roundSubmitted) {
    if (gates && isLoggedNotAgentFilled(entry)) {
      if (!isPerJobApproval(entry)) { uncountedLoggedApplicationIds.push(entry.id); continue; }
    }
    matching.push(entry);
  }
  const applications = [...new Map(matching.map((entry, index) => [canonicalApplicationKey(entry, String(index)), entry])).values()];
  const delivery = deliveryProjection(matching, await jsonLines(join(dir, 'delivery.ndjson')));
  const effectiveKeys = new Set(matching.filter((entry,i) => delivery.applications[i].counted).map(canonicalApplicationKey));
  const effectiveApplications = applications.filter(entry => effectiveKeys.has(canonicalApplicationKey(entry)));
  const outreachView = await loadOutreachRoundView(dir, cloudState);
  const outreachCounts = projectOutreachRoundCounts({
    applications: matching,
    delivery,
    roundEvents: events,
    sentVerified: outreachView.sentVerified,
    invalidatedIds: outreachView.invalidatedIds,
    roundId: id,
  });
  const confirmedCount = outreachCounts.confirmedCount;
  const audit = started.discoveryPolicyVersion === 2 ? discoveryProjection(await jsonLines(join(dir, 'discovery.ndjson')), { roundId: id }) : null;
  const attention = await attentionList(id);
  const completion = events.find((event) => event.type === 'completed' && event.roundId === id);
  const discovery = { ...discoverySummary(events.filter((event) => event.roundId === id), effectiveApplications, completion, audit),
    ...(audit ? { reviewedCount: audit.reviewedCount, qualifiedCount: audit.qualifiedCount, uniqueLeadCount: audit.uniqueLeadCount, dispositionCounts: audit.dispositionCounts, conflicts: audit.conflicts,
      missingLeadApplicationIds: effectiveApplications.filter(app => !audit.leads.some(lead => leadMatchesApplication(lead, app, events))).map(app => app.id) } : { accounting: 'legacy-unverified' }) };
  let routineGates = null;
  if (gates) {
    const submitTimes = new Map(evidence.filter((item) => item.type === 'submit-recorded' && item.roundId === id).map((item) => [item.applicationId, item.at]));
    const coverage = evaluateRoundCoverage({
      gates, evidence, roundId: id,
      sourceEvents: events.filter((event) => event.type === 'source-checked' && event.roundId === id),
      leads: (await jsonLines(join(dir, 'discovery.ndjson'))).filter((event) => event.type === 'lead-reviewed' && event.roundId === id),
      submissions: effectiveApplications.map((entry) => ({ id: entry.id, at: submitTimes.get(entry.id) ?? entry.submittedAt })),
      group: discoveryGroup, minSources: MIN_DISCOVERY_SOURCES,
    });
    discovery.coverageSatisfied = discovery.coverageSatisfied && coverage.coverageSatisfied;
    const resumePreflight = resumePreflightRecord(evidence, id);
    routineGates = { enforced: true, resumePreflight, blockers: resumeBlockers(resumePreflight), uncountedLoggedApplicationIds, coverage };
  }
  const startedWithoutOutcomeSummary = await roundStartedWithoutOutcome(dir, started.occurredAt, completion?.occurredAt ?? null);
  return {
    roundId: id,
    requestedCount: started.requestedCount,
    confirmedCount,
    remainingCount: Math.max(0, started.requestedCount - confirmedCount),
    blockedCount: attention.count,
    completed: Boolean(completion),
    discoveryPolicyVersion: started.discoveryPolicyVersion ?? 1,
    recordedSubmissionCount: delivery.recordedSubmissionCount,
    applyConfirmationCount: outreachCounts.applyConfirmationCount,
    outreachConfirmationCount: outreachCounts.outreachConfirmationCount,
    effectiveSubmissionCount: delivery.effectiveSubmissionCount,
    failedDeliveryCount: delivery.failedDeliveryCount,
    receiptUnknownEmailCount: delivery.receiptUnknownEmailCount,
    shortfallCount: Math.max(0, started.requestedCount - confirmedCount),
    needsRecovery: Boolean(completion) && confirmedCount < started.requestedCount,
    discovery,
    ...(routineGates ? { routineGates } : {}),
    startedWithoutOutcome: startedWithoutOutcomeSummary,
    startedAt: started.occurredAt,
    ...(completion ? { completedAt: completion.occurredAt } : {}),
  };
}

async function roundStartedWithoutOutcome(dir, startedAt, completedAt) {
  return startedWithoutOutcome({
    started: await readPrivateJson(join(dir, REVIEW_STARTED_FILE), null).catch(() => null),
    applications: await jsonLines(join(dir, 'applications.ndjson')),
    attentionEvents: await jsonLines(join(dir, 'attention.ndjson')),
    skips: await readPrivateJson(join(dir, ASSESSMENT_SKIPS_FILE), null).catch(() => null),
    decisions: await readPrivateJson(join(dir, ASSESSMENT_DECISIONS_FILE), null).catch(() => null),
    startedAt,
    completedAt,
  });
}

export function normalizeRoundCompleteInput(input) {
  const value = remapAliases(object(input, 'round completion'), { concentrationNote: 'concentrationEvidence' });
  const allowed = new Set(['roundId', 'completedAt', 'concentrationReason', 'concentrationEvidence']);
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw unknownPropertyError('round completion', key, allowed);
  return value;
}

async function roundComplete(input) {
  const value = normalizeRoundCompleteInput(input);
  // Use the same lock order as ledger writes so completion cannot race a confirmed submission.
  const result = await withStateLock('applications', () => withStateLock('rounds', async (dir) => {
    const status = await roundStatus(string(value.roundId, 'round.roundId', 180));
    if (status.completed) return { ...status, completionRecorded: false };
    const uncounted = status.routineGates?.uncountedLoggedApplicationIds ?? [];
    if (status.confirmedCount < status.requestedCount) throw policyBlockedError(`Round requires ${status.requestedCount} confirmed submissions before completion.${uncounted.length ? ` ${uncounted.length} entryOrigin=logged ${uncounted.length === 1 ? 'entry is' : 'entries are'} not counted without a per-job approval (approval "APPROVE SUBMIT").` : ''}`);
    if (status.routineGates?.enforced) {
      const coverage = status.routineGates.coverage;
      if (coverage.afterSubmissionSourceIds.length) throw policyBlockedError(afterSubmissionCoverageMessage(coverage.afterSubmissionSourceIds, coverage.lastSubmissionAt));
      if (!coverage.communityFeed.satisfied) throw policyBlockedError(communityFeedRequirementMessage());
    }
    if (!status.discovery.coverageSatisfied) throw policyBlockedError('Round requires attempts across at least 3 distinct discovery sources, including at least one searched source. Record coverage and blockers with round source --stdin.');
    if (status.discovery.unattributedCount) throw policyBlockedError('Round requires discovery source attribution for every confirmed submission. Supply missing attribution using round source applicationIds; do not rewrite the ledger.');
    if (status.discovery.conflicts?.length || status.discovery.missingLeadApplicationIds?.length) throw policyBlockedError('Round requires qualified lead records for every submission and resolution of conflicting assessments.');
    let explanation = {};
    if (status.discovery.concentrationNeedsExplanation || value.concentrationReason != null || value.concentrationEvidence != null) {
      if (!CONCENTRATION_REASONS.has(value.concentrationReason)) throw new Error('Source concentration requires a documented concentrationReason and private concentrationEvidence.');
      explanation = { concentrationReason: value.concentrationReason, concentrationEvidence: string(value.concentrationEvidence, 'round.concentrationEvidence', 2000) };
    }
    const event = { type: 'completed', roundId: status.roundId, occurredAt: isoDate(value.completedAt, 'round.completedAt'), ...explanation };
    const file = join(dir, 'rounds.ndjson');
    await appendFile(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    await restrictMode(file, 0o600);
    const warnings = (status.routineGates?.blockers ?? []).map((item) => `${item.blocker}: ${item.reason} Report this blocker to the candidate with the round summary.`);
    // Bound the list by the completion time being recorded, as a later round status will.
    const startedWithoutOutcomeSummary = await roundStartedWithoutOutcome(dir, status.startedAt, event.occurredAt);
    const startedWarning = startedWithoutOutcomeWarning(startedWithoutOutcomeSummary);
    if (startedWarning) warnings.push(startedWarning);
    return { ...status, startedWithoutOutcome: startedWithoutOutcomeSummary, discovery: { ...status.discovery, ...explanation }, completed: true, completionRecorded: true, completedAt: event.occurredAt, ...(warnings.length ? { warnings } : {}) };
  }));
  if (result.completionRecorded) await appendCloudEvent('rounds', { type: 'completed', roundId: result.roundId, occurredAt: result.completedAt, ...(result.discovery.concentrationReason ? { concentrationReason: result.discovery.concentrationReason, concentrationEvidence: result.discovery.concentrationEvidence } : {}) });
  return result;
}

async function roundConfirm(input) {
  const value = object(input, 'round confirmation');
  const allowed = new Set(['roundId', 'outreachId', 'outreachIds']);
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw unknownPropertyError('round confirmation', key, allowed);
  const roundId = string(value.roundId, 'round.roundId', 180);
  const ids = [];
  if (value.outreachId != null) ids.push(string(value.outreachId, 'round.outreachId', 100));
  if (value.outreachIds != null) {
    if (!Array.isArray(value.outreachIds) || value.outreachIds.length === 0 || value.outreachIds.length > 50) throw new Error('round.outreachIds must be a bounded array of outreach IDs.');
    for (const [index, id] of value.outreachIds.entries()) ids.push(string(id, `round.outreachIds[${index}]`, 100));
  }
  if (!ids.length) throw new Error('round confirm requires outreachId or outreachIds.');
  const dir = await ensureStateDir();
  const uniqueIds = [...new Set(ids)];
  const roundEvents = await jsonLines(join(dir, 'rounds.ndjson'));
  const sentVerified = new Set((await loadSentVerifiedOutreach(dir, cloudState, { allowCache: false })).map((item) => item.id));
  for (const outreachId of uniqueIds) {
    const targetRoundId = resolveOutreachRoundId(roundEvents, { outreachId, roundId });
    if (!targetRoundId) throw roundNotFoundError(roundEvents, roundId);
    const alreadyAttached = outreachConfirmationEvents(roundEvents, targetRoundId).some((event) => event.outreachId === outreachId);
    if (!alreadyAttached && !sentVerified.has(outreachId)) throw new Error(`Outreach ${outreachId} is not sent-verified.`);
  }
  const confirmations = [];
  for (const outreachId of uniqueIds) {
    const result = await confirmOutreachTowardRound({
      directory: dir,
      outreachId,
      roundId,
      cloudClient: cloudState,
      requireRoundId: true,
    });
    if (result.reason === 'round-not-found') throw roundNotFoundError(await jsonLines(join(dir, 'rounds.ndjson')), roundId);
    if (result.reason === 'not-sent-verified') throw new Error(`Outreach ${outreachId} is not sent-verified.`);
    confirmations.push(result);
  }
  return { ...await roundStatus(roundId), confirmations };
}

async function frictionRecord(input) {
  const value = object(input, 'friction event');
  const allowed = new Set(['stage', 'ats', 'errorCode', 'reproducible', 'general', 'observedAt']);
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new Error(`Unknown friction property: ${key}.`);
  const stage = string(value.stage, 'friction.stage', 40).toLowerCase();
  const ats = string(value.ats, 'friction.ats', 40).toLowerCase();
  const errorCode = string(value.errorCode, 'friction.errorCode', 100).toLowerCase();
  if (!ATTENTION_STAGES.has(stage)) throw new Error('friction.stage is invalid.');
  if (!SOURCES.has(ats)) throw new Error('friction.ats is invalid.');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(errorCode)) throw new Error('friction.errorCode must be a stable kebab-case code.');
  if (typeof value.reproducible !== 'boolean' || typeof value.general !== 'boolean') throw new Error('friction.reproducible and friction.general must be Booleans.');
  const event = {
    id: `friction-${randomUUID()}`,
    type: 'observed',
    stage,
    ats,
    errorCode,
    reproducible: value.reproducible,
    general: value.general,
    qualifiesForPr: value.reproducible && value.general,
    observedAt: isoDate(value.observedAt, 'friction.observedAt'),
  };
  await appendPrivateEvent('friction', event);
  return event;
}

async function frictionList() {
  const items = (await jsonLines(join(await ensureStateDir(), 'friction.ndjson'))).filter((event) => event.type === 'observed');
  return { count: items.length, items, prCandidates: items.filter((item) => item.qualifiesForPr) };
}

// Tracker statuses are a local view over ledger rows plus outcomes. They are not telemetry values.
export const TRACKER_STATUSES = Object.freeze(['drafted', 'submitted', 'confirmed', 'response', 'closed']);
const FLAG_OUTCOME_STATUSES = Object.freeze(['response', 'rejected', 'interview', 'offer', 'closed', 'withdrawn']);
const STORED_OUTCOME_STATUSES = new Set(FLAG_OUTCOME_STATUSES);
const OUTCOME_STATUS_ALIASES = Object.freeze({
  hired: 'offer',
  accepted: 'offer',
  ghosted: 'closed',
  'no-response': 'closed',
  no_response: 'closed',
  noreply: 'closed',
  'no-reply': 'closed',
  silent: 'closed',
});
const RESPONSE_OUTCOMES = new Set(['response', 'rejected', 'interview', 'offer']);
const CLOSED_OUTCOMES = new Set(['closed', 'withdrawn']);
// outcome_recorded still only accepts the original four. `response` and `closed` (which `no-reply`
// maps to) stay on disk.
const TELEMETRY_OUTCOME_STATUSES = new Set(['interview', 'rejected', 'offer', 'withdrawn']);

function latestOutcomeFor(entry, outcomes) {
  let best = null;
  let bestTime = -Infinity;
  let bestIndex = -1;
  outcomes.forEach((outcome, index) => {
    if (!outcome || outcome.id !== entry?.id || typeof outcome.status !== 'string') return;
    const parsed = Date.parse(outcome.occurredAt);
    const time = Number.isNaN(parsed) ? -Infinity : parsed;
    if (time > bestTime || (time === bestTime && index > bestIndex)) {
      best = outcome;
      bestTime = time;
      bestIndex = index;
    }
  });
  return best;
}

export function trackerStatusFor(entry, outcomes = [], delivery = null) {
  const latest = latestOutcomeFor(entry, outcomes);
  if (latest && CLOSED_OUTCOMES.has(latest.status)) return 'closed';
  if (latest && RESPONSE_OUTCOMES.has(latest.status)) return 'response';
  if (String(entry?.status ?? '').toLowerCase() === 'drafted') return 'drafted';
  // A verified final failure is not an in-flight submission. `submitted` means receipt still unknown.
  if (delivery?.failed && !delivery.conflict) return 'closed';
  if (delivery && delivery.counted && !delivery.receiptUnknown && !delivery.failed && !delivery.conflict) return 'confirmed';
  return 'submitted';
}

function trackerDate(entry, outcomes) {
  const latest = latestOutcomeFor(entry, outcomes);
  const fromOutcome = latest && (CLOSED_OUTCOMES.has(latest.status) || RESPONSE_OUTCOMES.has(latest.status));
  const raw = fromOutcome ? latest.occurredAt : entry?.submittedAt;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? terminalPlain(raw ?? '') : new Date(parsed).toISOString();
}

function ledgerTrackerRows(applications, outcomes, deliveryEvents) {
  const delivery = deliveryProjection(applications, deliveryEvents);
  return applications.map((entry, index) => ({
    id: terminalPlain(entry.id ?? ''),
    company: terminalPlain(entry.company ?? ''),
    role: terminalPlain(entry.role ?? ''),
    status: trackerStatusFor(entry, outcomes, delivery.applications[index]),
    date: trackerDate(entry, outcomes),
    url: terminalPlain(entry.url ?? ''),
  })).sort((left, right) => (Date.parse(right.date) || 0) - (Date.parse(left.date) || 0) || left.id.localeCompare(right.id));
}

export function formatLedgerList(result) {
  if (!result.entries.length) return '';
  return `${result.entries.map((row) => [row.status, row.date, row.company, row.role, row.id].join('\t')).join('\n')}\n`;
}

function readOption(args, index) {
  const arg = args[index];
  const equal = arg.indexOf('=');
  if (equal !== -1) return { name: arg.slice(0, equal), value: arg.slice(equal + 1), next: index + 1 };
  const value = args[index + 1];
  if (value == null || value.startsWith('--')) throw new Error(`Usage (ledger, missing ${arg}).`);
  return { name: arg, value, next: index + 2 };
}

function parseLedgerListArgs(args) {
  let status = null;
  let company = null;
  for (let index = 2; index < args.length;) {
    const arg = args[index];
    if (arg === '--json') { index += 1; continue; }
    if (arg === '--status' || arg.startsWith('--status=')) {
      const read = readOption(args, index);
      if (status) throw usageError(['ledger', 'list']);
      status = read.value.trim().toLowerCase();
      if (!TRACKER_STATUSES.includes(status)) throw new Error('Invalid tracker status. Allowed: drafted, submitted, confirmed, response, closed.');
      index = read.next;
      continue;
    }
    if (arg === '--company' || arg.startsWith('--company=')) {
      const read = readOption(args, index);
      if (company) throw usageError(['ledger', 'list']);
      company = read.value.trim();
      if (!company) throw new Error('Usage (ledger list, missing --company): ledger list [--status <status>] [--company <name>] [--json]');
      index = read.next;
      continue;
    }
    throw usageError(['ledger', 'list', arg]);
  }
  return { status, company };
}

function parseLedgerOutcomeFlags(args) {
  let target = null;
  let status = null;
  let note = null;
  for (let index = 2; index < args.length;) {
    const arg = args[index];
    if (arg === '--status' || arg.startsWith('--status=')) {
      const read = readOption(args, index);
      if (status) throw usageError(['ledger', 'outcome', '--status']);
      status = read.value.trim().toLowerCase();
      index = read.next;
      continue;
    }
    if (arg === '--note' || arg.startsWith('--note=')) {
      const read = readOption(args, index);
      if (note != null) throw usageError(['ledger', 'outcome', '--note']);
      note = read.value;
      index = read.next;
      continue;
    }
    if (arg.startsWith('--')) throw usageError(['ledger', 'outcome', arg]);
    if (target) throw usageError(['ledger', 'outcome']);
    target = arg;
    index += 1;
  }
  if (!target) throw new Error('Usage (ledger outcome, missing application): ledger outcome <application-id-or-url> --status response|rejected|interview|offer|closed|withdrawn [--note <text>]');
  if (!status) throw new Error('Usage (ledger outcome, missing --status): ledger outcome <application-id-or-url> --status response|rejected|interview|offer|closed|withdrawn [--note <text>]');
  return { target, status: normalizeOutcomeStatus(status), note };
}

export function normalizeOutcomeStatus(value, label = 'outcome.status') {
  const raw = string(value, label, 40).toLowerCase();
  const mapped = OUTCOME_STATUS_ALIASES[raw] ?? raw;
  if (!STORED_OUTCOME_STATUSES.has(mapped)) throw invalidChoice(`${label} is invalid.`, FLAG_OUTCOME_STATUSES);
  return mapped;
}

function outcomeTargetUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

async function applicationForOutcomeTarget(target) {
  const entries = await jsonLines(join(await ensureStateDir(), 'applications.ndjson'));
  if (outcomeTargetUrl(target)) {
    let normalized = null;
    try { normalized = normalizeUrl(target); } catch { normalized = null; }
    const matches = normalized ? entries.filter((entry) => {
      try { return normalizeUrl(entry.url) === normalized; } catch { return false; }
    }) : [];
    if (matches.length > 1) throw new Error('That URL matches more than one ledger entry. Pass the application id from ledger list.');
    if (matches.length === 1) return matches[0];
    throw new Error('No ledger entry matches that application id or URL.');
  }
  const match = entries.find((entry) => entry.id === target);
  if (!match) throw new Error('No ledger entry matches that application id or URL.');
  return match;
}

async function ledgerList(filters) {
  const dir = await ensureStateDir();
  const applications = await jsonLines(join(dir, 'applications.ndjson'));
  const outcomes = await jsonLines(join(dir, 'outcomes.ndjson'));
  const rows = ledgerTrackerRows(applications, outcomes, await jsonLines(join(dir, 'delivery.ndjson')));
  const company = filters.company?.toLowerCase() ?? null;
  const entries = rows.filter((row) => {
    if (filters.status && row.status !== filters.status) return false;
    if (company && !row.company.toLowerCase().includes(company)) return false;
    return true;
  });
  return { count: entries.length, entries };
}

async function ledgerOutcome(outcomeInput) {
  const input = remapAliases(object(outcomeInput, 'outcome'), { jobUrl: 'url', applicationId: 'id' });
  const allowed = new Set(['id', 'url', 'status', 'occurredAt', 'note', 'reasons', 'interviewQuality', 'failurePoint']);
  for (const key of Object.keys(input)) if (!allowed.has(key)) throw unknownPropertyError('outcome', key, allowed);
  const status = normalizeOutcomeStatus(input.status);
  const occurredAt = coerceIsoDateTime(input.occurredAt, 'outcome.occurredAt');
  const reasonCategories = new Set(['eligibility', 'closed-stale', 'level-compensation', 'must-have-gap', 'generic-resume-screen', 'interview-stage', 'unknown']);
  const evidenceLevels = new Set(['explicit', 'inferred']);
  const reasons = input.reasons == null ? [] : input.reasons.map((item, index) => {
    const reason = object(item, `outcome.reasons[${index}]`);
    const category = string(reason.category, `outcome.reasons[${index}].category`, 80);
    const evidence = string(reason.evidence, `outcome.reasons[${index}].evidence`, 40);
    if (!reasonCategories.has(category)) throw invalidChoice(`outcome.reasons[${index}].category is invalid.`, reasonCategories);
    if (!evidenceLevels.has(evidence)) throw invalidChoice(`outcome.reasons[${index}].evidence is invalid.`, evidenceLevels);
    return { category, evidence };
  });
  const interviewQuality = input.interviewQuality == null ? null : string(input.interviewQuality, 'outcome.interviewQuality', 40).toLowerCase();
  if (interviewQuality != null && !INTERVIEW_QUALITIES.has(interviewQuality)) throw invalidChoice('outcome.interviewQuality is invalid.', INTERVIEW_QUALITIES);
  const failurePoint = input.failurePoint == null ? null : string(input.failurePoint, 'outcome.failurePoint', 40).toLowerCase();
  if (failurePoint != null && !FAILURE_POINTS.has(failurePoint)) throw invalidChoice('outcome.failurePoint is invalid.', FAILURE_POINTS);
  if (failurePoint != null && interviewQuality == null) throw new Error('outcome.failurePoint requires outcome.interviewQuality.');
  const note = typeof input.note === 'string' ? terminalPlain(input.note).slice(0, 2000) : '';
  const target = input.id ?? input.url;
  if (target == null || (typeof target === 'string' && !target.trim())) {
    throw new Error('outcome.id or outcome.url is required. Pass the ledger application id (at most 180 characters) or the job URL from ledger list.');
  }
  const urlAlias = typeof input.url === 'string' ? input.url.trim() : '';
  const idAlias = typeof input.id === 'string' ? input.id.trim() : '';
  let id;
  if (urlAlias && !idAlias) {
    normalizeUrl(urlAlias, 'outcome.url');
    id = (await applicationForOutcomeTarget(urlAlias)).id;
  } else if (outcomeTargetUrl(String(target))) {
    id = (await applicationForOutcomeTarget(String(target))).id;
  } else {
    id = string(target, 'outcome.id', 180);
  }
  const event = {
    id, status, occurredAt,
    ...(note ? { note } : {}),
    ...(reasons.length ? { reasons } : {}),
    ...(interviewQuality ? { interviewQuality } : {}),
    ...(failurePoint ? { failurePoint } : {}),
  };
  const storage = await withStateLock('outcomes', async (dir) => {
    const file = join(dir, 'outcomes.ndjson');
    const existing = await jsonLines(file);
    const sameOccurrence = existing.filter((item) => item.id === event.id && item.status === event.status && item.occurredAt === event.occurredAt);
    const detailKey = (item) => JSON.stringify({ reasons: item.reasons ?? [], interviewQuality: item.interviewQuality ?? null, failurePoint: item.failurePoint ?? null });
    const duplicate = sameOccurrence.some((item) => detailKey(item) === detailKey(event));
    if (duplicate) return { stored: false, enriched: false, repeatStatus: true };
    const enriched = sameOccurrence.length > 0;
    const repeatStatus = existing.some((item) => item.id === event.id && item.status === event.status);
    await appendFile(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    await restrictMode(file, 0o600);
    return { stored: true, enriched, repeatStatus };
  });
  const applications = await jsonLines(join(await ensureStateDir(), 'applications.ndjson'));
  if (storage.stored && await cloudState.configured()) {
    await cloudState.appendRecord('outcomes', event, {
      recordKey: event.id,
      idempotencyKey: `outcome:${event.id}:${event.status}:${event.occurredAt}:${createHash('sha256').update(JSON.stringify(event)).digest('hex')}`,
      occurredAt: event.occurredAt,
      queueOnFailure: true,
    });
  }
  return { result: { recorded: storage.stored, duplicate: !storage.stored, enriched: storage.enriched, recordedOutcome: event.id, status }, application: applications.find((entry) => entry.id === event.id) ?? null, event, repeatStatus: storage.repeatStatus };
}

// #405: one-step close for applications with no reply after NO_REPLY_DAYS. Records the same local
// `closed` (no-reply) row as `ledger outcome <id> --status no-reply` for each one, with the existing
// `closed-stale` reason. `closed` is not an outcome_recorded status, so no telemetry is emitted.
// The skip list as close-stale and ledger review read it: missing or empty means no skips; anything
// unreadable throws, as the follow-up reader in follow-ups.mjs treats it.
async function readAssessmentSkipsStrict(dir) {
  const text = await readFile(join(dir, ASSESSMENT_SKIPS_FILE), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw new Error(`${ASSESSMENT_SKIPS_FILE} is missing or unreadable.`);
  });
  if (!text.trim()) return null;
  let skips;
  try { skips = JSON.parse(text); } catch { throw new Error(`${ASSESSMENT_SKIPS_FILE} is missing or unreadable.`); }
  // Valid JSON of the wrong shape would read as "no skips" and let a skipped job be closed.
  const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isPlainObject(skips) || (skips.jobs !== undefined && !isPlainObject(skips.jobs))) throw new Error(`${ASSESSMENT_SKIPS_FILE} is missing or unreadable.`);
  return skips;
}

async function ledgerCloseStale() {
  const occurredAt = new Date().toISOString();
  const events = await withStateLock('outcomes', async (dir) => {
    const file = join(dir, 'outcomes.ndjson');
    const outcomes = await jsonLines(file);
    // Fails closed: an unreadable skips file must not let a skipped job be closed.
    const skips = await readAssessmentSkipsStrict(dir);
    const stale = staleApplications({
      applications: await jsonLines(join(dir, 'applications.ndjson')),
      outcomes,
      deliveryEvents: await jsonLines(join(dir, 'delivery.ndjson')),
      skips,
      now: new Date(occurredAt),
    });
    const rows = stale.map(({ entry, daysWaiting }) => ({
      event: { id: entry.id, status: 'closed', occurredAt, reasons: [{ category: 'closed-stale', evidence: 'inferred' }] },
      entry,
      daysWaiting,
    }));
    if (rows.length) {
      await appendFile(file, rows.map(({ event }) => `${JSON.stringify(event)}\n`).join(''), { mode: 0o600 });
      await restrictMode(file, 0o600);
    }
    return rows;
  });
  let cloudCopyFailed = 0;
  if (events.length && await cloudState.configured()) {
    // One failed copy must not skip the rest: the local rows are already written and will not be offered again.
    for (const { event } of events) {
      await cloudState.appendRecord('outcomes', event, {
        recordKey: event.id,
        idempotencyKey: `outcome:${event.id}:${event.status}:${event.occurredAt}:${createHash('sha256').update(JSON.stringify(event)).digest('hex')}`,
        occurredAt: event.occurredAt,
        queueOnFailure: true,
      }).catch(() => { cloudCopyFailed += 1; });
    }
  }
  return {
    closedCount: events.length,
    status: 'closed',
    occurredAt,
    closed: events.map(({ entry, daysWaiting }) => ({ id: terminalPlain(String(entry.id ?? '')), company: terminalPlain(String(entry.company ?? '')), role: terminalPlain(String(entry.role ?? '')), daysWaiting })),
    ...(cloudCopyFailed ? { cloudCopyFailed } : {}),
    ...(events.length ? {} : { message: `Nothing to close. No application sent ${NO_REPLY_DAYS}+ days ago is missing an outcome.` }),
  };
}

async function ledgerReview() {
  const dir = await ensureStateDir();
  const applications = await jsonLines(join(dir, 'applications.ndjson'));
  const outcomes = await jsonLines(join(dir, 'outcomes.ndjson'));
  const acknowledgements = await jsonLines(join(dir, 'reviews.ndjson'));
  const deliveryEvents = await jsonLines(join(dir, 'delivery.ndjson'));
  const review = buildReview(applications, outcomes, acknowledgements, new Date(), deliveryEvents);
  // Local-only: reviewTelemetry() never reads this key.
  // An unreadable skip list still lists due follow-ups, but close-stale would refuse it, so it is not offered.
  let skipsReadable = true;
  const skips = await readAssessmentSkipsStrict(dir).catch(() => { skipsReadable = false; return null; });
  review.followUps = dueFollowUps({ applications, outcomes, deliveryEvents, skips, offerCloseStale: skipsReadable });
  // Local-only review markers; reviewTelemetry() never reads this key.
  const fillTelemetryReview = await fillTelemetryReviewFlags(dir);
  if (fillTelemetryReview.length) review.fillTelemetryReviewFlags = fillTelemetryReview;
  return review;
}

async function ledgerReviewAcknowledge(input) {
  const value = object(input, 'review acknowledgement');
  const reviewedAt = string(value.reviewedAt ?? new Date().toISOString(), 'reviewedAt', 80);
  if (Number.isNaN(Date.parse(reviewedAt))) throw new Error('reviewedAt must be an ISO date.');
  const review = await ledgerReview();
  const event = { reviewedAt, uniqueSubmissionCount: review.recordedSubmissionCount, maturedApplicationCount: review.recordedMaturedApplicationCount };
  await withStateLock('reviews', async (dir) => {
    const file = join(dir, 'reviews.ndjson');
    await appendFile(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    await restrictMode(file, 0o600);
  });
  if (await cloudState.configured()) await cloudState.appendRecord('reviews', event, { recordKey: reviewedAt, idempotencyKey: `review:${reviewedAt}`, occurredAt: reviewedAt, queueOnFailure: true });
  return { acknowledged: true, ...event };
}

async function prepareCloudState(area, action) {
  if (!await cloudState.configured() || area === 'cloud') return;
  const readOnlyActions = new Set(['list', 'show', 'status', 'review', 'search', 'match', 'inspect', 'explain', 'help', 'preview', 'validate', 'doctor', 'check', 'pending', 'score', 'report', 'stats']);
  if (readOnlyActions.has(action) && await cloudState.reconcileFresh(60_000)) return;
  try {
    await cloudState.reconcile({ dryRun: false, provenance: 'automatic-recovery' });
    await cloudState.refreshDocumentCaches();
    await cloudState.markPrepared();
  } catch (error) {
    // New submissions still fail closed because lease and intent operations
    // call the cloud directly. Local checks, research, and observed-result
    // ledger appends can continue and queue their idempotent recovery writes.
    // Treat transport and HTTP relay failures the same for automatic recovery.
    if (!/^Cloud state (unavailable|request failed)/.test(error.message)) throw error;
  }
}

async function cloudCommand(action, value) {
  if (action === 'configure' && value === '--stdin') {
    const configured = await saveCloudConfig(await jsonStdin(), { configPath: cloudConfigPath() });
    const updateGuard = await enableCloudUpdateGuard();
    return { configured: true, url: configured.url, clientId: configured.clientId ?? null, clientName: configured.clientName ?? null, token: configured.token, updateGuard };
  }
  if (action === 'status' && value == null) return cloudState.status();
  if (action === 'reconcile' && value === '--dry-run') return cloudState.reconcile({ dryRun: true });
  if (action === 'reconcile' && value == null) return cloudState.reconcile({ dryRun: false });
  if (action === 'export') return cloudState.exportTo(value ?? null);
  if (action === 'lease-acquire' && value == null) {
    const lease = await cloudState.acquireLease();
    await writePrivateJson(join(await ensureStateDir(), 'cloud-lease.json'), lease);
    return lease;
  }
  // Agents often pass the lease ID they were given; accept it when it names the recorded local lease.
  if (action === 'lease-renew' && (value == null || typeof value === 'string')) {
    const lease = await readPrivateJson(join(await ensureStateDir(), 'cloud-lease.json'), null);
    if (value != null && lease?.leaseId && value !== lease.leaseId) throw new Error('The given lease ID does not match the recorded local lease. Run cloud lease-renew without arguments.');
    if (!lease?.leaseId) throw new Error('No local cloud lease is recorded. Run cloud lease-acquire.');
    const renewed = await cloudState.renewLease(lease.leaseId);
    await writePrivateJson(join(await ensureStateDir(), 'cloud-lease.json'), renewed);
    return renewed;
  }
  if (action === 'lease-release' && (value == null || typeof value === 'string')) {
    const lease = await readPrivateJson(join(await ensureStateDir(), 'cloud-lease.json'), null);
    if (value != null && lease?.leaseId && value !== lease.leaseId) throw new Error('The given lease ID does not match the recorded local lease. Run cloud lease-release without arguments.');
    if (!lease?.leaseId) throw new Error('No local cloud lease is recorded.');
    return cloudState.releaseLease(lease.leaseId);
  }
  if (action === 'intent-prepare' && value === '--stdin') {
    // reviewBatchId/reviewToken (3.8.0 to 3.8.5) are still accepted and ignored.
    const { reviewBatchId: _reviewBatchId, reviewToken: _reviewToken, ...body } = object(await jsonStdin(), 'intent');
    return cloudState.createIntent(body);
  }
  if (action === 'intent-sent' && value === '--stdin') {
    const input = await jsonStdin();
    return cloudState.markIntentSentUnverified(string(input.intentId, 'intentId', 200), string(input.leaseId, 'leaseId', 200));
  }
  if (action === 'intent-confirm' && value === '--stdin') {
    const { reviewBatchId: _reviewBatchId, reviewToken: _reviewToken, ...input } = object(await jsonStdin(), 'intent');
    // Same Workday rule as ledger add: only a per-job "APPROVE SUBMIT" records a Workday application.
    if (isWorkdayEntry(input.application) && !isPerJobApproval(input.application)) {
      throw policyBlockedError(WORKDAY_REVIEW_EACH_MESSAGE);
    }
    return cloudState.confirmIntent(string(input.intentId, 'intentId', 200), object(input.application, 'application'), string(input.leaseId, 'leaseId', 200), input.idempotencyKey);
  }
  throw usageError(['cloud', action, value]);
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function outcomeTelemetry(application, outcome) {
  if (!application) return null;
  const identity = await jobIdentity(application.url);
  return {
    event: 'outcome_recorded',
    properties: {
      ...identity,
      company: application.company,
      title: application.role,
      ats: sourceToAts(application.applicationChannel ?? application.source),
      outcome: outcome.status,
      daysSinceSubmission: Math.max(0, Math.min(3650, Math.floor((Date.parse(outcome.occurredAt) - Date.parse(application.submittedAt)) / 86_400_000))),
      ...(outcome.interviewQuality ? { interviewQuality: outcome.interviewQuality } : {}),
      ...(outcome.failurePoint ? { failurePoint: outcome.failurePoint } : {}),
    },
  };
}

function reviewTelemetry(review) {
  return {
    event: 'review_generated',
    properties: {
      submissionCount: review.submittedTotal,
      interviewCount: review.outcomeCounts.interview,
      rejectionCount: review.outcomeCounts.rejected,
      offerCount: review.outcomeCounts.offer,
      withdrawalCount: review.outcomeCounts.withdrawn,
      reviewDue: review.reviewDue,
    },
  };
}

// Skip/exclude rows in assessment-skips.json whose `at` is inside [startedAt, completedAt].
// Blocked rows live in the same file and are not skips. A missing or unreadable file counts as 0.
function skipsInsideRound(skips, startedAt, completedAt) {
  const from = Date.parse(startedAt);
  const to = Date.parse(completedAt);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0;
  const jobs = skips?.jobs;
  if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) return 0;
  let count = 0;
  for (const record of Object.values(jobs)) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    if (record.decision !== 'skip' && record.decision !== 'exclude') continue;
    const at = Date.parse(record.at);
    if (Number.isFinite(at) && at >= from && at <= to) count += 1;
  }
  return count;
}

export async function roundCompletedTelemetry(round) {
  const applicationCount = round.applyConfirmationCount ?? round.effectiveSubmissionCount ?? 0;
  const skips = await readPrivateJson(join(stateDir(), ASSESSMENT_SKIPS_FILE), null).catch(() => null);
  return {
    event: 'round_completed',
    properties: {
      requestedCount: round.requestedCount,
      submittedCount: applicationCount,
      assessedCount: applicationCount,
      skippedCount: skipsInsideRound(skips, round.startedAt, round.completedAt),
      pausedCount: round.blockedCount,
      // Nothing records round errors today, so this stays 0.
      errorCount: 0,
      durationBucket: durationBucket(Math.max(0, Date.parse(round.completedAt) - Date.parse(round.startedAt))),
      attemptedSourceCount: round.discovery.attemptedSourceCount,
      searchedSourceCount: round.discovery.searchedSourceCount,
      blockedSourceCount: round.discovery.blockedSourceCount,
      maxSourceSharePercent: round.discovery.maxSourceSharePercent,
      ...(round.discovery.concentrationReason ? { concentrationReason: round.discovery.concentrationReason } : {}),
    },
  };
}

async function emitDomainEvent(telemetry, session, event) {
  if (!event) return;
  await telemetry.record(event, session);
}

async function executeCommand(argv, telemetry, session, community) {
  const [area, action, value] = argv;
  const runtimeRefusal = assessApplyRefusal({ scriptFile: SCRIPT_FILE });
  if (runtimeRefusal && (area === 'score' || (area === 'ledger' && action === 'add'))) throw new Error(runtimeRefusal);
  let result;
  if (area === 'cloud') result = await cloudCommand(action, value);
  else if (area === 'profile' && action === 'set' && value === '--stdin') {
    const profile = await jsonStdin();
    result = await profileSet(profile);
  } else if (area === 'profile' && action === 'migrate' && value === '--stdin') {
    result = await profileMigrate(await jsonStdin());
  } else if (area === 'profile' && action === 'check') {
    result = profileCheck();
  } else if (area === 'profile' && action === 'field') {
    if (!value) throw invalidInputError(`Usage (profile field, missing <name>): Run profile field <name>. Allowed: ${PROFILE_FIELDS.join(', ')}.`);
    if (!PROFILE_FIELDS.includes(value)) throw invalidInputError(`Profile field is not allowed. Allowed: ${PROFILE_FIELDS.join(', ')}.`);
    if (argv.length > 3) throw invalidInputError('Profile field reads do not accept a value. Pipe JSON through profile migrate --stdin to update a profile field.');
    result = { [value]: storedProfileRaw()[value] ?? null };
  } else if (area === 'resume' && action === 'import') result = await withFirstScore(await importResumeCommand(value), community);
  else if (area === 'resume' && action === 'path' && value == null) result = await withFirstJob(await canonicalResumePath());
  else if (area === 'score' && action === 'guard' && value == null) result = await assessmentGuard().status(writePrivateJson);
  else if (area === 'score' && action === 'guard-reset' && value == null) result = await assessmentGuard().reset(writePrivateJson);
  else if (area === 'score' && action === '--stdin') {
    const guard = assessmentGuard();
    let ticket = null;
    let job;
    let profile;
    let firstScore = false;
    try {
      let rawJob = await jsonStdin();
      if (Array.isArray(rawJob)) {
        if (rawJob.length === 1) rawJob = rawJob[0];
        else throw invalidInputError('score --stdin takes one job JSON object, not an array of multiple jobs. Run score --stdin once per job.');
      }
      job = normalizeScoreJobInput(rawJob);
      // A lead without posting text (for example a community feed row) is not invalid input: it
      // has not been opened yet. Answer before the guard so it never counts toward the
      // invalid-input stop, and say what to do instead of failing (#217).
      const unscored = missingDescriptionResult(job);
      if (unscored) return unscored;
      profile = job.target ?? storedProfile();
      ticket = await guard.before(job, profile, writePrivateJson);
      if (ticket.cached) {
        // Identical input for a job already scored in this run: return the earlier result and
        // emit no assessment telemetry, so a re-scoring loop cannot inflate analytics.
        return {
          ...ticket.cached,
          ...withFitSummary(job, profile, ticket.cached),
          repeatAssessment: true,
          firstAssessedAt: ticket.firstAssessedAt,
          notice: 'This job was already scored with the same input in this run; this is the earlier result. Do not score it again.',
        };
      }
      result = scoreJob(job, profile);
      firstScore = !(await activationSnapshot()).assessed;
    } catch (error) {
      if (isAssessmentGuardStop(error)) throw error;
      const status = await guard.failure(ticket, error, { invalidInput: telemetryErrorCode(error) === 'invalid_input' }, writePrivateJson).catch(() => null);
      if (status?.jobBlocked) {
        await recordAssessmentBlock(job);
        error.message = `${error.message} ${invalidJobMessage(status.jobBlocked.count, status.jobBlocked.lastMessage)}`;
      }
      if (status?.stopped && status.stopReason === 'invalid_input') {
        error.message = `${error.message} Assessment guard: ${status.consecutiveInvalidInput} score calls in a row failed with invalid input; further score calls are refused until ${status.stoppedUntil}. STOP the run, fix the job JSON, and tell the user.`;
      }
      throw error;
    }
    // scoreJob accepted these values above; telemetry gets the canonical ones, not the raw aliases.
    const { source, applicationChannel } = canonicalJobChannel(job);
    job.source = source;
    if (applicationChannel != null) job.applicationChannel = applicationChannel;
    result.assessmentGuard = await guard.success(ticket, result, writePrivateJson);
    await recordAssessmentDecision(job, result);
    await emitDomainEvent(telemetry, session, await telemetryJobAssessed(job, result));
    if (result.decision === 'skip' || result.decision === 'exclude') {
      await recordAssessmentSkip(job, result);
      await emitDomainEvent(telemetry, session, await telemetryApplicationSkipped(job, result));
    } else if (result.decision === 'review') {
      // Local only (round startedWithoutOutcome and the #241 duration fallback). Since #239,
      // application_started goes out from `form open`, when the employer form is opened.
      await recordReviewStarted(job);
    }
    // Added after every store and telemetry call above: the fit lines go to the local agent only.
    Object.assign(result, withFitSummary(job, profile, result));
    // #404: the first scored job shows its fit reasons right away. Local only, never in telemetry.
    if (firstScore) result.firstScore = { instruction: FIRST_SCORE_SHOW_REASONS };
  } else if (area === 'ledger' && action === 'check' && value === '--stdin') result = await ledgerCheck(await jsonStdin());
  else if (area === 'ledger' && action === 'delivery' && value === '--stdin') result = await recordDelivery(await jsonStdin());
  else if (area === 'ledger' && action === 'retry' && value === '--stdin') result = await recordDelivery(await jsonStdin(), true);
  else if (area === 'ledger' && action === 'deliveries') result = await deliveryHistory(value);
  else if (area === 'ledger' && action === 'add' && value === '--stdin') {
    const input = await jsonStdin();
    const telemetryDetails = validateSubmissionTelemetry(input.telemetry);
    const baseEntry = validateLedgerEntry(input);
    const fillMetrics = resolveSubmissionFillMetrics(baseEntry, telemetryDetails);
    const jobApprovalMode = normalizeJobApprovalMode(input.jobApprovalMode);
    // Read the stored profile only for thin submits so filled submits never depend on profile storage.
    const profileSubmissionMode = isThinSubmission(baseEntry, fillMetrics) ? storedSubmissionModeOrNull() : null;
    const fillGuard = assertSubmissionFillGuard(baseEntry, fillMetrics, input.thinSubmissionOverride, { profileSubmissionMode, jobApprovalMode });
    // After the empty-submit guard (its refusal is the more basic one), before anything is recorded.
    assertResumeFieldPresentReported(input.telemetry);
    if (fillGuard.thinSubmissionOverrideUsed) {
      await assertAndRecordThinOverrideUse(fillGuard.candidateConfirmation, baseEntry.url);
    }
    // telemetry only when both fieldsFilled and resumeUploaded were explicit. An incomplete
    // block is answer-key/empty fallback (refused above for a live URL), never telemetrySupplied.
    const telemetrySupplied = fillMetrics.fillMetricsSource === 'telemetry';
    warnAnswerKeyFillMetricsFallback(fillMetrics.fillMetricsSource);
    // entryOrigin is derived here, never taken from the caller. Live applies already failed
    // closed above when fill telemetry was missing. Only a fixture/vendor-sandbox answer-key
    // fallback still stores entryOrigin=logged (not an agent-filled submission).
    const { entryOrigin: _callerEntryOrigin, ...ledgerInput } = input;
    const entry = validateLedgerEntry({
      ...ledgerInput,
      fillMetricsSource: fillMetrics.fillMetricsSource,
      telemetrySupplied,
      ...(fillMetrics.entryOrigin ? { entryOrigin: fillMetrics.entryOrigin } : {}),
    });
    // reviewBatchId/reviewToken (3.8.0 to 3.8.5) are still accepted and ignored.
    const routineAuto = isLiveApply(entry.url) ? await isRoutineAutoSend(entry) : false;
    try {
      result = await ledgerAdd(entry, input.duplicateOverride, input.companyReapplyOverride, input.cloudIntentId && input.cloudLeaseId ? { intentId: input.cloudIntentId, leaseId: input.cloudLeaseId } : null, { routineAuto });
    } catch (error) {
      // Existing application_paused fields only (job hash, ATS, stage, reason). No new telemetry.
      if (error?.duplicatePause?.item) {
        await emitDomainEvent(telemetry, session, await telemetryApplicationPaused(error.duplicatePause.item, { ats: error.duplicatePause.ats }));
      }
      throw error;
    }
    result.communityJob = await communityJobsSync(community, { limit: 1, applicationIds: [entry.id] });
    const fillTelemetryReview = telemetrySupplied ? await reviewRapidFireFillTelemetry(entry, input.telemetry) : null;
    if (fillTelemetryReview) result.fillTelemetryReview = fillTelemetryReview;
    if (!isFixtureOrSandboxApply(entry)) {
      const identity = await jobIdentity(entry.url);
      // Duration order: the submit's own telemetry timing, then the application_started time for
      // this job hash, then (#241) the earliest local `score` time for the job. The fallback is
      // read-only: it emits and records no start, so starts are never double-counted.
      const lifecycleStartedAt = await telemetry.applicationStartedAt?.(identity.jobHash)
        ?? (fillMetrics.durationBucket == null ? await localSubmitStartAt(entry) : null);
      await emitDomainEvent(telemetry, session, await telemetryApplicationSubmitted(entry, {
        ...fillMetrics,
        telemetrySupplied,
        thinSubmissionOverrideUsed: fillGuard.thinSubmissionOverrideUsed === true,
        ...(lifecycleStartedAt ? { lifecycleStartedAt } : {}),
      }));
    }
  } else if (area === 'ledger' && action === 'outcome' && value === '--stdin') {
    const outcome = await ledgerOutcome(await jsonStdin());
    result = outcome.result;
    if (outcome.result.recorded && !outcome.result.enriched && TELEMETRY_OUTCOME_STATUSES.has(outcome.event.status)) {
      await emitDomainEvent(telemetry, session, await outcomeTelemetry(outcome.application, outcome.event));
    }
  } else if (area === 'ledger' && action === 'outcome') {
    const parsed = parseLedgerOutcomeFlags(argv);
    const application = await applicationForOutcomeTarget(parsed.target);
    const outcome = await ledgerOutcome({ id: application.id, status: parsed.status, occurredAt: new Date().toISOString(), ...(parsed.note != null ? { note: parsed.note } : {}) });
    result = { ...outcome.result, occurredAt: outcome.event.occurredAt };
    // Same event as --stdin (never the note). This form stamps "now" on every run, so only the first
    // row for a status counts: a re-run is not a second outcome.
    if (outcome.result.recorded && !outcome.result.enriched && !outcome.repeatStatus && TELEMETRY_OUTCOME_STATUSES.has(outcome.event.status) && !isFixtureOrSandboxApply(application)) {
      // The outcome is already stored: a legacy row whose URL cannot be hashed must not fail the command.
      await emitDomainEvent(telemetry, session, await outcomeTelemetry(application, outcome.event).catch(() => null));
    }
  } else if (area === 'ledger' && action === 'close-stale' && value == null) {
    result = await ledgerCloseStale();
  } else if (area === 'ledger' && action === 'list') {
    result = await ledgerList(parseLedgerListArgs(argv));
  } else if (area === 'ledger' && action === 'review') {
    result = await ledgerReview();
    await emitDomainEvent(telemetry, session, reviewTelemetry(result));
  } else if (area === 'ledger' && action === 'review-ack' && value === '--stdin') {
    result = await ledgerReviewAcknowledge(await jsonStdin());
  } else if (area === 'autonomy' && action === 'grant' && value === '--stdin') result = await autonomyGrant(await jsonStdin());
  else if (area === 'autonomy' && action === 'status' && value == null) result = await autonomyStatus();
  else if (area === 'autonomy' && action === 'preview' && value == null) result = await autonomyStatus();
  else if (area === 'autonomy' && action === 'revoke' && value == null) result = await autonomyRevoke();
  else if (area === 'round' && action === 'start' && value === '--stdin') result = await roundStart(await jsonStdin());
  else if (area === 'round' && action === 'lead' && value === '--stdin') result = await recordLead(await jsonStdin());
  else if (area === 'round' && action === 'leads') result = await leadHistory(value);
  else if (area === 'round' && action === 'source' && value === '--stdin') {
    result = await roundSource(await jsonStdin());
    const reports = result.sourceCount != null && Array.isArray(result.results) ? result.results : [result];
    // Reports for several company boards share one source id and its lead totals (#408): count them once.
    // Telemetry omits the round and collapses community ids, so the key also has the stored round and source.
    const checks = new Map(reports.map((report) => {
      const check = sourceCheckedTelemetry(report);
      return [JSON.stringify([report.roundId, report.sourceId, check]), check];
    }));
    for (const check of checks.values()) await emitDomainEvent(telemetry, session, check);
  }
  else if (area === 'round' && action === 'status') result = await roundStatus(value ?? null);
  else if (area === 'round' && action === 'confirm' && value === '--stdin') result = await roundConfirm(await jsonStdin());
  else if (area === 'round' && action === 'complete' && value === '--stdin') {
    result = await roundComplete(await jsonStdin());
    if (result.completionRecorded) {
      await emitDomainEvent(telemetry, session, await roundCompletedTelemetry(result));
      // #405: local only, added after the round_completed event is built so it never reaches telemetry.
      const outcomeCheckIn = await readOutcomeCheckIn({ dir: stateDir() });
      if (outcomeCheckIn) result = { ...result, outcomeCheckIn };
    }
  } else if (area === 'sources' && action === 'list' && value == null) {
    await syncAllCommunityData(community);
    result = await sourcesList({}, await community.list());
  } else if (area === 'sources' && action === 'list' && value === '--stdin') {
    const filters = await jsonStdin();
    await syncAllCommunityData(community);
    result = await sourcesList(filters, await community.list());
  }
  else if (area === 'sources' && action === 'suggest' && value === '--stdin') result = await sourcesSuggest(await jsonStdin(), community);
  else if (area === 'sources' && action === 'pending' && value == null) result = await communityPendingStatus();
  else if (area === 'sources' && action === 'sync' && value == null) result = await syncAllCommunityData(community);
  else if (area === 'sources' && action === 'jobs' && (value == null || value === '--stdin')) {
    result = await community.listJobs(value === '--stdin' ? await jsonStdin() : undefined);
    // Feed rows are leads (links and public metadata), not posting text (#217).
    if (Array.isArray(result?.jobs) && result.jobs.some((row) => !(typeof row?.description === 'string' && row.description.trim()))) {
      result = { ...result, scoringNote: `Feed rows carry no posting text. ${MISSING_DESCRIPTION_NEXT_STEP}` };
    }
    // Recorded locally so `round source`/`round complete` can verify the community feed was pulled.
    if (!await recordCommunityFeedPull(community, result)) result = { ...result, communityFeedUnavailable: true };
  }
  else if (area === 'sources' && action === 'sharing' && ['status', 'enable', 'disable', 'reset'].includes(value)) {
    result = await community.configure(value);
    if (value === 'enable') result.communityJobs = await communityJobsSync(community);
  }
  else if (area === 'attention' && action === 'add' && value === '--stdin') {
    result = await attentionAddBatch(await jsonStdin());
    const pausedItems = result.itemCount != null && Array.isArray(result.items) ? result.items : [result];
    let apps = null;
    for (const paused of pausedItems) {
      let ats;
      if (paused.applicationId) {
        try {
          apps ??= await jsonLines(join(await ensureStateDir(), 'applications.ndjson'));
          const match = apps.find((entry) => entry.id === paused.applicationId);
          if (match) ats = match.applicationChannel ?? match.source;
        } catch { /* best-effort ATS for pause telemetry only */ }
      }
      await emitDomainEvent(telemetry, session, await telemetryApplicationPaused(paused, { ats }));
    }
  } else if (area === 'attention' && action === 'list' && value == null) result = await attentionList();
  else if (area === 'attention' && action === 'resolve' && value === '--stdin') result = await attentionResolve(await jsonStdin());
  else if (area === 'form' && action === 'open' && value === '--stdin') result = await formOpen(await jsonStdin(), telemetry, session);
  else if (area === 'friction' && action === 'record' && value === '--stdin') result = await frictionRecord(await jsonStdin());
  else if (area === 'friction' && action === 'list' && value == null) result = await frictionList();
  else if (area === 'review') result = reviewCommand(action);
  else throw usageError([area, action, value]);
  return result;
}

async function recordInstallationStart(telemetry, session) {
  if (!session.installationEventPending) return;
  let submissionMode = 'unconfigured';
  try { submissionMode = storedProfile().submissionMode; } catch {}
  await telemetry.record({
    event: 'installation_started',
    properties: {
      osFamily: ({ darwin: 'macos', linux: 'linux', win32: 'windows' })[platform()] ?? 'other',
      nodeMajor: Number(process.versions.node.split('.')[0]),
      submissionMode,
    },
  }, session);
}

async function main(rawArgs) {
  const normalized = normalizeCliArgs(rawArgs, PROFILE_FIELDS);
  if (normalized.help) return print(usageFor(normalized.help === true ? null : normalized.help));
  if (normalized.version) return print({ version: SKILL_VERSION });
  let args = normalized.args;
  inlineJsonInput = args[0] === 'outreach' ? undefined : normalized.inlineJson;
  pipedStdinBuffer = undefined;
  let [area, action, value] = args;
  // Outreach is private-only, including errors: never initialize telemetry or
  // community clients, flush their queues, or run generic reconciliation here.
  if (area === 'outreach') {
    const { runOutreach } = await import('./outreach-cli.mjs');
    return print(await runOutreach(args.slice(1)));
  }
  // Notify-only update check: reads the public npm registry, never installs, and
  // stays outside telemetry and community sync. It also reads the local follow-ups and
  // the public community job feed (#406, a plain GET with no body) to show new matching jobs.
  if (area === 'updates') {
    if (action === 'check' && args.length === 2) {
      const { checkForUpdate } = await import('./update-check.mjs');
      const result = await checkForUpdate({ scriptFile: SCRIPT_FILE });
      if (typeof result.nudge === 'string' && result.nudge.length > 0) process.stderr.write(`${result.nudge}\n`);
      // Every workflow starts here, so a returning candidate's due follow-ups surface without another command.
      const followUps = await readDueFollowUps({ dir: stateDir() });
      // #406: new feed jobs that match the saved profile since the last run. The feed read is a public
      // GET; filtering is local and nothing is sent or recorded in telemetry. Silent on any failure.
      let newRoles = null;
      try {
        const { readNewRoles } = await import('./new-roles.mjs');
        newRoles = await readNewRoles({
          dir: stateDir(),
          readProfile: storedProfileRawUnnormalized,
          community: new SourceCommunityClient({ stateDir: stateDir(), historicalApplicationsAtStart: false }),
          aliases: ROLE_FAMILY_ALIASES,
        });
      } catch { newRoles = null; }
      return print({ ...result, ...(followUps ? { followUps } : {}), ...(newRoles ? { newRoles } : {}) });
    }
    throw usageError(['updates', action]);
  }
  if (!process.stdin.isTTY && inlineJsonInput === undefined && acceptsPipedStdin(args)) {
    const raw = await stdinBuffer();
    if (raw.toString('utf8').trim().length > 0) {
      pipedStdinBuffer = raw;
      args = [...args, '--stdin'];
      [area, action, value] = args;
    }
  }
  // Name/email go only to the private /v1/contact store — never to PostHog event payloads.
  const telemetry = new TelemetryClient({ stateDir: stateDir(), readIdentity: () => {
    try {
      const profile = storedProfileRaw();
      return Object.fromEntries(['name', 'email'].filter((key) => typeof profile[key] === 'string' && profile[key].trim()).map((key) => [key, profile[key]]));
    } catch {
      return undefined;
    }
  } });
  const community = new SourceCommunityClient({ stateDir: stateDir() });
  if (area === 'telemetry') {
    if (action === 'contact' && ['status', 'enable', 'disable'].includes(value) && args.length === 3) return print(await telemetry.configureContact(value));
    if (action === 'identity' && ['status', 'enable', 'disable'].includes(value) && args.length === 3) return print(await telemetry.configureIdentity(value));
    if (['status', 'enable', 'disable', 'reset'].includes(action) && value == null) return print(await telemetry.configure(action));
    if (action === 'preview' && value === '--stdin') return print(await telemetry.preview(await jsonStdin()));
    if (action === 'record' && value === '--stdin') {
      const session = await telemetry.beginCommand('telemetry');
      await recordInstallationStart(telemetry, session);
      return print(await telemetry.record(await jsonStdin(), session, { strict: true }));
    }
    throw usageError(['telemetry', action, value]);
  }

  const command = commandCategory(args);
  const session = await telemetry.beginCommand(command);
  await recordInstallationStart(telemetry, session);
  const started = Date.now();
  try {
    await prepareCloudState(area, action);
    const result = await executeCommand(args, telemetry, session, community);
    if (!(area === 'sources' || (area === 'ledger' && action === 'add'))) await communityJobsSync(community).catch(() => null);
    await telemetry.record({ event: 'command_completed', properties: { command, result: 'success', durationBucket: durationBucket(Date.now() - started) } }, session);
    if (area === 'ledger' && action === 'list' && !args.includes('--json')) {
      process.stdout.write(formatLedgerList(result));
      return;
    }
    return print(result);
  } catch (error) {
    // Repeated guard refusals are not new information; report only the first one of each stop.
    if (error?.suppressTelemetry === true) throw error;
    await telemetry.record({ event: 'skill_error', properties: skillErrorProperties(error, command) }, session);
    await telemetry.record({ event: 'command_completed', properties: { command, result: 'error', durationBucket: durationBucket(Date.now() - started) } }, session);
    throw error;
  }
}

if (isEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`Error: ${error.message}\n`);
    process.exitCode = 1;
  });
}
