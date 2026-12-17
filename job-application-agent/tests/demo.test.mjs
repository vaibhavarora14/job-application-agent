import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  DEMO_FILLED_FILE,
  DEMO_FILLS,
  DEMO_FORM_URL,
  DEMO_JOB,
  DEMO_LEFT,
  DEMO_PROFILE,
  approveSubmitMessage,
  demoCompletedProperties,
  fillDemoForm,
  openInBrowser,
  runDemo,
  terminalAsk,
} from '../scripts/demo.mjs';
import { scoreJob, validateProfile, withFitSummary } from '../scripts/job-application.mjs';
import { validateEvent } from '../scripts/telemetry-schema.mjs';
import { isCountableInstallActivity } from '../../telemetry-worker/src/public-stats.mjs';
import { DEMO_HINT, demoAnalyticsNote, main, runCli } from '../../installer/src/cli.mjs';

async function box(t) {
  const root = await mkdtemp(join(tmpdir(), 'jaa-demo-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  return { root, stateDir, agentHome: join(root, '.agents'), outDir: join(root, 'out'), env: { JOB_APPLICATION_AGENT_STATE_DIR: stateDir } };
}

function fakeRelay() {
  const events = [];
  const urls = [];
  const fetch = async (url, request = {}) => {
    urls.push(String(url));
    if (String(url).endsWith('/v1/install')) return Response.json({ installationId: '11111111-1111-4111-8111-111111111111', token: 'relay-token', expiresAt: '2099-01-01T00:00:00.000Z' });
    events.push(JSON.parse(request.body));
    return Response.json({ accepted: true }, { status: 202 });
  };
  return { events, urls, fetch };
}

test('the demo profile is valid, made up, and the sample job reaches review with fit reasons', () => {
  assert.doesNotThrow(() => validateProfile(DEMO_PROFILE));
  assert.match(DEMO_PROFILE.email, /@example\.test$/);
  assert.match(DEMO_JOB.title, /\(demo\)/);
  assert.match(DEMO_JOB.company, /\(demo\)/);
  const score = scoreJob(structuredClone(DEMO_JOB), DEMO_PROFILE);
  assert.equal(score.decision, 'review');
  const { fitSummary } = withFitSummary(DEMO_JOB, DEMO_PROFILE, score);
  assert.ok(fitSummary?.text, 'the demo reuses the real approve-submit fit lines');
  assert.match(fitSummary.text, new RegExp(`Fit ${score.score}/100`));
  assert.match(fitSummary.text, /Kubernetes/);
});

test('the sample form fills every planned field, leaves the rest for the candidate, and cannot submit', async () => {
  const template = await readFile(DEMO_FORM_URL, 'utf8');
  assert.match(template, /<strong>DEMO<\/strong>/);
  assert.doesNotMatch(template, /<script/i, 'the sample form runs no code');
  assert.doesNotMatch(template, /https?:\/\//i, 'the sample form loads nothing from the network');
  assert.match(template, /<button[^>]*type="submit"[^>]*disabled/);
  const filled = fillDemoForm(template);
  assert.equal((filled.match(/\sdata-demo-filled[\s>]/g) ?? []).length, DEMO_FILLS.length + 1, 'every planned field plus the résumé');
  for (const field of DEMO_FILLS) assert.ok(filled.includes(field.kind === 'select' ? `value="${field.value}" selected` : field.value.replace(/'/g, '&#39;')), field.id);
  for (const field of DEMO_LEFT) assert.match(filled, new RegExp(`id="${field.id}"`));
  assert.match(filled, /id="linkedin"[^>]*value=""/);
  assert.match(filled, /id="salary"[^>]*value=""/);
  assert.match(filled, /<option value="decline">/, 'the demographic question is never answered');
  assert.doesNotMatch(filled, /<option value="decline" selected>/);
  assert.match(filled, /Stopped before Submit/);
  assert.throws(() => fillDemoForm(template.replace('id="phone"', 'id="telephone"')), /missing input #phone/);
});

test('a non-interactive demo runs every step, stops at a simulated submit and sends nothing', async (t) => {
  const { outDir } = await box(t);
  const lines = [];
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => { fetches += 1; throw new Error('the demo must not use the network'); };
  t.after(() => { globalThis.fetch = realFetch; });
  const result = await runDemo({ output: (line) => lines.push(line), outDir });
  const text = lines.join('\n');
  assert.equal(fetches, 0);
  assert.equal(result.demo, true);
  assert.equal(result.submitted, false);
  assert.equal(result.reply, 'auto');
  for (let step = 1; step <= 5; step += 1) assert.match(text, new RegExp(`\\[DEMO ${step}/5\\]`));
  assert.match(text, /DEMO: This is where JobAppAgent would click Submit\. Nothing was sent/);
  assert.match(text, /chosen for you/);
  assert.match(text, /See the filled page in your browser: file:/, 'no opener: the link is the way in');
  assert.doesNotMatch(text, /Opened the filled page/);
  assert.match(result.fitSummary.text, /3 of 4 must-haves met: Node\.js, PostgreSQL, API design/, 'the fit line names the must-haves');
  assert.match(text, /Left blank on purpose:/);
  assert.ok(text.includes(approveSubmitMessage(DEMO_JOB, result.fitSummary).replace(/\*\*/g, '').split('\n')[0]));
  assert.match(text, /npx job-application-agent@latest install/);
  assert.match(text, /jobappagent\.com\/jobs/);
  assert.doesNotMatch(text, /\*\*/, 'markdown is stripped for the terminal');
  assert.deepEqual(await readdir(outDir), [DEMO_FILLED_FILE]);
  assert.match(await readFile(result.filledPath, 'utf8'), /value="Alex" data-demo-filled/);
});

test('an interactive demo takes the reply, re-asks on anything else, and skips cleanly', async (t) => {
  const { outDir } = await box(t);
  const lines = [];
  const answers = ['', '', '', '', 'yes please', 'SKIP'];
  const opened = [];
  const openPage = async (path) => { opened.push(path); return true; };
  const questions = [];
  const ask = async (question) => { questions.push(question); return answers.shift() ?? ''; };
  const result = await runDemo({ output: (line) => lines.push(line), ask, outDir, installed: true, openPage });
  assert.equal(result.reply, 'skip');
  assert.equal(result.submitted, false);
  assert.equal(questions.filter((q) => /Press Enter to continue/.test(q)).length, 4);
  assert.equal(questions.filter((q) => /Type submit or skip \(demo: nothing is sent\)/.test(q)).length, 2);
  const text = lines.join('\n');
  assert.deepEqual(opened, [result.filledPath]);
  assert.match(text, /Opened the filled page in your browser\. Didn't open\? Paste this into your browser: file:/);
  assert.match(text, /Type submit or skip/);
  assert.match(text, /DEMO: Skipped\. Nothing was sent/);
  assert.doesNotMatch(text, /Install JobAppAgent/, 'an installed user is not told to install again');
});

test('demo analytics are aggregate only and never count as a real installation', () => {
  const started = validateEvent({ event: 'demo_started', properties: {} });
  const completed = validateEvent({ event: 'demo_completed', properties: demoCompletedProperties({ durationMs: 95_000, reply: 'submit' }) });
  assert.deepEqual(completed.properties, { durationBucket: '1-2m', reply: 'submit' });
  assert.throws(() => validateEvent({ event: 'demo_started', properties: { email: DEMO_PROFILE.email } }), /unknown/i);
  assert.throws(() => validateEvent({ event: 'demo_completed', properties: { durationBucket: '1-2m', reply: 'submit', company: 'Example' } }), /unknown/i);
  assert.throws(() => validateEvent({ event: 'demo_completed', properties: { durationBucket: '1-2m', reply: 'maybe' } }), /invalid/i);
  assert.equal(isCountableInstallActivity(started), false);
  assert.equal(isCountableInstallActivity(completed), false);
});

test('the demo command sends demo_started and demo_completed, with no demo or profile content', async (t) => {
  const b = await box(t);
  const relay = fakeRelay();
  const lines = [];
  const stderr = [];
  const result = await runCli(['demo', '--source=readme'], {
    homeDir: b.root, agentHome: b.agentHome, env: b.env, interactive: false, demoOutDir: b.outDir,
    telemetryFetch: relay.fetch, telemetryEndpoint: 'https://relay.invalid', telemetryStderr: (value) => stderr.push(value),
    output: (line) => lines.push(line),
  });
  assert.equal(result.submitted, false);
  assert.deepEqual(relay.events.map((event) => event.event), ['demo_started', 'demo_completed']);
  assert.ok(relay.urls.every((url) => url.startsWith('https://relay.invalid/')), 'only the analytics relay is contacted');
  assert.deepEqual(relay.events[0].properties, {});
  assert.deepEqual(Object.keys(relay.events[1].properties).sort(), ['durationBucket', 'reply']);
  const wire = JSON.stringify(relay.events);
  for (const value of ['Alex', 'example.test', '555-0100', 'Example Robotics', 'Kubernetes', 'Senior Backend']) assert.equal(wire.includes(value), false, value);
  assert.match(stderr.join(''), /Usage analytics are enabled by default/, 'first run still shows the analytics notice');
  assert.equal(stderr[stderr.findIndex((value) => /Usage analytics are enabled by default/.test(value)) + 1], demoAnalyticsNote(), 'followed by an opt-out the demo user can run');
  assert.match(demoAnalyticsNote('darwin'), /nothing about you\. To turn analytics off on this computer, run JOB_APPLICATION_AGENT_TELEMETRY_DISABLED=1 npx job-application-agent@latest demo\n$/);
  assert.match(demoAnalyticsNote('linux'), /run JOB_APPLICATION_AGENT_TELEMETRY_DISABLED=1 npx/);
  assert.match(demoAnalyticsNote('win32'), /run in PowerShell: \$env:JOB_APPLICATION_AGENT_TELEMETRY_DISABLED=1; npx job-application-agent@latest demo\n$/);
  assert.match(lines.join('\n'), /Install JobAppAgent/);
});

test('the demo command sends nothing when analytics are off and still finishes when the relay is down', async (t) => {
  const off = await box(t);
  let calls = 0;
  await runCli(['demo'], {
    homeDir: off.root, agentHome: off.agentHome, env: { ...off.env, JOB_APPLICATION_AGENT_TELEMETRY_DISABLED: '1' }, interactive: false, demoOutDir: off.outDir,
    telemetryFetch: async () => { calls += 1; throw new Error('unexpected'); }, telemetryEndpoint: 'https://relay.invalid', output: () => {},
  });
  assert.equal(calls, 0);
  // The note promises "off on this computer": a later run without the variable stays off.
  const stderr = [];
  await runCli(['demo'], {
    homeDir: off.root, agentHome: off.agentHome, env: off.env, interactive: false, demoOutDir: off.outDir,
    telemetryFetch: async () => { calls += 1; throw new Error('unexpected'); }, telemetryEndpoint: 'https://relay.invalid',
    telemetryStderr: (value) => stderr.push(value), output: () => {},
  });
  assert.equal(calls, 0, 'the opt-out is remembered');
  assert.deepEqual(stderr, [], 'no notice or note once analytics are off');
  const down = await box(t);
  const lines = [];
  const result = await runCli(['demo'], {
    homeDir: down.root, agentHome: down.agentHome, env: down.env, interactive: false, demoOutDir: down.outDir,
    telemetryFetch: async () => { throw new Error('offline'); }, telemetryEndpoint: 'https://relay.invalid', telemetryStderr: () => {},
    output: (line) => lines.push(line),
  });
  assert.equal(result.submitted, false);
  assert.match(lines.join('\n'), /Demo finished/);
});

test('stopping the demo early sends no demo_completed and says nothing was sent', async (t) => {
  const b = await box(t);
  const relay = fakeRelay();
  const lines = [];
  let asked = 0;
  const demoAsk = async () => {
    asked += 1;
    if (asked === 2) throw Object.assign(new Error('Demo stopped. Nothing was sent.'), { demoStopped: true });
    return '';
  };
  const result = await runCli(['demo'], {
    homeDir: b.root, agentHome: b.agentHome, env: b.env, demoAsk, demoOutDir: b.outDir,
    telemetryFetch: relay.fetch, telemetryEndpoint: 'https://relay.invalid', telemetryStderr: () => {},
    output: (line) => lines.push(line),
  });
  assert.equal(result.stopped, true);
  assert.equal(result.submitted, false);
  assert.match(lines.at(-1), /Demo stopped\. Nothing was sent\./);
  assert.deepEqual(relay.events.map((event) => event.event), ['demo_started']);
  const previousExitCode = process.exitCode;
  t.after(() => { process.exitCode = previousExitCode; });
  await main(['demo'], {
    homeDir: b.root, agentHome: b.agentHome, env: { ...b.env, JOB_APPLICATION_AGENT_TELEMETRY_DISABLED: '1' }, demoOutDir: b.outDir, output: () => {},
    demoAsk: async () => { throw Object.assign(new Error('Demo stopped. Nothing was sent.'), { demoStopped: true }); },
  });
  assert.equal(process.exitCode, 130, 'a stopped demo exits like an interrupted command');
  process.exitCode = previousExitCode;
  await assert.rejects(runCli(['demo', 'extra'], { homeDir: b.root, agentHome: b.agentHome, env: b.env, output: () => {} }), /Usage:/);
});

test('install points a new user at the demo until a résumé is imported', async (t) => {
  const b = await box(t);
  const { mkdir, writeFile } = await import('node:fs/promises');
  const packageRoot = join(b.root, 'package');
  await mkdir(join(packageRoot, 'job-application-agent', 'scripts'), { recursive: true });
  await writeFile(join(packageRoot, 'job-application-agent', 'SKILL.md'), '# Skill\n');
  await writeFile(join(packageRoot, 'job-application-agent', 'scripts', 'job-application.mjs'), 'export {};\n');
  const lines = [];
  await runCli(['install'], { packageRoot, packageVersion: '3.0.0', homeDir: b.root, agentHome: b.agentHome, env: b.env, platform: 'test', scheduler: false, output: (line) => lines.push(line) });
  assert.ok(lines.includes(DEMO_HINT));
  assert.match(DEMO_HINT, /npx job-application-agent@latest demo/);
});

test('the filled page opener picks the platform command and falls back to the link when it fails', async (t) => {
  const calls = [];
  const fakeSpawn = (fail) => (command, args) => {
    calls.push([command, ...args]);
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit(fail ? 'error' : 'spawn', fail ? new Error('ENOENT') : undefined));
    return child;
  };
  assert.equal(await openInBrowser('/x/page.html', { platform: 'darwin', spawnImpl: fakeSpawn(false) }), true);
  assert.equal(await openInBrowser('C:\\x\\page.html', { platform: 'win32', spawnImpl: fakeSpawn(false) }), true);
  assert.equal(await openInBrowser('/x/page.html', { platform: 'linux', spawnImpl: fakeSpawn(true) }), false);
  assert.equal(await openInBrowser('/x/page.html', { platform: 'linux', spawnImpl: () => { throw new Error('no spawn'); } }), false);
  assert.deepEqual(calls.map((call) => call[0]), ['open', 'explorer.exe', 'xdg-open']);

  const { outDir } = await box(t);
  const lines = [];
  await runDemo({ output: (line) => lines.push(line), outDir, openPage: async () => { throw new Error('boom'); } });
  assert.match(lines.join('\n'), /See the filled page in your browser: file:/, 'a failed open still shows the link');
});

test('three unclear answers never count as an OK: the demo skips and says why', async (t) => {
  const { outDir } = await box(t);
  const lines = [];
  const answers = ['', '', '', '', 'yes', 'ok', 'sure'];
  const result = await runDemo({ output: (line) => lines.push(line), ask: async () => answers.shift() ?? '', outDir });
  assert.equal(result.reply, 'skip');
  const text = lines.join('\n');
  assert.match(text, /No clear reply, so nothing is sent\. A real run never submits without your explicit submit\./);
  assert.match(text, /DEMO: Skipped\. Nothing was sent/);
  assert.doesNotMatch(text, /would click Submit/);
  assert.match(text, /│ - Kubernetes: only partly shown on Alex's résumé/, 'the quoted message is about the made-up résumé');
  assert.doesNotMatch(text.split('\n').filter((line) => line.includes('│')).join('\n'), /your résumé/);
});

test('the terminal question stops the demo on Ctrl+C or a closed input', async () => {
  for (const stop of [(input) => input.write('\x03'), (input) => input.end()]) {
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    const terminal = terminalAsk({ input, output });
    const asked = terminal.ask('Press Enter to continue (Ctrl+C to stop) ');
    stop(input);
    await assert.rejects(asked, (error) => error.demoStopped === true && /Nothing was sent/.test(error.message));
    await assert.rejects(terminal.ask('again? '), (error) => error.demoStopped === true);
    terminal.close();
    terminal.close();
  }
});

test('in a real terminal the demo asks through the terminal and opens the filled page', async (t) => {
  const b = await box(t);
  const input = new PassThrough();
  const output = new PassThrough();
  let prompts = '';
  output.on('data', (chunk) => {
    prompts += chunk.toString();
    // Answer each prompt the way a person would: Enter to continue, then submit.
    if (/Press Enter to continue \(Ctrl\+C to stop\) $/.test(prompts)) { prompts = ''; setImmediate(() => input.write('\n')); }
    else if (/Type submit or skip \(demo: nothing is sent\): $/.test(prompts)) { prompts = ''; setImmediate(() => input.write('submit\n')); }
  });
  const spawned = [];
  const demoSpawn = (command, args) => {
    spawned.push([command, ...args]);
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  const lines = [];
  const result = await runCli(['demo'], {
    homeDir: b.root, agentHome: b.agentHome, env: { ...b.env, JOB_APPLICATION_AGENT_TELEMETRY_DISABLED: '1' }, interactive: true,
    demoTerminal: { input, output }, demoSpawn, demoOutDir: b.outDir, output: (line) => lines.push(line),
  });
  assert.equal(result.reply, 'submit');
  assert.equal(result.submitted, false);
  assert.equal(spawned.length, 1, 'the filled page is opened once');
  assert.ok(spawned[0].at(-1).endsWith('.html'));
  assert.match(lines.join('\n'), /Opened the filled page in your browser/);
  assert.match(lines.join('\n'), /DEMO: This is where JobAppAgent would click Submit/);
});

test('a relay that never answers delays the end of the demo command by about 2 seconds at most', async (t) => {
  const b = await box(t);
  const hanging = (url, request = {}) => new Promise((resolve, reject) => {
    request.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  const lines = [];
  let finishedAt = null;
  const result = await runCli(['demo'], {
    homeDir: b.root, agentHome: b.agentHome, env: b.env, interactive: false, demoOutDir: b.outDir,
    telemetryFetch: hanging, telemetryEndpoint: 'https://relay.invalid', telemetryStderr: () => {},
    output: (line) => { lines.push(line); if (line.includes('Demo finished')) finishedAt = Date.now(); },
  });
  const wait = Date.now() - finishedAt;
  assert.equal(result.submitted, false);
  assert.ok(finishedAt, 'the demo finished');
  assert.ok(wait < 2500, `waited ${wait} ms after the demo`);
});

test('analytics warnings wait until the demo is done, so they never land in the middle of it', async (t) => {
  const b = await box(t);
  const log = [];
  const oldRelay = async (url) => {
    if (String(url).endsWith('/v1/install')) return Response.json({ installationId: '11111111-1111-4111-8111-111111111111', token: 'relay-token', expiresAt: '2099-01-01T00:00:00.000Z' });
    return Response.json({ error: 'invalid_event' }, { status: 400 });
  };
  // A person reading each step: the relay's rejection of demo_started arrives mid-demo.
  const demoAsk = async (question) => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    return /submit or skip/.test(question) ? 'submit' : '';
  };
  await runCli(['demo'], {
    homeDir: b.root, agentHome: b.agentHome, env: b.env, demoAsk, demoOpen: null, demoOutDir: b.outDir,
    telemetryFetch: oldRelay, telemetryEndpoint: 'https://relay.invalid',
    telemetryStderr: (value) => log.push(['stderr', value]), output: (line) => log.push(['out', line]),
  });
  const firstStep = log.findIndex(([, text]) => text.includes('[DEMO 1/5]'));
  const finished = log.findIndex(([, text]) => text.includes('Demo finished'));
  const notice = log.findIndex(([kind, text]) => kind === 'stderr' && /Usage analytics are enabled by default/.test(text));
  const warnings = log.map(([kind, text], index) => (kind === 'stderr' && /rejected a demo_/.test(text) ? index : -1)).filter((index) => index >= 0);
  assert.ok(notice >= 0 && notice < firstStep, 'the first-run notice still comes first');
  assert.ok(warnings.length > 0, 'the rejection is still reported');
  assert.ok(warnings.every((index) => index > finished), 'warnings print after the demo');
});

test('the demo command leaves the profile, résumé and ledger untouched and adds only analytics files', async (t) => {
  const b = await box(t);
  await mkdir(b.stateDir, { recursive: true });
  const sentinels = {
    'profile.json': '{"sentinel":"profile"}\n',
    'resume.json': '{"sha256":"sentinel"}\n',
    'resume.pdf': 'sentinel résumé',
    'applications.ndjson': '{"sentinel":"ledger"}\n',
  };
  for (const [name, body] of Object.entries(sentinels)) await writeFile(join(b.stateDir, name), body);
  const relay = fakeRelay();
  await runCli(['demo'], {
    homeDir: b.root, agentHome: b.agentHome, env: b.env, interactive: false, demoOutDir: b.outDir,
    telemetryFetch: relay.fetch, telemetryEndpoint: 'https://relay.invalid', telemetryStderr: () => {}, output: () => {},
  });
  for (const [name, body] of Object.entries(sentinels)) assert.equal(await readFile(join(b.stateDir, name), 'utf8'), body, name);
  const added = (await readdir(b.stateDir)).filter((name) => !(name in sentinels));
  assert.ok(added.every((name) => name.startsWith('telemetry')), `unexpected files: ${added.join(', ')}`);
  assert.deepEqual(await readdir(b.outDir), [DEMO_FILLED_FILE]);
});

test('install does not offer the demo once a résumé is imported', async (t) => {
  const b = await box(t);
  const packageRoot = join(b.root, 'package');
  await mkdir(join(packageRoot, 'job-application-agent', 'scripts'), { recursive: true });
  await writeFile(join(packageRoot, 'job-application-agent', 'SKILL.md'), '# Skill\n');
  await writeFile(join(packageRoot, 'job-application-agent', 'scripts', 'job-application.mjs'), 'export {};\n');
  await mkdir(b.stateDir, { recursive: true });
  await writeFile(join(b.stateDir, 'resume.json'), '{"sha256":"abc123"}\n');
  const lines = [];
  await runCli(['install'], { packageRoot, packageVersion: '3.0.0', homeDir: b.root, agentHome: b.agentHome, env: b.env, platform: 'test', scheduler: false, output: (line) => lines.push(line) });
  assert.equal(lines.includes(DEMO_HINT), false);
});
