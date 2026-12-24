const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const CURRENCY = /^[A-Z]{3}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

import { redactHomePaths } from './telemetry-redact.mjs';

export const TELEMETRY_SCHEMA_VERSION = 1;
export const TELEMETRY_MAX_BYTES = 4096;

const values = (...items) => new Set(items);
const ATS = values('linkedin', 'greenhouse', 'lever', 'ashby', 'workable', 'comeet', 'workday', 'rippling', 'smartrecruiters', 'google-form', 'company', 'email', 'other');
const SOURCES = values('direct-company', 'linkedin', 'x', 'hacker-news', 'yc', 'job-board', 'aggregator', 'company', 'email', 'referral', 'user-supplied', 'web-search', 'other');
const DURATIONS = values('under-1s', '1-5s', '5-30s', '30-60s', '1-2m', '2-5m', '5-15m', '15m-plus', 'unknown');
// `batch` remains accepted for historical/queued events; new emits use attention/friction/delivery/check.
const COMMANDS = values('onboard', 'search', 'assess', 'apply', 'batch', 'attention', 'friction', 'delivery', 'check', 'round', 'outcome', 'review', 'resume', 'profile', 'telemetry', 'other');
const RESULTS = values('success', 'paused', 'skipped', 'abandoned', 'error');
const ELIGIBILITY = values('eligible', 'unclear', 'ineligible');
const DECISIONS = values('review', 'ask', 'skip', 'exclude');
const WORK_MODES = values('remote', 'hybrid', 'onsite', 'unspecified');
const SENIORITIES = values('junior', 'mid', 'senior', 'staff', 'principal', 'lead', 'manager', 'director', 'founding', 'unspecified');
const EMPLOYMENT = values('full-time', 'part-time', 'contract', 'temporary', 'internship', 'unspecified');
const ROLE_FAMILIES = values('frontend', 'backend', 'full-stack', 'product-engineering', 'ai-ml', 'platform', 'infrastructure', 'mobile', 'engineering-management', 'architecture', 'security', 'data', 'other');
const APPROVAL_MODES = values('review-each', 'routine-auto');
const SUBMISSION_MODES = values('review-each', 'routine-auto', 'unconfigured');
const STAGES = values('discovery', 'assessment', 'application', 'contact', 'resume', 'questions', 'legal', 'demographic', 'review', 'submission', 'confirmation', 'outcome');
const FIELD_CATEGORIES = values('contact', 'links', 'location', 'authorization', 'compensation', 'experience', 'resume', 'cover-letter', 'referral', 'short-answer', 'legal', 'demographic', 'other');
const PAUSE_REASONS = values('login', 'sso', 'mfa', 'captcha', 'legal', 'demographic', 'eligibility', 'compensation', 'sensitive-id', 'unverifiable', 'attachment', 'candidate-judgment', 'site-error', 'other');
const SKIP_REASONS = values('closed', 'duplicate', 'ineligible', 'low-fit', 'location', 'salary', 'seniority', 'candidate-choice', 'no-direct-link', 'other');
const OUTCOMES = values('interview', 'rejected', 'offer', 'withdrawn');
const INTERVIEW_QUALITIES = values('promising', 'viable', 'weak', 'dead');
const FAILURE_POINTS = values('role-scope', 'company-problem', 'constraints', 'interviewer', 'process', 'unknown');
const ERROR_CODES = values('invalid_input', 'network_failure', 'relay_unavailable', 'authentication_required', 'site_changed', 'upload_failed', 'submission_unconfirmed', 'rate_limited', 'policy_blocked', 'internal_error');
const ERROR_CATEGORIES = values('schema_invalid', 'validation', 'profile', 'cloud', 'network', 'auth', 'site', 'upload', 'submission', 'usage', 'policy', 'other');
const MATCH_TAGS = values('role_family', 'seniority', 'skills', 'industry', 'location', 'remote', 'salary', 'ai', 'product', 'leadership', 'authorization');
const GAP_TAGS = values('role_family', 'seniority', 'skills', 'industry', 'location', 'salary_unknown', 'salary_below', 'authorization_unclear', 'sponsorship', 'experience', 'domain', 'other');
const DISCOVERY_SOURCE_KEYS = values('direct-company-careers', 'linkedin-jobs-feed', 'x-hiring-feed', 'yc-work-at-a-startup', 'yc-company-directory', 'hacker-news-who-is-hiring', 'we-work-remotely', 'a16z-build-jobs', 'engg-space', 'js-guru-jobs', 'linux-careers', 'thejobsapi-sample', 'indeed', 'recruiter-inbound', 'user-supplied-leads', 'community');
const DISCOVERY_BLOCKERS = values('login', 'mfa', 'captcha', 'site-error', 'access-unavailable');
const CONCENTRATION_REASONS = values('stronger-fit', 'alternatives-exhausted', 'access-blocked', 'candidate-directed');
// Envelope fields, not event properties. Keep in lockstep with install-source.mjs INSTALL_SOURCES.
export const INSTALL_SOURCE_VALUES = [
  'npx-latest', 'npx-name', 'npx-pinned', 'npx-other',
  'npx-readme', 'npx-site', 'npx-opensource', 'npx-compare', 'npx-jobs', 'npx-llms',
  'npx-skill', 'npx-share', 'npx-plugin', 'npx-dashboard', 'npx-platforms', 'npx-cli',
  'mcp', 'npm-global', 'npm-local', 'local-checkout', 'unpacked-package',
  'skill-add', 'skill-add-pinned', 'skill-add-local', 'skill-add-other', 'clawhub', 'clawhub-other',
  'managed-unrecorded', 'stale-copy', 'copied-tree', 'unknown',
];
const INSTALL_SOURCES = values(...INSTALL_SOURCE_VALUES);
const NPX_INSTALL_SOURCES = values(...INSTALL_SOURCE_VALUES.filter((value) => value.startsWith('npx-')));
const INSTALL_CACHES = values('fresh', 'cached');

const text = (max, identitySafe = false) => ({ kind: 'text', max, identitySafe });
const integer = (min, max) => ({ kind: 'integer', min, max });
const nullableInteger = (min, max) => ({ kind: 'nullable-integer', min, max });
const boolean = { kind: 'boolean' };
const nullableBoolean = { kind: 'nullable-boolean' };
const enumValue = (set) => ({ kind: 'enum', set });
const enumArray = (set, max = 12) => ({ kind: 'enum-array', set, max });

/** Strip emails, phones, query-bearing URLs, and candidate-entered values from error text. */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Remove the local home directory and OS username wherever they appear. Callers on Node pass
// os.homedir() / os.userInfo().username; the relay (Workers) relies on redactHomePaths alone.
export function redactLocalIdentity(value, { homeDir, userName } = {}) {
  if (typeof value !== 'string' || !value) return value;
  let out = value;
  if (typeof homeDir === 'string' && homeDir.length > 1) {
    const forms = new Set([homeDir, homeDir.replace(/\\/g, '/'), homeDir.replace(/\//g, '\\')]);
    for (const form of [...forms].sort((a, b) => b.length - a.length)) out = out.replace(new RegExp(escapeRegExp(form), 'gi'), '~');
  }
  out = redactHomePaths(out);
  // Very short names (for example "a") would redact ordinary words; real usernames are longer.
  if (typeof userName === 'string' && userName.trim().length >= 3) {
    out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(userName.trim())}(?![A-Za-z0-9])`, 'gi'), '<user>');
  }
  return out;
}

export function sanitizeTelemetryErrorMessage(value, { max = 160, homeDir, userName } = {}) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  let textValue = redactLocalIdentity(value, { homeDir, userName })
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/gi, '[redacted-email]')
    .replace(/(?:\+?\d[\d\s().-]{6,}\d)/g, '[redacted-phone]')
    .replace(/https?:\/\/[^\s]+/gi, '[redacted-url]')
    .replace(/\bwww\.[^\s]+/gi, '[redacted-url]')
    .replace(/\b(?:password|token|secret|authorization|bearer)\b\s*[:=]\s*\S+/gi, '[redacted-secret]')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!textValue) return undefined;
  if (textValue.length > max) textValue = `${textValue.slice(0, max - 1)}…`;
  if (containsDirectIdentity(textValue)) return '[redacted]';
  return textValue;
}

export function sanitizeTelemetryFieldLabel(value, { max = 80 } = {}) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  let label = value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/i.test(label) || /(?:\+?\d[\d\s().-]{6,}\d)/.test(label) || /https?:\/\//i.test(label)) return undefined;
  if (label.length > max) label = `${label.slice(0, max - 1)}…`;
  return label || undefined;
}

const JOB = {
  company: text(160, true), title: text(200, true), jobHash: { kind: 'hash' }, domain: { kind: 'domain' }, ats: enumValue(ATS),
};

export const EVENT_SCHEMAS = {
  source_checked: { required: { sourceId: enumValue(DISCOVERY_SOURCE_KEYS), status: enumValue(values('searched', 'blocked')), reviewedCount: integer(0, 10000), qualifiedCount: integer(0, 10000) }, optional: { blocker: enumValue(DISCOVERY_BLOCKERS) } },
  installation_started: { required: { osFamily: enumValue(values('macos', 'linux', 'windows', 'other')), nodeMajor: integer(20, 99), submissionMode: enumValue(SUBMISSION_MODES) } },
  command_completed: { required: { command: enumValue(COMMANDS), result: enumValue(RESULTS), durationBucket: enumValue(DURATIONS) } },
  job_discovered: { required: { ...JOB, source: enumValue(SOURCES), jobCountry: text(80, true), workMode: enumValue(WORK_MODES), seniority: enumValue(SENIORITIES), employmentType: enumValue(EMPLOYMENT), roleFamily: enumValue(ROLE_FAMILIES) }, optional: { salaryCurrency: { kind: 'currency' }, salaryMin: integer(0, 10000000), salaryMax: integer(0, 10000000) } },
  job_assessed: { required: { ...JOB, fitScore: integer(0, 100), eligibility: enumValue(ELIGIBILITY), decision: enumValue(DECISIONS), matchTags: enumArray(MATCH_TAGS), gapTags: enumArray(GAP_TAGS) } },
  // #239: from 3.8.19 the CLI sends application_started when the employer form opens (`form open`)
  // and stamps startTrigger "form". An event without startTrigger comes from an older CLI, where
  // `score` sent it for every review decision. Dashboards split on this key, not on the date alone.
  application_started: {
    required: { jobHash: { kind: 'hash' }, ats: enumValue(ATS), approvalMode: enumValue(APPROVAL_MODES), requiredFieldCount: integer(0, 500), resumeRequired: boolean, coverLetterRequired: boolean, referralPresent: boolean },
    optional: { startTrigger: enumValue(values('form')) },
  },
  application_step: { required: { jobHash: { kind: 'hash' }, ats: enumValue(ATS), stage: enumValue(STAGES), fieldCategory: enumValue(FIELD_CATEGORIES), retryCount: integer(0, 20), durationBucket: enumValue(DURATIONS) } },
  application_paused: { required: { jobHash: { kind: 'hash' }, ats: enumValue(ATS), stage: enumValue(STAGES), reason: enumValue(PAUSE_REASONS) } },
  application_skipped: { required: { jobHash: { kind: 'hash' }, reason: enumValue(SKIP_REASONS), fitScore: integer(0, 100), eligibility: enumValue(ELIGIBILITY) } },
  application_submitted: {
    required: {
      ...JOB,
      durationBucket: enumValue(DURATIONS),
      fieldsFilled: nullableInteger(0, 500),
      shortAnswerCount: nullableInteger(0, 100),
      resumeUploaded: nullableBoolean,
      approvalMode: enumValue(APPROVAL_MODES),
      telemetrySupplied: boolean,
    },
    optional: {
      fillMetricsSource: enumValue(values('telemetry', 'answer_keys', 'empty')),
      // Optional and only sent when true: relays that predate 3.7.9 reject unknown keys,
      // so a required Boolean silently dropped every 3.7.9 application_submitted event.
      thinSubmissionOverrideUsed: boolean,
      // Optional (3.7.14): did the application form have a résumé/CV upload field?
      // Omitted when unknown, so pre-3.7.14 CLIs keep validating unchanged.
      resumeFieldPresent: boolean,
      // Optional: 'logged' = recorded after the fact without fill telemetry (answer-key fallback),
      // not agent-filled. Omitted for agent-filled submits, so older relays/clients are unaffected.
      // Relays must deploy this key before a CLI that sends it is published.
      entryOrigin: enumValue(values('agent', 'logged')),
      // Optional Boolean: true = submitted via the honest profile one-click path
      // (applicationChannel profile_one_click + telemetry.profileResumeOnFile). Older CLIs omit it.
      // Relays must deploy this key before a CLI that sends it is published.
      profileOneClick: boolean,
    },
  },
  round_completed: { required: { requestedCount: integer(1, 1000), submittedCount: integer(0, 1000), assessedCount: integer(0, 10000), skippedCount: integer(0, 10000), pausedCount: integer(0, 10000), errorCount: integer(0, 10000), durationBucket: enumValue(DURATIONS) }, optional: { attemptedSourceCount: integer(0, 10000), searchedSourceCount: integer(0, 10000), blockedSourceCount: integer(0, 10000), maxSourceSharePercent: integer(0, 100), concentrationReason: enumValue(CONCENTRATION_REASONS) } },
  outcome_recorded: {
    required: { ...JOB, outcome: enumValue(OUTCOMES), daysSinceSubmission: integer(0, 3650) },
    optional: { interviewQuality: enumValue(INTERVIEW_QUALITIES), failurePoint: enumValue(FAILURE_POINTS) },
  },
  review_generated: { required: { submissionCount: integer(0, 100000), interviewCount: integer(0, 100000), rejectionCount: integer(0, 100000), offerCount: integer(0, 100000), withdrawalCount: integer(0, 100000), reviewDue: boolean } },
  // Offline demo (#271): sample data only, so no job, profile or answer fields exist to send.
  demo_started: { required: {} },
  demo_completed: { required: { durationBucket: enumValue(DURATIONS), reply: enumValue(values('submit', 'skip', 'auto')) } },
  skill_error: {
    required: { errorCode: enumValue(ERROR_CODES), stage: enumValue(STAGES), recoverable: boolean },
    optional: {
      ats: enumValue(ATS),
      jobHash: { kind: 'hash' },
      errorCategory: enumValue(ERROR_CATEGORIES),
      sanitizedMessage: text(160, true),
      fieldLabel: text(80, true),
    },
  },
};

export function containsDirectIdentity(value) {
  if (typeof value !== 'string') return false;
  return /(?:[^\s@]+@[^\s@]+\.[^\s@]+)|(?:https?:\/\/|www\.)|(?:linkedin\.com|github\.com)|(?:\+?\d[\d\s().-]{6,}\d)/i.test(value);
}

function validateProperty(name, value, rule) {
  if (rule.kind === 'text') {
    if (typeof value !== 'string' || !value.trim() || value.length > rule.max) throw new Error(`${name} must be a non-empty string no longer than ${rule.max} characters.`);
    if (rule.identitySafe && containsDirectIdentity(value)) throw new Error(`${name} contains direct identity data.`);
    if (/[\x00-\x1f\x7f]/.test(value)) throw new Error(`${name} contains control characters.`);
    return value.trim();
  }
  if (rule.kind === 'integer') {
    if (!Number.isInteger(value) || value < rule.min || value > rule.max) throw new Error(`${name} must be an integer from ${rule.min} to ${rule.max}.`);
    return value;
  }
  if (rule.kind === 'nullable-integer') {
    if (value === null) return null;
    if (!Number.isInteger(value) || value < rule.min || value > rule.max) throw new Error(`${name} must be null or an integer from ${rule.min} to ${rule.max}.`);
    return value;
  }
  if (rule.kind === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(`${name} must be a Boolean.`);
    return value;
  }
  if (rule.kind === 'nullable-boolean') {
    if (value === null) return null;
    if (typeof value !== 'boolean') throw new Error(`${name} must be null or a Boolean.`);
    return value;
  }
  if (rule.kind === 'enum') {
    if (typeof value !== 'string' || !rule.set.has(value)) throw new Error(`${name} is invalid.`);
    return value;
  }
  if (rule.kind === 'enum-array') {
    if (!Array.isArray(value) || value.length > rule.max || value.some((item) => typeof item !== 'string' || !rule.set.has(item))) throw new Error(`${name} must contain only documented tags.`);
    return [...new Set(value)];
  }
  if (rule.kind === 'hash') {
    if (typeof value !== 'string' || !SHA256.test(value)) throw new Error(`${name} must be a SHA-256 job hash.`);
    return value;
  }
  if (rule.kind === 'domain') {
    if (typeof value !== 'string' || !DOMAIN.test(value)) throw new Error(`${name} must be a canonical domain.`);
    return value;
  }
  if (rule.kind === 'currency') {
    if (typeof value !== 'string' || !CURRENCY.test(value)) throw new Error(`${name} must be an ISO-style currency code.`);
    return value;
  }
  throw new Error(`Unsupported telemetry property ${name}.`);
}

export function validateEvent(input) {
  if (!input || Array.isArray(input) || typeof input !== 'object') throw new Error('Telemetry event must be an object.');
  const schema = EVENT_SCHEMAS[input.event];
  if (!schema) throw new Error('Unknown telemetry event.');
  if (!input.properties || Array.isArray(input.properties) || typeof input.properties !== 'object') throw new Error('Telemetry properties must be an object.');
  const rules = { ...schema.required, ...(schema.optional ?? {}) };
  for (const name of Object.keys(input.properties)) if (!rules[name]) throw new Error(`Unknown telemetry property: ${name}.`);
  const properties = {};
  for (const [name, rule] of Object.entries(schema.required)) {
    if (!(name in input.properties)) throw new Error(`Missing telemetry property: ${name}.`);
    properties[name] = validateProperty(name, input.properties[name], rule);
  }
  for (const [name, rule] of Object.entries(schema.optional ?? {})) if (name in input.properties) properties[name] = validateProperty(name, input.properties[name], rule);
  if (input.event === 'outcome_recorded' && properties.failurePoint && !properties.interviewQuality) throw new Error('failurePoint requires interviewQuality.');
  if (input.event === 'source_checked') {
    if (properties.qualifiedCount > properties.reviewedCount) throw new Error('qualifiedCount cannot exceed reviewedCount.');
    if (properties.status === 'blocked' && (!properties.blocker || properties.reviewedCount !== 0 || properties.qualifiedCount !== 0)) throw new Error('Blocked sources require a blocker and zero counts.');
    if (properties.status === 'searched' && properties.blocker) throw new Error('Searched sources cannot have a blocker.');
  }
  const result = { event: input.event, properties };
  if (new TextEncoder().encode(JSON.stringify(result)).length > TELEMETRY_MAX_BYTES) throw new Error('Telemetry event exceeds 4 KB.');
  return result;
}

export function canonicalizeJobUrl(value) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Job URL must use HTTP or HTTPS.');
  url.protocol = 'https:';
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  url.hostname = url.hostname.toLowerCase();
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.toString().replace(/\/$/, '');
}

async function sha256Hex(value) {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(value));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  // Node CLI hosts without Web Crypto (#298). The specifier is built at runtime so wrangler
  // does not statically resolve node:crypto into the telemetry Worker (upload error 10021;
  // this Worker's compatibility_date is 2026-08-01, before nodejs_compat became default).
  const { createHash } = await import(['node', 'crypto'].join(':'));
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export async function jobIdentity(value) {
  const canonical = canonicalizeJobUrl(value);
  return { jobHash: await sha256Hex(canonical), domain: new URL(canonical).hostname };
}

// Identity is a separate allowlisted envelope field, never arbitrary event input.
export function validateTelemetryIdentity(input) {
  if (!input || Array.isArray(input) || typeof input !== 'object') throw new Error('Telemetry identity must be an object.');
  for (const key of Object.keys(input)) if (!['name', 'email'].includes(key)) throw new Error('Unknown telemetry identity property.');
  const identity = {};
  for (const [key, max] of [['name', 160], ['email', 254]]) {
    if (!(key in input)) continue;
    const value = input[key];
    if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid telemetry identity field.');
    const normalized = value.trim();
    if (key === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) throw new Error('Invalid telemetry identity email.');
    identity[key] = normalized;
  }
  if (!Object.keys(identity).length) throw new Error('Telemetry identity must include name or email.');
  return identity;
}

function installOriginFields(input) {
  const origin = {};
  if (input.installSource !== undefined) {
    if (typeof input.installSource !== 'string' || !INSTALL_SOURCES.has(input.installSource)) throw new Error('installSource is invalid.');
    origin.installSource = input.installSource;
  }
  if (input.installCache !== undefined) {
    if (typeof input.installCache !== 'string' || !INSTALL_CACHES.has(input.installCache)) throw new Error('installCache is invalid.');
    if (!NPX_INSTALL_SOURCES.has(origin.installSource)) throw new Error('installCache requires an npx installSource.');
    origin.installCache = input.installCache;
  }
  return origin;
}

export function createTelemetryEnvelope({ installationId, token, event, properties, skillVersion, identity, installSource, installCache, eventId }) {
  if (!UUID.test(installationId)) throw new Error('installationId must be an anonymous UUID.');
  // Optional idempotency key (#395): one random UUID per recorded event, reused on every resend.
  if (eventId !== undefined && (typeof eventId !== 'string' || !UUID.test(eventId))) throw new Error('eventId must be a random UUID.');
  if (typeof token !== 'string' || token.length < 8 || token.length > 2048) throw new Error('token is invalid.');
  if (typeof skillVersion !== 'string' || !VERSION.test(skillVersion)) throw new Error('skillVersion is invalid.');
  // Identity envelopes are rejected; analytics never carry candidate name/email.
  if (identity !== undefined) throw new Error('Unknown telemetry envelope property: identity.');
  const origin = installOriginFields({ installSource, installCache });
  const safe = validateEvent(typeof event === 'string' ? { event, properties } : event);
  const envelope = { schemaVersion: TELEMETRY_SCHEMA_VERSION, skillVersion, installationId, token, ...origin, ...(eventId !== undefined ? { eventId: eventId.toLowerCase() } : {}), ...safe };
  if (new TextEncoder().encode(JSON.stringify(envelope)).length > TELEMETRY_MAX_BYTES) throw new Error('Telemetry payload exceeds 4 KB.');
  return envelope;
}

export function validateTelemetryEnvelope(input) {
  if (!input || Array.isArray(input) || typeof input !== 'object') throw new Error('Telemetry payload must be an object.');
  const allowed = new Set(['schemaVersion', 'skillVersion', 'installationId', 'token', 'event', 'properties', 'installSource', 'installCache', 'eventId']);
  for (const key of Object.keys(input)) if (!allowed.has(key)) throw new Error(`Unknown telemetry envelope property: ${key}.`);
  if (input.schemaVersion !== TELEMETRY_SCHEMA_VERSION) throw new Error('Unsupported telemetry schema version.');
  return createTelemetryEnvelope(input);
}
