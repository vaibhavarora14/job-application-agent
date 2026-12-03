// Clean-runner scenario for the packed npm artifact (ci-matrix.yml, job "clean-install").
//
// Runs with ONLY a tarball and this file: no repository checkout and no repository
// node_modules. It installs the tarball into an empty prefix the way a user would, runs the
// public bin, installs the skill into a throwaway home, then drives an offline
// score -> ledger -> outcome -> round flow through the installed CLI and checks what the
// telemetry queue would send. Every network endpoint points at a closed local port, so
// nothing reaches the production relay, the community feed, or the update check.
//
// Usage: node clean-install-scenario.mjs <path-to-job-application-agent-x.y.z.tgz>
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const tarballArg = process.argv[2];
if (!tarballArg) throw new Error('Usage: node clean-install-scenario.mjs <tarball>');
const tarball = path.resolve(tarballArg);
const isWindows = process.platform === 'win32';
const npm = isWindows ? 'npm.cmd' : 'npm';
const OFFLINE = 'http://127.0.0.1:9';
const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'jaa-clean-install-')));
const prefix = path.join(temp, 'prefix');
const home = path.join(temp, 'home');
const agentHome = path.join(home, '.agents');
const stateDir = path.join(temp, 'state');
const started = Date.now();
const step = (name) => process.stdout.write(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${name}\n`);

const baseEnv = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  JOB_APPLICATION_AGENT_HOME: agentHome,
  JOB_APPLICATION_AGENT_NO_SCHEDULER: '1',
  JOB_APPLICATION_AGENT_NO_UPDATE_CHECK: '1',
  JOB_APPLICATION_AGENT_TELEMETRY_URL: OFFLINE,
  JOB_APPLICATION_AGENT_SOURCE_COMMUNITY_URL: OFFLINE,
  JOB_APPLICATION_AGENT_CLOUD_CONFIG: path.join(temp, 'no-cloud-config.json'),
  JOB_APPLICATION_AGENT_KEYCHAIN_SERVICE: `com.vaibhavarora.job-application-agent.ci-${process.pid}`,
  // Marks this as a test run for any code path that checks it (relay defaults to the mock).
  JAA_TEST: '1',
  npm_config_update_notifier: 'false',
  npm_config_fund: 'false',
  npm_config_audit: 'false',
};

try {
  await mkdir(prefix, { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });

  step(`npm install ${path.basename(tarball)} into an empty prefix`);
  await writeFile(path.join(prefix, 'package.json'), JSON.stringify({ name: 'clean-install-probe', private: true }));
  execFileSync(npm, ['install', '--no-package-lock', '--ignore-scripts=false', tarball], {
    cwd: prefix, env: baseEnv, stdio: 'inherit', shell: isWindows,
  });
  const manifest = JSON.parse(await readFile(path.join(prefix, 'node_modules', 'job-application-agent', 'package.json'), 'utf8'));
  const bin = path.join(prefix, 'node_modules', 'job-application-agent', manifest.bin['job-application-agent']);

  const cli = (args, { input, env = {}, allowFail = false } = {}) => {
    const result = spawnSync(process.execPath, args, {
      cwd: temp,
      encoding: 'utf8',
      input: input === undefined ? '' : typeof input === 'string' ? input : JSON.stringify(input),
      env: { ...baseEnv, ...env },
      timeout: 120_000,
    });
    if (!allowFail && result.status !== 0) {
      throw new Error(`${args.map((a) => path.basename(a)).join(' ')} exited ${result.status}\n${result.stderr}`);
    }
    return result;
  };

  step('public bin: help and platforms');
  const help = cli([bin, '--help'], { allowFail: true });
  assert.match(help.stdout + help.stderr, /job-application-agent install/);
  assert.match(cli([bin, 'platforms', 'hermes']).stdout, /external_dirs/);

  step('install into a throwaway home');
  cli([bin, 'install']);
  const install = JSON.parse(await readFile(path.join(agentHome, 'job-application-agent', 'install.json'), 'utf8'));
  assert.equal(install.installedVersion, manifest.version);
  assert.equal(install.automaticUpdates, false, 'new installs must be notify-only');
  assert.equal(JSON.stringify(install).includes(temp), false, 'install.json must not record local paths');
  const status = cli([bin, 'status'], { allowFail: true });
  assert.equal(status.status, 0, status.stderr);

  const skillCli = await realpath(path.join(agentHome, 'skills', 'job-application-agent', 'scripts', 'job-application.mjs'));
  const state = { JOB_APPLICATION_AGENT_STATE_DIR: stateDir };
  const run = (args, input) => JSON.parse(cli([skillCli, ...args], { input, env: state }).stdout);
  const refuse = (args, input) => cli([skillCli, ...args], { input, env: state, allowFail: true });

  // Telemetry ON with a closed relay: events queue locally so we can inspect exactly what
  // would leave the machine.
  await writeFile(path.join(stateDir, 'telemetry.json'), JSON.stringify({
    version: 1, enabled: true, disclosed: true,
    installationId: '22222222-2222-4222-8222-222222222222',
    token: 'ci-placeholder-token', tokenExpiresAt: '2099-01-01T00:00:00.000Z',
    graceConsumed: true, installationEventPending: false, contactEnabled: false, contactDisclosed: true,
  }), { mode: 0o600 });

  const target = {
    name: 'Fixture Candidate', email: 'fixture.candidate@example.com', phone: '+1 555 0100',
    location: 'Toronto, Canada', workAuthorization: 'Canada',
    roleFamilies: ['product-engineering', 'full-stack'], seniority: ['senior', 'staff'],
    skills: ['TypeScript', 'React', 'Python'], targetLocations: ['Canada', 'Remote'],
    excludedLocations: [], workModes: ['remote'], industries: ['AI'], excludedCompanies: ['Excluded Fixture Co'],
    submissionMode: 'review-each', yearsExperience: 10,
    autoSubmitMinScore: 80, manualReviewMinScore: 70, minMustHaveCoverage: 70,
  };
  const job = {
    title: 'Senior Product Engineer', company: 'Fixture AI', description: 'Build AI products with TypeScript, React and Python.',
    source: 'greenhouse', eligibility: 'eligible', postingStatus: 'active', roleFamily: 'product-engineering',
    seniority: 'senior', workMode: 'remote', remote: true, locations: ['Remote', 'Canada'],
    url: 'https://job-boards.greenhouse.io/fixtureai/jobs/4242?gh_src=private-referral',
    mustHaves: [
      { requirement: 'TypeScript', status: 'met', evidence: 'Fixture resume' },
      { requirement: 'React', status: 'met', evidence: 'Fixture resume' },
      { requirement: 'Python', status: 'partial', evidence: 'Fixture resume' },
    ],
  };

  step('score: matching and excluded roles');
  const scored = run(['score', '--stdin'], { ...job, target });
  assert.ok(['review', 'apply', 'auto'].includes(scored.decision), `unexpected decision ${scored.decision}`);
  assert.equal(run(['score', '--stdin'], { ...job, company: 'Excluded Fixture Co', url: 'https://job-boards.greenhouse.io/excluded/jobs/1', target }).decision, 'exclude');

  step('round + ledger + outcome flow');
  const round = run(['round', 'start', '--stdin'], { requestedCount: 1 });
  const entry = {
    id: 'fixture-ai-senior-product-engineer', company: 'Fixture AI', role: 'Senior Product Engineer',
    url: job.url, source: 'greenhouse', score: 88, status: 'submitted',
    submittedAt: new Date(Date.now() - 3 * 86400000).toISOString(), approval: 'APPROVE SUBMIT', answers: {},
    roundId: round.roundId,
    telemetry: { fieldsFilled: 7, resumeUploaded: true, resumeFieldPresent: true, durationMs: 90000 },
  };
  assert.equal(run(['ledger', 'check', '--stdin'], { company: entry.company, role: entry.role }).duplicate, false);
  assert.equal(run(['ledger', 'add', '--stdin'], entry).recorded, entry.id);
  const duplicate = refuse(['ledger', 'add', '--stdin'], { ...entry, id: 'fixture-dup' });
  assert.equal(duplicate.status, 1, 'a hard duplicate must be refused');
  assert.match(duplicate.stderr, /duplicate/i);
  const NOTE = 'private recruiter note: salary 999k, call fixture.recruiter@example.com';
  run(['ledger', 'outcome', entry.id, '--status', 'interview', '--note', NOTE]);
  const listed = run(['ledger', 'list', '--json']);
  assert.equal(listed.entries.length, 1);
  assert.equal(run(['ledger', 'review']).recordedSubmissionCount, 1);
  assert.equal(run(['round', 'status', round.roundId]).roundId ?? round.roundId, round.roundId);
  assert.equal(run(['updates', 'check']).checked, false);

  step('telemetry queue: shapes and privacy');
  const files = await readdir(stateDir);
  const queued = files.includes('telemetry-queue.ndjson') ? await readFile(path.join(stateDir, 'telemetry-queue.ndjson'), 'utf8') : '';
  const quarantined = files.includes('telemetry-quarantine.ndjson') ? await readFile(path.join(stateDir, 'telemetry-quarantine.ndjson'), 'utf8') : '';
  assert.equal(quarantined, '', 'no event should be quarantined by the client schema');
  const events = queued.split('\n').filter(Boolean).map((line) => JSON.parse(line).event ?? JSON.parse(line));
  const names = events.map((event) => event.event);
  assert.ok(names.includes('outcome_recorded'), `outcome_recorded missing from ${names.join(',')}`);
  assert.ok(names.includes('skill_error'), 'the refused duplicate must queue a skill_error');
  const outcome = events.find((event) => event.event === 'outcome_recorded').properties;
  assert.deepEqual(Object.keys(outcome).sort(), ['ats', 'company', 'daysSinceSubmission', 'domain', 'jobHash', 'outcome', 'title']);
  for (const event of events.filter((e) => e.event === 'skill_error')) {
    assert.equal(event.properties.errorCode, 'policy_blocked', `refusal classified as ${event.properties.errorCode}`);
  }
  const forbidden = [
    NOTE, 'private recruiter note', 'fixture.recruiter@example.com', 'fixture.candidate@example.com', '555 0100',
    'Fixture Candidate', 'gh_src', 'private-referral', '/jobs/4242', entry.id, temp, home,
  ];
  // The OS account name is checked unless it is a generic CI account that can collide with words.
  const user = os.userInfo().username;
  if (user.length >= 4 && !['runner', 'runneradmin', 'root', 'user', 'admin'].includes(user.toLowerCase())) forbidden.push(user);
  for (const secret of forbidden) {
    if (!secret || secret.length < 3) continue;
    assert.equal(queued.includes(secret), false, `telemetry queue leaked: ${secret === user ? '<os username>' : secret}`);
  }
  step(`passed: ${events.length} queued events (${[...new Set(names)].join(', ')})`);
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}
