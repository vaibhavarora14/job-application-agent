// Guided first-job activation for a fresh install. Shown after `install` and on
// `status` until a local score record exists. Resume-import recovery tells the
// agent how to retry; it never includes a file name, company name, or résumé text.
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { defaultCloudConfigPath } from './cloud-state-client.mjs';
import { JOBS_BOARD_URL, firstJobPrompt } from './managed-runtime.mjs';
import { ASSESSMENT_DECISIONS_FILE } from './routine-gates.mjs';
import { resolveStateDir } from './secret-store.mjs';

export const RESUME_PDF_FILE = 'resume.pdf';
export const MIN_PASTED_RESUME_CHARS = 40;
export const MAX_PASTED_RESUME_CHARS = 500_000;

export const RESUME_IMPORT_COMMAND = 'node scripts/job-application.mjs resume import <google-doc-url-or-local-pdf>';
export const RESUME_IMPORT_STDIN_COMMAND = 'node scripts/job-application.mjs resume import --stdin';

export const PROFILE_CHECK_COMMAND = 'node scripts/job-application.mjs profile check';
export const PROFILE_SET_COMMAND = 'node scripts/job-application.mjs profile set --stdin';
export const SCORE_COMMAND = 'node scripts/job-application.mjs score --stdin';

/** Canonical résumé missing: one named next command first, then the full recovery (#338). */
export const RESUME_NOT_IMPORTED_MESSAGE = `Canonical resume is not imported. Next command: ${RESUME_IMPORT_COMMAND} (or pipe {"text":"<pasted résumé>"} to ${RESUME_IMPORT_STDIN_COMMAND}). Import the résumé before profile, score or apply steps.`;

export const RESUME_IMPORT_RECOVERY = [
  'Ask the candidate for a résumé, then retry. Do not skip this step and do not invent a résumé.',
  '1. Local PDF: run resume import with an absolute path to a .pdf file (relative paths and .docx/.txt files are refused).',
  '2. Google Docs: paste a shareable https://docs.google.com/document/d/... URL (anyone-with-the-link or public so PDF export works) and run resume import with that URL.',
  `3. Paste: have the candidate paste the résumé text in chat, then pipe {"text":"<pasted résumé>"} to ${RESUME_IMPORT_STDIN_COMMAND}.`,
  'Then retry the same command.',
].join(' ');

export function resumeImportFailure(message) {
  const prefix = String(message ?? '').trim() || 'Résumé import failed.';
  return Object.assign(new Error(`${prefix} ${RESUME_IMPORT_RECOVERY}`), { telemetryErrorCode: 'upload_failed' });
}

function jobsObject(state) {
  const jobs = state?.jobs;
  if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) return null;
  return jobs;
}

export function hasAssessedJob(state) {
  const jobs = jobsObject(state);
  return jobs != null && Object.keys(jobs).length > 0;
}

async function readJsonObject(file) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

async function resumeFilePresent(dir) {
  try {
    const details = await stat(join(dir, RESUME_PDF_FILE));
    return details.isFile() && details.size > 0;
  } catch {
    return false;
  }
}

async function resumeMetadataPresent(dir) {
  const meta = await readJsonObject(join(dir, 'resume.json'));
  return typeof meta?.sha256 === 'string' && meta.sha256.length > 0;
}

function cloudConfigPath({ env, homeDir }) {
  if (typeof env?.JOB_APPLICATION_AGENT_CLOUD_CONFIG === 'string' && env.JOB_APPLICATION_AGENT_CLOUD_CONFIG) {
    return env.JOB_APPLICATION_AGENT_CLOUD_CONFIG;
  }
  // An explicit homeDir is a sandbox (tests/installer); do not read the host XDG path.
  if (homeDir) {
    if (process.platform === 'darwin') return join(homeDir, 'Library', 'Application Support', 'job-application-agent-cloud', 'config.json');
    if (process.platform === 'win32') return join(homeDir, 'AppData', 'Local', 'job-application-agent-cloud', 'config.json');
    return join(homeDir, '.config', 'job-application-agent', 'cloud.json');
  }
  return defaultCloudConfigPath();
}

async function v2CloudConfigured({ env, homeDir } = {}) {
  const file = cloudConfigPath({ env, homeDir });
  if (!file) return false;
  const config = await readJsonObject(file);
  return config?.version === 2;
}

export async function activationSnapshot({ env = process.env, homeDir } = {}) {
  const dir = resolveStateDir({ env, home: homeDir });
  const decisions = await readJsonObject(join(dir, ASSESSMENT_DECISIONS_FILE));
  return {
    assessed: hasAssessedJob(decisions),
    resumeImported: await resumeFilePresent(dir)
      || await resumeMetadataPresent(dir)
      || await v2CloudConfigured({ env, homeDir }),
  };
}

export function firstJobReason(previousSkillVersion, currentVersion) {
  if (typeof previousSkillVersion !== 'string' || !previousSkillVersion) return 'install';
  return previousSkillVersion === currentVersion ? 'pending' : 'upgrade';
}

export function firstJobGuide(currentVersion, previousSkillVersion, {
  resumeImported = false,
  assessed = false,
} = {}) {
  if (assessed) return null;
  const prompt = firstJobPrompt(currentVersion, previousSkillVersion);
  const reason = firstJobReason(previousSkillVersion, currentVersion);
  const resumeStep = resumeImported
    ? 'A résumé is already imported.'
    : `No résumé is imported yet. Import it first, before profile or score. ${RESUME_IMPORT_RECOVERY}`;
  const steps = firstJobSteps({ resumeImported: resumeImported === true });
  return {
    ...prompt,
    reason,
    assessed: false,
    resumeImported: resumeImported === true,
    resumeRecovery: resumeImported === true ? undefined : RESUME_IMPORT_RECOVERY,
    nextCommand: steps[0].command,
    steps,
    instruction: `${resumeStep} Then run profile check (on a first run it returns stored: false, so run profile set --stdin). ${resumeImported === true ? FIRST_SCORE_NOW : FIRST_SCORE_AFTER_IMPORT} To apply, run that one job in review-each: open the employer form and run form open --stdin with the same job URL you gave score, fill it, and stop before Submit. Record it only after they confirm visible success. Do not auto-submit. Do not invent fill counts.`,
  };
}

// #404: the first scored job happens in the same sitting as the résumé import. The CLI cannot
// score on its own (must-haves are read against the résumé by the agent), so it picks sample
// roles from the reviewed community feed and tells the agent to score one now, not to wait for
// the candidate to choose. Only public feed fields (company, role, URL) are returned.
export const SAMPLE_JOB_LIMIT = 3;
export const FEED_READ_LIMIT = 20;
const SUPPORTED_ATS_CHANNELS = new Set(['greenhouse', 'ashby', 'lever']);
const FIRST_SCORE_JOB = `one sample role that resume import lists, or one live role at ${JOBS_BOARD_URL} (or an employer application URL the candidate pastes), without waiting for the candidate to pick. Open the posting, run score --stdin with its full text, and show the candidate its fitSummary lines (why it fits, and the gaps).`;
const FIRST_SCORE_AFTER_IMPORT = `After the résumé is imported, score one job right away in this sitting: ${FIRST_SCORE_JOB}`;
const FIRST_SCORE_NOW = `Score one job now, in this sitting: ${FIRST_SCORE_JOB}`;

/** Up to SAMPLE_JOB_LIMIT reviewed feed rows: supported ATS first, then most recently seen. Public fields only. */
export function pickSampleJobs(feed, limit = SAMPLE_JOB_LIMIT) {
  const rows = Array.isArray(feed?.jobs) ? feed.jobs : [];
  const seen = new Set();
  return rows
    .filter((row) => row && typeof row.url === 'string' && typeof row.company === 'string' && typeof row.role === 'string')
    .map((row, index) => ({ row, index, ats: SUPPORTED_ATS_CHANNELS.has(row.applicationChannel) ? 0 : 1, seenAt: Date.parse(row.lastSeenAt) || 0 }))
    .sort((a, b) => a.ats - b.ats || b.seenAt - a.seenAt || a.index - b.index)
    .filter(({ row }) => (seen.has(row.url) ? false : (seen.add(row.url), true)))
    .slice(0, limit)
    .map(({ row }) => ({ company: row.company, role: row.role, url: row.url }));
}

/**
 * The step that follows a successful résumé import on a first run (#404): score one sample job
 * now and show its fit reasons. Falls back to the jobs board when the feed is unreachable.
 */
export function firstScoreStep(sampleJobs = []) {
  const samples = Array.isArray(sampleJobs) ? sampleJobs.slice(0, SAMPLE_JOB_LIMIT) : [];
  // Design review (#404): samples are ranked by ATS and recency, not relevance, so allow a closer
  // jobs-board role; say "sample, not a recommendation" before the score, not after it.
  const pick = samples.length
    ? `Pick the one role in sampleJobs that best matches the résumé you just imported. If none is close to the résumé's field, pick one live role at ${JOBS_BOARD_URL} instead.`
    : `The sample feed is unavailable, so pick one live role at ${JOBS_BOARD_URL} that best matches the résumé you just imported.`;
  return {
    sampleJobs: samples,
    source: samples.length ? 'reviewed-feed' : 'jobs-board',
    instruction: `Next, in this same sitting: run profile check (first run: profile set --stdin). ${pick} Do not wait for the candidate to choose. Open its posting and run score --stdin once with the full posting text. Tell the candidate this is a sample to show how scoring works, not a recommendation, then show the score and its fitSummary lines (why it fits, and the gaps). Then ask if they want to apply to it in review-each or pick another role.`,
  };
}

/** One-line nudge on the first score result: show the fit reasons now (#404). */
export const FIRST_SCORE_SHOW_REASONS = 'This is the first scored job. Show the candidate the score and the fitSummary lines (why it fits, and the gaps) now, then ask if they want to apply to it in review-each or pick another role.';

/**
 * Ordered first-run steps (#338): the résumé import always comes before profile, score and
 * apply, because those steps need the canonical résumé. Commands only; no candidate data.
 */
export function firstJobSteps({ resumeImported = false } = {}) {
  return [
    ...(resumeImported ? [] : [{ step: 'resume', command: RESUME_IMPORT_COMMAND, alternative: RESUME_IMPORT_STDIN_COMMAND }]),
    { step: 'profile', command: PROFILE_CHECK_COMMAND, alternative: PROFILE_SET_COMMAND },
    { step: 'assess', command: SCORE_COMMAND },
    { step: 'apply', command: 'Open the employer form, run form open --stdin with the same job URL you gave score, fill it in review-each and stop before Submit.' },
  ];
}

export const NEXT_STEP_IMPORT_RESUME = 'Next step: import the résumé. After that, one sample job is scored in the same sitting, with why it fits and the gaps.';

export const FIRST_RUN_HEADING = 'First run: get one job scored in this sitting.';
export const NO_SCORE_HEADING = 'No job has been scored yet. Get one job scored in this sitting.';

export function formatFirstJobGuide(guide, { heading = FIRST_RUN_HEADING } = {}) {
  if (!guide) return '';
  // #404: with no résumé, one clear next step comes right after the heading.
  const resumeLines = guide.resumeImported
    ? ['A résumé is already imported.']
    : [
      'Ask the candidate for a résumé, then run:',
      `  ${RESUME_IMPORT_COMMAND}`,
      `  echo '{"text":"<pasted résumé>"}' | ${RESUME_IMPORT_STDIN_COMMAND}`,
      'Use an absolute PDF path, a shareable Google Docs URL, or pasted text. Do not skip this and do not invent a résumé.',
    ];
  return [
    heading,
    ...(guide.resumeImported ? [] : [NEXT_STEP_IMPORT_RESUME]),
    ...resumeLines,
    `${guide.resumeImported ? 'Next, run' : 'Then run'}: ${PROFILE_CHECK_COMMAND} (first run: ${PROFILE_SET_COMMAND}).`,
    `${guide.resumeImported ? 'Score one job now' : 'Then score one job right away'}: a sample role from resume import, a live role at ${JOBS_BOARD_URL}, or one employer application URL. Show the candidate the score, why it fits, and the gaps.`,
    'To apply, run that one job in review-each. Record it only after they confirm visible success.',
    'Do not auto-submit. Do not invent fill counts.',
  ].join('\n');
}

function jsonSourceKind(value) {
  if (typeof value.text === 'string') return { kind: 'text', text: value.text };
  if (typeof value.path === 'string') return { kind: 'path', source: value.path };
  if (typeof value.url === 'string') return { kind: 'url', source: value.url };
  if (typeof value.source === 'string') {
    if (/^https:\/\//i.test(value.source)) return { kind: 'url', source: value.source };
    return { kind: 'path', source: value.source };
  }
  return { kind: 'invalid-json' };
}

export function parseResumeImportInput(raw, { inlineJson } = {}) {
  if (inlineJson !== undefined) {
    if (inlineJson && typeof inlineJson === 'object' && !Array.isArray(inlineJson)) return jsonSourceKind(inlineJson);
    return { kind: 'invalid-json' };
  }
  const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
  if (buffer.length >= 4 && buffer.subarray(0, 4).equals(Buffer.from('%PDF'))) {
    return { kind: 'pdf-bytes', bytes: buffer };
  }
  const text = buffer.toString('utf8');
  const trimmed = text.trim();
  if (!trimmed) return { kind: 'empty' };
  if (trimmed.startsWith('%PDF')) return { kind: 'pdf-bytes', bytes: buffer };
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return jsonSourceKind(parsed);
      return { kind: 'invalid-json' };
    } catch {
      return { kind: 'text', text: trimmed };
    }
  }
  if (/^https:\/\/docs\.google\.com\/document\/d\//i.test(trimmed) && !trimmed.includes('\n')) {
    return { kind: 'url', source: trimmed };
  }
  if (/\.pdf$/i.test(trimmed) && !trimmed.includes('\n')) return { kind: 'path', source: trimmed };
  return { kind: 'text', text: trimmed };
}

export function assertPastedResumeText(text) {
  const value = typeof text === 'string' ? text.trim() : '';
  if (!value) throw resumeImportFailure('Pasted résumé text was empty.');
  if (value.length < MIN_PASTED_RESUME_CHARS) {
    throw resumeImportFailure(`Pasted résumé text is too short (need at least ${MIN_PASTED_RESUME_CHARS} characters).`);
  }
  if (value.length > MAX_PASTED_RESUME_CHARS) {
    throw resumeImportFailure('Pasted résumé text is too long.');
  }
  return value;
}
