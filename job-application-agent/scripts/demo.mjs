// Offline demo first run (#271): `npx job-application-agent demo`.
//
// Walks one made-up candidate through one made-up job with the real review-each steps: the same
// `score` decision and approve-submit fit lines (#359) a real run uses, a fill of the bundled sample
// form, the stop before Submit, and the candidate's submit-or-skip reply. It ends at a simulated
// "would submit". It never reads the candidate's profile, résumé or ledger, never opens a live job,
// and never makes a network request to an employer; it works offline. The only file it writes is
// the filled copy of the sample form, in a new temporary folder. (The `demo` CLI command adds the
// usual best-effort analytics, demo_started and demo_completed with no content, which keep their
// own settings and queue files in the state folder.)
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';

import { JOBS_BOARD_URL } from './managed-runtime.mjs';
import { durationBucket, scoreJob, withFitSummary } from './job-application.mjs';

export const DEMO_FORM_URL = new URL('./demo/sample-application.html', import.meta.url);
export const DEMO_FILLED_FILE = 'demo-application-filled.html';
export const DEMO_REPLIES = Object.freeze(['submit', 'skip']);
export const DEMO_INSTALL_COMMAND = 'npx job-application-agent@latest install';
export const DEMO_COMMAND = 'npx job-application-agent@latest demo';

/** A made-up candidate. Never the user's data; every value is visibly fake. */
export const DEMO_PROFILE = Object.freeze({
  name: 'Alex Sample',
  email: 'alex.sample@example.test',
  phone: '555-0100',
  location: 'Example City',
  workAuthorization: 'Authorized to work in the role\'s country (sample)',
  roleFamilies: ['backend', 'full-stack'],
  seniority: ['senior', 'staff'],
  skills: ['Node.js', 'PostgreSQL', 'TypeScript', 'API design'],
  targetLocations: ['Remote'],
  workModes: ['remote'],
  industries: ['developer tools'],
  submissionMode: 'review-each',
  yearsExperience: 7,
  autoSubmitMinScore: 85,
  manualReviewMinScore: 70,
  minMustHaveCoverage: 70,
});

/** A made-up posting, shaped like the `score --stdin` input an agent builds from a real one. */
export const DEMO_JOB = Object.freeze({
  title: 'Senior Backend Engineer (demo)',
  company: 'Example Robotics (demo)',
  description: 'Sample posting for the JobAppAgent demo. Example Robotics builds developer tools for robot fleets. You will design public APIs, run Node.js services in production and model data in PostgreSQL. Kubernetes experience is a plus. Remote. 5 to 9 years of experience.',
  source: 'company',
  discoverySource: 'other',
  eligibility: 'eligible',
  postingStatus: 'active',
  seniority: 'senior',
  roleFamily: 'backend',
  workMode: 'remote',
  remote: true,
  locations: ['Remote'],
  experienceMin: 5,
  experienceMax: 9,
  mustHaves: Object.freeze([
    Object.freeze({ requirement: 'Node.js', status: 'met' }),
    Object.freeze({ requirement: 'PostgreSQL', status: 'met' }),
    Object.freeze({ requirement: 'API design', status: 'met' }),
    Object.freeze({ requirement: 'Kubernetes', status: 'partial' }),
  ]),
});

/** What the demo fills on the sample form, and from where. Facts come only from DEMO_PROFILE. */
export const DEMO_FILLS = Object.freeze([
  { id: 'first_name', label: 'First name', kind: 'input', value: 'Alex' },
  { id: 'last_name', label: 'Last name', kind: 'input', value: 'Sample' },
  { id: 'email', label: 'Email', kind: 'input', value: DEMO_PROFILE.email },
  { id: 'phone', label: 'Phone', kind: 'input', value: DEMO_PROFILE.phone },
  { id: 'location', label: 'Current location', kind: 'input', value: DEMO_PROFILE.location },
  { id: 'work_authorization', label: 'Work authorization', kind: 'select', value: 'yes' },
  { id: 'years_experience', label: 'Years of experience', kind: 'input', value: String(DEMO_PROFILE.yearsExperience) },
  {
    id: 'why_role',
    label: 'Why are you interested in this role?',
    kind: 'textarea',
    value: 'I have spent 7 years building Node.js services and public APIs on PostgreSQL, and I want to keep doing that for developer tools.',
  },
]);

/** Fields the demo leaves alone on purpose, with the rule a real run follows. */
export const DEMO_LEFT = Object.freeze([
  { id: 'linkedin', label: 'LinkedIn profile (optional)', note: 'not in the profile, and JobAppAgent never makes things up' },
  { id: 'salary', label: 'Expected salary', note: 'pay questions are always yours to answer' },
  { id: 'gender', label: 'Gender (optional)', note: 'questions about who you are (like gender or ethnicity) are always yours to answer' },
]);

const DEMO_RESUME = 'sample-resume.pdf';

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function replaceOnce(html, pattern, replacement, what) {
  if (!pattern.test(html)) throw new Error(`Demo form is missing ${what}.`);
  return html.replace(pattern, replacement);
}

/** Fill the bundled sample form with DEMO_FILLS. Throws if the form no longer has a field. */
export function fillDemoForm(template) {
  let html = String(template);
  for (const field of DEMO_FILLS) {
    const value = escapeHtml(field.value);
    if (field.kind === 'input') {
      html = replaceOnce(html, new RegExp(`(<input\\b[^>]*\\bid="${field.id}"[^>]*?)\\svalue=""`), `$1 value="${value}" data-demo-filled`, `input #${field.id}`);
    } else if (field.kind === 'textarea') {
      html = replaceOnce(html, new RegExp(`(<textarea\\b[^>]*\\bid="${field.id}"[^>]*)></textarea>`), `$1 data-demo-filled>${value}</textarea>`, `textarea #${field.id}`);
    } else if (field.kind === 'select') {
      html = replaceOnce(html, new RegExp(`(<select\\b[^>]*\\bid="${field.id}"[^>]*)>([\\s\\S]*?<option value="${value}")>`), '$1 data-demo-filled>$2 selected>', `select #${field.id}`);
    }
  }
  html = replaceOnce(html, /<span class="file-name" id="resume_name">No file chosen<\/span>/, `<span class="file-name" id="resume_name" data-demo-filled>${DEMO_RESUME} (sample file, attached)</span>`, 'the résumé field');
  for (const field of DEMO_LEFT) {
    html = replaceOnce(html, new RegExp(`<!--note:${field.id}-->`), `<span class="left-for-you">Demo: ${escapeHtml(field.note)}.</span>`, `the ${field.id} note`);
  }
  return replaceOnce(html, /<!--demo-status-->[\s\S]*?<!--\/demo-status-->/, 'Filled by JobAppAgent · Stopped before Submit · Nothing is sent', 'the demo banner');
}

/** Terminal copy of the chat markdown: drop the bold markers, keep the words. */
function plain(markdown) {
  return String(markdown).replace(/\*\*/g, '');
}

function quote(text) {
  return String(text).split('\n').map((line) => (line ? `  │ ${line}` : '  │')).join('\n');
}

const RULE = '━'.repeat(56);

/** The approve-submit chat message a real review-each run sends, built from the same fit lines. */
export function approveSubmitMessage(job, fitSummary) {
  const fit = fitSummary?.text ? fitSummary.text : 'Fit reasons are not available for this job.';
  return [
    `${job.title} at ${job.company} is filled and stopped before Submit.`,
    '',
    fit,
    '',
    'Look over the filled page, then reply **submit** to send it or **skip** to pass.',
  ].join('\n');
}

export function nextSteps({ installed }) {
  return [
    ...(installed ? [] : [`Install JobAppAgent: ${DEMO_INSTALL_COMMAND}`]),
    'Open your AI assistant (Claude Code, Codex or Cursor) and say: "Set up JobAppAgent with my résumé." A PDF, a Google Doc link or pasted text all work.',
    `Pick one live job at ${JOBS_BOARD_URL} and paste its link to your assistant. It fills the application and waits for your OK, just like this demo.`,
  ];
}

/**
 * Open the filled sample page in the default browser. Resolves true once the opener started, false
 * when there is none (no desktop, missing xdg-open). Never throws; the demo prints the link anyway.
 */
export function openInBrowser(filePath, { platform = process.platform, spawnImpl = spawn } = {}) {
  const [command, args] = platform === 'darwin'
    ? ['open', [filePath]]
    : platform === 'win32'
      ? ['explorer.exe', [filePath]]
      : ['xdg-open', [filePath]];
  return new Promise((resolve) => {
    try {
      const child = spawnImpl(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', () => resolve(false));
      child.once('spawn', () => { child.unref(); resolve(true); });
    } catch {
      resolve(false);
    }
  });
}

/**
 * Run the demo. `ask(question)` returns the user's answer (interactive terminals only); without it
 * the demo runs straight through and answers `submit` for the user, saying so. `openPage(path)`
 * opens the filled page (interactive terminals only) and resolves true when it did.
 */
export async function runDemo({
  output = (line) => process.stdout.write(`${line}\n`),
  ask = null,
  outDir = null,
  installed = false,
  openPage = null,
  now = () => Date.now(),
} = {}) {
  const startedAt = now();
  const say = (text = '') => output(text);
  const pause = async () => { if (ask) await ask('Press Enter to continue (Ctrl+C to stop) '); };
  const step = (number, title) => { say(''); say(`[DEMO ${number}/5] ${title}`); };

  say(RULE);
  say(' JobAppAgent DEMO · made-up job, made-up candidate');
  say(RULE);
  say('A practice run on sample data. It does not use your résumé, open a real job,');
  say('or contact any employer, and nothing is submitted. It takes about two minutes.');

  step(1, 'The candidate (made up)');
  say(`  ${DEMO_PROFILE.name} · ${DEMO_PROFILE.email} · ${DEMO_PROFILE.location}`);
  say(`  Looking for: senior or staff backend or full-stack roles, remote · ${DEMO_PROFILE.yearsExperience} years of experience`);
  say('  In a real run this comes from your own résumé, and it stays on your computer.');
  await pause();

  step(2, 'The job (made up)');
  say(`  ${DEMO_JOB.title} at ${DEMO_JOB.company} · Remote · ${DEMO_JOB.experienceMin}–${DEMO_JOB.experienceMax} years`);
  say(`  Must-haves: ${DEMO_JOB.mustHaves.map((item) => item.requirement).join(' · ')}`);
  say(`  In a real run you pick a live job, for example from ${JOBS_BOARD_URL}.`);
  await pause();

  step(3, 'Fit check (the same scoring a real run uses)');
  const job = structuredClone(DEMO_JOB);
  const score = scoreJob(job, DEMO_PROFILE);
  const { fitSummary } = withFitSummary(DEMO_JOB, DEMO_PROFILE, score);
  if (score.decision !== 'review' || !fitSummary) throw new Error('Demo scoring changed: the sample job no longer reaches review.');
  say(`  Fit ${score.score}/100: worth preparing`);
  say(`  In a real run, a job that scores below ${DEMO_PROFILE.manualReviewMinScore} or clearly doesn't match is skipped, and you're told why.`);
  await pause();

  step(4, 'Fill the application (sample form)');
  const template = await readFile(DEMO_FORM_URL, 'utf8');
  const filled = fillDemoForm(template);
  const dir = outDir ? (await mkdir(outDir, { recursive: true, mode: 0o700 }), outDir) : await mkdtemp(join(tmpdir(), 'jobappagent-demo-'));
  const filledPath = join(dir, DEMO_FILLED_FILE);
  await writeFile(filledPath, filled, { mode: 0o600 });
  say(`  Filled ${DEMO_FILLS.length} fields and attached ${DEMO_RESUME} (a sample file):`);
  say(`  ${DEMO_FILLS.map((field) => field.label).join(' · ')}`);
  say('  Left blank on purpose:');
  for (const field of DEMO_LEFT) say(`    ${field.label}: ${field.note}`);
  say('  Stopped before Submit.');
  const pageUrl = pathToFileURL(filledPath).href;
  const opened = openPage ? await Promise.resolve(openPage(filledPath)).catch(() => false) : false;
  if (opened) say(`  Opened the filled page in your browser. Didn't open? Paste this into your browser: ${pageUrl}`);
  else say(`  See the filled page in your browser: ${pageUrl}`);
  await pause();

  step(5, 'Your OK before anything is sent');
  say('  A real run stops here and sends you this in chat:');
  say('');
  // The real message says "your résumé"; here the résumé is Alex's, so say so.
  say(quote(plain(approveSubmitMessage(DEMO_JOB, fitSummary)).replace(/\byour résumé/g, 'Alex\'s résumé')));
  say('');
  let reply = 'auto';
  if (ask) {
    for (let tries = 0; tries < 3 && reply === 'auto'; tries += 1) {
      const answer = String(await ask('Type submit or skip (demo: nothing is sent): ')).trim().toLowerCase();
      if (DEMO_REPLIES.includes(answer)) reply = answer;
      else say('  Type submit or skip.');
    }
    if (reply === 'auto') {
      // Never treat an unclear answer as an OK: a real run only submits on an explicit submit.
      say('  No clear reply, so nothing is sent. A real run never submits without your explicit submit.');
      reply = 'skip';
    }
  } else {
    say('  Demo reply: submit (chosen for you, because this run can\'t take typed replies)');
  }
  if (reply === 'skip') {
    say('  DEMO: Skipped. Nothing was sent. A real run leaves the page unsent and moves on.');
  } else {
    say('  DEMO: This is where JobAppAgent would click Submit. Nothing was sent, because this sample form has no employer behind it.');
    say('  A real run clicks Submit only after your OK, and records the application only after the');
    say('  employer\'s page shows it went through.');
  }

  say('');
  say(RULE);
  say(' Demo finished. No application was sent, and nothing was added to your job history.');
  say(RULE);
  say('Ready to try it on a real job? It takes about five minutes:');
  nextSteps({ installed }).forEach((line, index) => say(`  ${index + 1}. ${line}`));

  return {
    demo: true,
    submitted: false,
    reply,
    decision: score.decision,
    score: score.score,
    fitSummary,
    fieldsFilled: DEMO_FILLS.length,
    filledPath,
    durationMs: Math.max(0, now() - startedAt),
  };
}

/** Questions on an interactive terminal. Ctrl+C or a closed input stops the demo. */
export function terminalAsk({ input = process.stdin, output = process.stdout } = {}) {
  const rl = createInterface({ input, output, terminal: true });
  const controller = new AbortController();
  rl.on('SIGINT', () => controller.abort());
  let closed = false;
  rl.on('close', () => { closed = true; controller.abort(); });
  return {
    ask: async (question) => {
      if (controller.signal.aborted) throw demoStopped();
      try {
        return await rl.question(question, { signal: controller.signal });
      } catch {
        throw demoStopped();
      }
    },
    close: () => { if (!closed) rl.close(); },
  };
}

export function demoStopped() {
  return Object.assign(new Error('Demo stopped. Nothing was sent.'), { demoStopped: true });
}

/** Aggregate-only telemetry properties for demo_completed. No profile, job or answer content. */
export function demoCompletedProperties(result) {
  return { durationBucket: durationBucket(result.durationMs), reply: result.reply };
}
