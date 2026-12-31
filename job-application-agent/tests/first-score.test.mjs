// #404: résumé-first first run. After the first résumé import, the CLI lists sample roles from the
// reviewed feed and tells the agent to score one now; the first score shows its fit reasons.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  FIRST_RUN_HEADING,
  NEXT_STEP_IMPORT_RESUME,
  SAMPLE_JOB_LIMIT,
  firstJobGuide,
  firstScoreStep,
  formatFirstJobGuide,
  pickSampleJobs,
} from '../scripts/first-job.mjs';
import { ROUND_EVIDENCE_FILE } from '../scripts/routine-gates.mjs';

const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
const PASTE = 'Software engineer with ten years of backend TypeScript experience building APIs.';

const feedRow = (n, overrides = {}) => ({
  jobId: `community-job-${String(n).padStart(16, '0')}`,
  url: `https://jobs.lever.co/acme${n}/role-${n}`,
  company: `Acme ${n}`,
  role: `Engineer ${n}`,
  applicationChannel: 'lever',
  firstSeenAt: '2026-12-01T00:00:00.000Z',
  lastSeenAt: `2026-12-${String(10 + n).padStart(2, '0')}T00:00:00.000Z`,
  contributionCount: 1,
  ...overrides,
});

test('pickSampleJobs prefers supported ATS rows, then the most recently seen, and returns public fields only', () => {
  const picked = pickSampleJobs({
    jobs: [
      feedRow(1, { applicationChannel: 'company', url: 'https://acme1.com/careers/1' }),
      feedRow(2),
      feedRow(3, { applicationChannel: 'greenhouse', url: 'https://job-boards.greenhouse.io/acme3/jobs/3' }),
      feedRow(4),
      feedRow(4),
    ],
  });
  assert.equal(picked.length, SAMPLE_JOB_LIMIT);
  assert.deepEqual(picked.map((job) => job.company), ['Acme 4', 'Acme 3', 'Acme 2']);
  for (const job of picked) assert.deepEqual(Object.keys(job).sort(), ['company', 'role', 'url']);
  assert.deepEqual(pickSampleJobs(null), []);
  assert.deepEqual(pickSampleJobs({ jobs: [{ url: 1 }] }), []);
});

test('firstScoreStep asks for one score now, with fit reasons, and falls back to the jobs board', () => {
  const step = firstScoreStep([{ company: 'Acme', role: 'Engineer', url: 'https://jobs.lever.co/acme/1' }]);
  assert.equal(step.source, 'reviewed-feed');
  assert.equal(step.sampleJobs.length, 1);
  assert.match(step.instruction, /Do not wait for the candidate to choose/);
  assert.match(step.instruction, /score --stdin once/);
  assert.match(step.instruction, /fitSummary/);
  assert.match(step.instruction, /not a recommendation/);
  assert.ok(step.instruction.indexOf('not a recommendation') < step.instruction.indexOf('fitSummary'), 'say it is a sample before showing the score');
  assert.match(step.instruction, /If none is close to the résumé's field, pick one live role at https:\/\/jobappagent\.com\/jobs instead\./);
  const fallback = firstScoreStep([]);
  assert.equal(fallback.source, 'jobs-board');
  assert.deepEqual(fallback.sampleJobs, []);
  assert.match(fallback.instruction, /jobappagent\.com\/jobs/);
});

test('the first-run guide puts one clear next step (import the résumé) right after the heading', () => {
  const missing = formatFirstJobGuide(firstJobGuide('3.8.23', null, { resumeImported: false }));
  const lines = missing.split('\n');
  assert.equal(lines[0], FIRST_RUN_HEADING);
  assert.equal(lines[1], NEXT_STEP_IMPORT_RESUME);
  assert.ok(missing.indexOf('resume import') < missing.indexOf('profile check'), missing);
  assert.match(missing, /Then score one job right away: a sample role from resume import/);
  const ready = formatFirstJobGuide(firstJobGuide('3.8.23', null, { resumeImported: true }));
  assert.doesNotMatch(ready, /Next step: import the résumé/);
  assert.match(ready, /Score one job now/);
  assert.match(firstJobGuide('3.8.23', null, { resumeImported: true }).instruction, /without waiting for the candidate to pick/);
});

function cliEnv(directory, extra = {}) {
  return {
    ...process.env,
    JOB_APPLICATION_AGENT_STATE_DIR: directory,
    JOB_APPLICATION_AGENT_CLOUD_CONFIG: join(directory, 'cloud-config.json'),
    JOB_APPLICATION_AGENT_SOURCE_COMMUNITY_URL: 'http://127.0.0.1:9',
    JOB_APPLICATION_AGENT_TELEMETRY_URL: 'http://127.0.0.1:9',
    JOB_APPLICATION_AGENT_KEYCHAIN_SERVICE: `com.vaibhavarora.job-application-agent.test-${process.pid}-${Math.random().toString(36).slice(2)}`,
    JOB_APPLICATION_AGENT_ASSESSMENT_BACKOFF_MS: '0',
    ...extra,
  };
}

function runCli(args, input, env, runtimeArgs = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...runtimeArgs, script, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

async function stateDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'jaa-first-score-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'telemetry.json'), JSON.stringify({
    version: 1, enabled: false, disclosed: true, graceConsumed: true, installationEventPending: false,
  }));
  return directory;
}

test('resume import on a first run lists sample roles from the reviewed feed and sends nothing private', async (t) => {
  const directory = await stateDir(t);
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({ method: request.method, url: request.url, body });
    response.setHeader('content-type', 'application/json');
    if (request.method === 'GET' && request.url.startsWith('/v1/jobs')) {
      response.end(JSON.stringify({ version: 1, jobs: [feedRow(1), feedRow(2), feedRow(3), feedRow(4)], nextCursor: null }));
    } else {
      response.statusCode = 404;
      response.end('{}');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = cliEnv(directory, { JOB_APPLICATION_AGENT_SOURCE_COMMUNITY_URL: `http://127.0.0.1:${server.address().port}` });

  const imported = await runCli(['resume', 'import', '--stdin'], { text: PASTE }, env);
  assert.equal(imported.code, 0, imported.stderr);
  const result = JSON.parse(imported.stdout);
  assert.equal(result.firstJob.resumeImported, true);
  assert.equal(result.firstJob.firstScore.source, 'reviewed-feed');
  assert.deepEqual(result.firstJob.firstScore.sampleJobs.map((job) => job.company), ['Acme 4', 'Acme 3', 'Acme 2']);
  assert.match(result.firstJob.firstScore.instruction, /fitSummary/);
  const feedReads = requests.filter((request) => request.url.startsWith('/v1/jobs'));
  assert.equal(feedReads.length, 1);
  assert.equal(feedReads[0].method, 'GET');
  for (const request of requests) {
    assert.equal(request.body.includes('TypeScript experience'), false, 'résumé text left the machine');
    assert.equal(request.url.includes('TypeScript'), false);
  }
  // The sample read is not a round's feed pull, so it records no round evidence.
  await assert.rejects(readFile(join(directory, ROUND_EVIDENCE_FILE), 'utf8'), { code: 'ENOENT' });
});

async function assertJobsBoardFallback(t, extra) {
  const directory = await stateDir(t);
  const imported = await runCli(['resume', 'import', '--stdin'], { text: PASTE }, cliEnv(directory, extra));
  assert.equal(imported.code, 0, imported.stderr);
  const step = JSON.parse(imported.stdout).firstJob.firstScore;
  assert.equal(step.source, 'jobs-board');
  assert.deepEqual(step.sampleJobs, []);
  assert.match(step.instruction, /jobappagent\.com\/jobs/);
}

test('resume import falls back to the jobs board when the feed is unreachable', async (t) => {
  await assertJobsBoardFallback(t);
});

for (const [name, status, body] of [
  ['HTTP 500', 500, JSON.stringify({ version: 1, jobs: [feedRow(1)], nextCursor: null })],
  ['malformed JSON', 200, '{"jobs":'],
]) {
  test(`resume import falls back to the jobs board when the feed returns ${name}`, async (t) => {
    let feedRead = false;
    const server = createServer((request, response) => {
      if (request.method === 'GET' && request.url.startsWith('/v1/jobs')) feedRead = true;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(body);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    await assertJobsBoardFallback(t, { JOB_APPLICATION_AGENT_SOURCE_COMMUNITY_URL: `http://127.0.0.1:${server.address().port}` });
    assert.ok(feedRead);
  });
}

const target = {
  name: 'Test Candidate', email: 'candidate@example.com', phone: '+1 555 0100', location: 'Toronto, Canada',
  workAuthorization: 'Canada', roleFamilies: ['product-engineering'], seniority: ['senior'],
  skills: ['TypeScript'], targetLocations: ['Remote'], workModes: ['remote'], industries: ['AI'],
  submissionMode: 'review-each', yearsExperience: 10, autoSubmitMinScore: 80, manualReviewMinScore: 70, minMustHaveCoverage: 70,
};
const job = (n) => ({
  title: 'Senior Product Engineer', company: `Sample ${n}`, url: `https://jobs.lever.co/sample${n}/role`,
  description: 'Build AI products with TypeScript.', source: 'lever', eligibility: 'eligible', postingStatus: 'active',
  roleFamily: 'product-engineering', seniority: 'senior', workMode: 'remote', remote: true, locations: ['Remote'],
  mustHaves: [{ requirement: 'TypeScript', status: 'met' }], target,
});

test('a failed activation snapshot skips the reminder without failing the score', async (t) => {
  // Replace only the optional snapshot in the child process. Use the real scorer and guard.
  const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  const firstJob = new URL('../scripts/first-job.mjs', import.meta.url).href;
  const stub = `
    export * from '${firstJob}';
    export async function activationSnapshot() { throw new Error('snapshot unavailable'); }
  `;
  const loader = `
    export async function resolve(specifier, context, next) {
      if (specifier !== './first-job.mjs') return next(specifier, context);
      return { shortCircuit: true, url: '${moduleUrl(stub)}' };
    }
  `;
  const preload = `import { register } from 'node:module'; register('${moduleUrl(loader)}');`;
  const env = cliEnv(await stateDir(t));
  const scored = await runCli(['score', '--stdin'], job(1), env, ['--import', moduleUrl(preload)]);
  assert.equal(scored.code, 0, scored.stderr);
  const result = JSON.parse(scored.stdout);
  assert.ok(result.fitSummary);
  assert.equal(result.firstScore, undefined);
});

test('only the first scored job carries the firstScore reminder to show its fit reasons', async (t) => {
  const directory = await stateDir(t);
  const env = cliEnv(directory);
  const first = await runCli(['score', '--stdin'], job(1), env);
  assert.equal(first.code, 0, first.stderr);
  const firstResult = JSON.parse(first.stdout);
  assert.ok(firstResult.fitSummary, 'fit reasons are returned');
  assert.match(firstResult.firstScore.instruction, /first scored job/);
  const second = await runCli(['score', '--stdin'], job(2), env);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).firstScore, undefined);
  const resumeAfter = await runCli(['resume', 'import', '--stdin'], { text: PASTE }, env);
  assert.equal(resumeAfter.code, 0, resumeAfter.stderr);
  assert.equal(JSON.parse(resumeAfter.stdout).firstJob, undefined, 'no first-run step once a job is scored');
});
