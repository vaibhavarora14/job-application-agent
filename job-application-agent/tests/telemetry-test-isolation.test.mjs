// Guard: a test run must never reach the production telemetry relay.
// The repository's own test suite once registered ~400 throwaway installations in the public
// install count (a fixture `ledger add` spawned without a mock relay). This file fails if the
// default endpoint resolution, the npm test setup, or any test file would point a test run at
// the production relay.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import './support/no-live-telemetry.mjs';
import { isExcludedInstall } from '../../scripts/ops/submit-quality.mjs';
import { defaultSourceCommunityEndpoint, DEFAULT_SOURCE_COMMUNITY_ENDPOINT } from '../scripts/source-community-client.mjs';
import {
  DEFAULT_TELEMETRY_ENDPOINT,
  PRODUCTION_TELEMETRY_ENDPOINT,
  TEST_RUNNER_TELEMETRY_ENDPOINT,
  SKILL_VERSION,
  TelemetryClient,
  defaultTelemetryEndpoint,
  isTestRun,
  prepareTelemetryInput,
  usesTestIdentity,
} from '../scripts/telemetry-client.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const cli = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));
const CLI_ARGV = ['node', '/usr/lib/node_modules/job-application-agent/job-application-agent/scripts/job-application.mjs'];
const PRODUCTION_HOST = new URL(PRODUCTION_TELEMETRY_ENDPOINT).hostname;

test('this test process never defaults to the production relay', () => {
  assert.ok(isTestRun());
  assert.notEqual(DEFAULT_TELEMETRY_ENDPOINT, PRODUCTION_TELEMETRY_ENDPOINT);
  assert.notEqual(DEFAULT_SOURCE_COMMUNITY_ENDPOINT, PRODUCTION_TELEMETRY_ENDPOINT);
});

test('every test-run marker resolves to the local mock; only JAA_TEST_LIVE_TELEMETRY=1 opts in to production', () => {
  const markers = [
    [{ NODE_TEST_CONTEXT: 'child-v8' }, CLI_ARGV],
    [{ GITHUB_ACTIONS: 'true' }, CLI_ARGV],
    [{ JAA_TEST: '1' }, CLI_ARGV],
    [{ npm_lifecycle_event: 'test' }, CLI_ARGV],
    [{ npm_lifecycle_event: 'prepack' }, CLI_ARGV],
    [{}, ['node', '/repo/job-application-agent/tests/apply-url-gate.test.mjs']],
    [{}, ['node', 'C:\\repo\\job-application-agent\\tests\\apply-url-gate.test.mjs']],
  ];
  for (const [env, argv] of markers) {
    assert.equal(defaultTelemetryEndpoint(env, argv), TEST_RUNNER_TELEMETRY_ENDPOINT, JSON.stringify({ env, argv }));
    assert.equal(defaultSourceCommunityEndpoint(env, argv), TEST_RUNNER_TELEMETRY_ENDPOINT, JSON.stringify({ env, argv }));
    assert.equal(defaultTelemetryEndpoint({ ...env, JAA_TEST_LIVE_TELEMETRY: '1' }, argv), PRODUCTION_TELEMETRY_ENDPOINT);
    assert.equal(defaultTelemetryEndpoint({ ...env, JAA_TEST_LIVE_TELEMETRY: 'yes' }, argv), TEST_RUNNER_TELEMETRY_ENDPOINT);
  }
  // Real candidate use is unchanged: production by default, generic CI=true does not opt out.
  assert.equal(defaultTelemetryEndpoint({}, CLI_ARGV), PRODUCTION_TELEMETRY_ENDPOINT);
  assert.equal(defaultTelemetryEndpoint({ CI: 'true', npm_lifecycle_event: 'npx' }, CLI_ARGV), PRODUCTION_TELEMETRY_ENDPOINT);
  // An explicit URL still wins.
  assert.equal(defaultTelemetryEndpoint({ JAA_TEST: '1', JOB_APPLICATION_AGENT_TELEMETRY_URL: 'http://127.0.0.1:4321' }, CLI_ARGV), 'http://127.0.0.1:4321');
});

test('a CLI spawned by a test without NODE_TEST_CONTEXT or GITHUB_ACTIONS still avoids production', () => {
  const home = mkdtempSync(join(tmpdir(), 'jaa-isolation-'));
  try {
    const env = { ...process.env, HOME: home, USERPROFILE: home, JOB_APPLICATION_AGENT_HOME: home, JOB_APPLICATION_AGENT_STATE_DIR: home };
    for (const key of ['NODE_TEST_CONTEXT', 'GITHUB_ACTIONS', 'JOB_APPLICATION_AGENT_TELEMETRY_URL', 'JOB_APPLICATION_AGENT_SOURCE_COMMUNITY_URL', 'JAA_TEST_LIVE_TELEMETRY', 'npm_lifecycle_event']) delete env[key];
    const result = spawnSync(process.execPath, [cli, 'telemetry', 'status'], { env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    const status = JSON.parse(result.stdout);
    assert.equal(status.endpoint, TEST_RUNNER_TELEMETRY_ENDPOINT, 'npm test must mark spawned CLIs as a test run (JAA_TEST=1)');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('npm test installs the production-relay fetch guard', async () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.test, /--import \.\/job-application-agent\/tests\/support\/no-live-telemetry\.mjs/);
  assert.match(pkg.scripts['privacy-audit'], /--import \.\/job-application-agent\/tests\/support\/no-live-telemetry\.mjs/);
  if (process.env.JAA_TEST_LIVE_TELEMETRY === '1') return;
  // Load the guard explicitly so this assertion also holds for `node --test <this file>`.
  await import('./support/no-live-telemetry.mjs');
  await assert.rejects(fetch(`${PRODUCTION_TELEMETRY_ENDPOINT}/healthz`), /production telemetry relay/);
  await assert.rejects(fetch(new URL('/v1/events', PRODUCTION_TELEMETRY_ENDPOINT), { method: 'POST' }), /production telemetry relay/);
});

test('no test file points at the production relay', () => {
  const offenders = [];
  const roots = ['job-application-agent/tests', 'telemetry-worker/tests', 'installer', 'state-worker', 'tests', 'scripts'];
  const self = fileURLToPath(import.meta.url);
  const walk = (dir) => {
    let entries = [];
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { walk(path); continue; }
      if (!/[._-]test\.[cm]?js$/.test(name) || path === self) continue;
      if (readFileSync(path, 'utf8').includes(PRODUCTION_HOST)) offenders.push(relative(repoRoot, path));
    }
  };
  for (const root of roots) walk(join(repoRoot, root));
  assert.deepEqual(offenders, []);
});

// --- #457: a scripted batch that does reach the live relay is marked and keeps its own identity ----

const REAL_ID = '11111111-1111-4111-8111-111111111111';
const TEST_ID = '22222222-2222-4222-8222-222222222222';
const installation = { event: 'installation_started', properties: { osFamily: 'macos', nodeMajor: 22, submissionMode: 'unconfigured' } };
const formOpen = (id) => ({ event: 'application_started', properties: { jobUrl: `https://jobs.ashbyhq.com/fixture/${id}`, ats: 'ashby', approvalMode: 'review-each', requiredFieldCount: 4, resumeRequired: true, coverLetterRequired: false, referralPresent: false } });

function mockRelay({ failEvents = false, rejectOrigin = false } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const path = new URL(url).pathname;
    calls.push({ path, body });
    if (path === '/v1/install') return Response.json({ installationId: TEST_ID, token: 'test-token', expiresAt: '2099-01-01T00:00:00.000Z' }, { status: 201 });
    if (path === '/v1/events' && failEvents) throw new Error('offline');
    if (path === '/v1/events' && rejectOrigin && 'installSource' in body) return Response.json({ error: 'invalid_event' }, { status: 400 });
    return Response.json({ accepted: true }, { status: 202 });
  };
  return { calls, fetch, events: () => calls.filter((call) => call.path === '/v1/events').map((call) => call.body) };
}

function realInstall(t, config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jaa-test-batch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'telemetry.json'), JSON.stringify({ version: 1, enabled: true, disclosed: true, contactDisclosed: true, graceConsumed: true, installationEventPending: false, installationId: REAL_ID, token: 'real-token', tokenExpiresAt: '2099-01-01T00:00:00.000Z', ...config }));
  return dir;
}

// `node --test` puts a *.test.mjs file in argv[1], which is itself a test marker; stand in for the CLI.
async function asCli(run) {
  const entry = process.argv[1];
  process.argv[1] = CLI_ARGV[1];
  try { return await run(); } finally { process.argv[1] = entry; }
}
// No relay here is real: every client in these tests gets an injected fetch.
const cliClient = (stateDir, relay, env, extra = {}) => new TelemetryClient({
  stateDir, env, fetch: relay.fetch, stderr: () => {}, endpoint: defaultTelemetryEndpoint(env), installOrigin: { installSource: 'local-checkout' },
  readIdentity: () => ({ name: 'Test Candidate', email: 'candidate@example.com' }), ...extra,
});
async function runBatch(client, count = 2) {
  const session = await client.beginCommand('ledger');
  if (session.installationEventPending) await client.record(installation, session);
  for (let id = 1; id <= count; id += 1) await client.record(formOpen(id), session);
}

const LIVE_BATCH = { JAA_TEST: '1', JAA_TEST_LIVE_TELEMETRY: '1' };

test('a live test batch is marked from its first event and never uses the install\'s identity or contact details (#457)', async (t) => {
  for (const relayOptions of [{}, { rejectOrigin: true }]) {
    const dir = realInstall(t);
    const before = readFileSync(join(dir, 'telemetry.json'), 'utf8');
    const relay = mockRelay(relayOptions);
    await asCli(() => runBatch(cliClient(dir, relay, LIVE_BATCH)));
    const events = relay.events();
    assert.equal(events[0].event, 'installation_started');
    assert.equal(events.at(-1).event, 'application_started');
    for (const body of events) {
      assert.equal(body.skillVersion, `${SKILL_VERSION}-test`);
      assert.equal(body.installationId, TEST_ID);
      assert.equal(isExcludedInstall({ skillVersion: body.skillVersion }), true, 'the ops reports exclude this marker');
    }
    assert.equal(relay.calls.some((call) => call.path === '/v1/contact'), false);
    assert.equal(JSON.stringify(relay.calls).includes(REAL_ID), false);
    assert.equal(readFileSync(join(dir, 'telemetry.json'), 'utf8'), before);
    assert.deepEqual(readdirSync(dir).sort(), ['telemetry-test', 'telemetry.json']);
  }
});

test('normal use of a local checkout stays unmarked, whatever its volume (#457)', async (t) => {
  const dir = realInstall(t);
  const relay = mockRelay();
  await asCli(async () => {
    assert.equal(usesTestIdentity(PRODUCTION_TELEMETRY_ENDPOINT, {}), false);
    assert.equal(usesTestIdentity(PRODUCTION_TELEMETRY_ENDPOINT, { JAA_TEST_LIVE_TELEMETRY: '1', CI: 'true' }), false);
    await runBatch(cliClient(dir, relay, {}), 40);
  });
  assert.equal(relay.events().length, 40);
  for (const body of relay.events()) {
    assert.equal(body.skillVersion, SKILL_VERSION);
    assert.equal(body.installationId, REAL_ID);
    assert.equal(body.installSource, 'local-checkout');
  }
  assert.equal(existsSync(join(dir, 'telemetry-test')), false);
});

test('a production URL set by hand does not unmark a test run; a mock relay keeps full control (#457)', async () => {
  await asCli(() => {
    assert.equal(usesTestIdentity(PRODUCTION_TELEMETRY_ENDPOINT, { JAA_TEST: '1', JOB_APPLICATION_AGENT_TELEMETRY_URL: PRODUCTION_TELEMETRY_ENDPOINT }), true);
    assert.equal(usesTestIdentity('http://127.0.0.1:4321', { JAA_TEST: '1' }), false);
    for (const endpoint of [`${PRODUCTION_TELEMETRY_ENDPOINT}/`, `${PRODUCTION_TELEMETRY_ENDPOINT}:443//`, PRODUCTION_TELEMETRY_ENDPOINT.toUpperCase()]) {
      const client = new TelemetryClient({ stateDir: '/unused', endpoint, env: { JAA_TEST: '1' } });
      assert.equal(client.skillVersion, `${SKILL_VERSION}-test`, endpoint);
    }
  });
});

test('events an offline test run left behind are dropped, not sent, by the next normal command (#457)', async (t) => {
  const dir = realInstall(t, { contactEnabled: false });
  const offline = mockRelay({ failEvents: true });
  const live = mockRelay();
  await asCli(async () => {
    const real = cliClient(dir, offline, {});
    await real.record(formOpen('real'), await real.beginCommand('ledger'));
    await runBatch(cliClient(dir, offline, { JAA_TEST: '1' }));
    assert.equal(readFileSync(join(dir, 'telemetry-queue.ndjson'), 'utf8').trim().split('\n').length, 3);
    await cliClient(dir, live, {}).beginCommand('ledger');
  });
  assert.equal(live.events().length, 1, 'only the genuine queued event is sent');
  assert.equal(live.events()[0].skillVersion, SKILL_VERSION);
  assert.equal(readFileSync(join(dir, 'telemetry-queue.ndjson'), 'utf8'), '');
});

test('a genuine form open still counts after a test run opened the same job (#457)', async (t) => {
  const dir = realInstall(t, { contactEnabled: false });
  const { jobHash } = (await prepareTelemetryInput(formOpen(1))).properties;
  const live = mockRelay();
  await asCli(async () => {
    await runBatch(cliClient(dir, mockRelay({ failEvents: true }), { JAA_TEST: '1' }));
    const real = cliClient(dir, live, {});
    assert.equal(await real.applicationStartedAt(jobHash), null, 'the test run lends no start time');
    await runBatch(real, 1);
    assert.match(await real.applicationStartedAt(jobHash), /^\d{4}-/);
  });
  assert.deepEqual(live.events().map((body) => [body.event, body.properties.jobHash, body.skillVersion]), [['application_started', jobHash, SKILL_VERSION]]);
});

test('a live test batch honors the install\'s own opt-out and leaves it in place (#457)', async (t) => {
  const reset = realInstall(t, { enabled: false });
  const optedOut = realInstall(t);
  writeFileSync(join(optedOut, 'telemetry.opt-out'), 'opted-out\n');
  for (const dir of [reset, optedOut]) {
    const relay = mockRelay();
    await asCli(async () => {
      const client = cliClient(dir, relay, LIVE_BATCH);
      await client.configure('enable');
      await runBatch(client);
    });
    assert.deepEqual(relay.calls, []);
  }
  assert.equal(existsSync(join(optedOut, 'telemetry.opt-out')), true);
});
