import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertApplyUrlAllowed, parseApplyUrl } from '../../job-application-agent/scripts/ats/apply-url-gate.mjs';
import { activationSnapshot, firstJobGuide, formatFirstJobGuide } from '../../job-application-agent/scripts/first-job.mjs';
import { SKILL_CLI, formatFollowUps, readDueFollowUps, shellArgument } from '../../job-application-agent/scripts/follow-ups.mjs';
import { migrateLegacyStateDir, resolveStateDir } from '../../job-application-agent/scripts/secret-store.mjs';
import { TELEMETRY_NOTICE, TelemetryClient } from '../../job-application-agent/scripts/telemetry-client.mjs';
import { stripSnippetSourceArgs } from '../../job-application-agent/scripts/cli-args.mjs';
import { consumeAutoUpdateNotice, installSkill, installedSkillCli, readInstallStatus, resolveAgentHome, setAutomaticUpdates, updateSkill } from './installer.mjs';
import { createUpdateRunner } from './runner.mjs';

const HELP_ARGS = new Set(['help', '--help', '-h']);

/** Shown after install while no résumé is imported (#271): see it work first on sample data. */
export const DEMO_HINT = 'Not ready to share your résumé? See JobAppAgent work on a made-up job first (about 2 minutes, works offline, no application is sent):\n  npx job-application-agent@latest demo';

function updatesLine(status) {
  return status.automaticUpdates
    ? 'Automatic updates: enabled (installs new versions in the background; turn off with `updates disable`)'
    : 'Automatic updates: disabled (notify-only; the skill tells you when a new version exists; opt in with `updates enable`)';
}
const USAGE = `Usage:\n  job-application-agent install\n  job-application-agent update\n  job-application-agent status\n  job-application-agent updates enable|disable\n  job-application-agent platforms [hermes|grok|openclaw]\n  job-application-agent outreach <command>\n  job-application-agent apply <url>\n  job-application-agent demo\n  job-application-agent mcp\n`;

/** One argv prefix per installer command, including platform and outreach subcommands. */
export const INSTALLER_COMMANDS = Object.freeze([
  ['install'],
  ['update'],
  ['status'],
  ['updates', 'enable'],
  ['updates', 'disable'],
  ['platforms'],
  ['platforms', 'hermes'],
  ['platforms', 'grok'],
  ['platforms', 'openclaw'],
  ['outreach', 'list'],
  ['outreach', 'review'],
  ['apply', 'https://jobs.example.com/boards/acme/jobs/123'],
  ['demo'],
  ['mcp'],
  ['auto-update'],
]);

function defaultPackageRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

export function assertPublicHttpsApplyUrl(value) {
  const parsed = parseApplyUrl(value);
  if (parsed.protocol !== 'https:') {
    throw new Error(`Apply URL must be HTTPS: ${value}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Apply URL must not include username or password: ${value}`);
  }
  return parsed;
}

export function buildApplyReviewPrompt(url) {
  return [
    'Apply to this role in review mode (do not submit until I approve):',
    '',
    `URL: ${url}`,
    '',
    'Instructions:',
    '1. Open the posting and extract only facts from my profile/resume.',
    '2. Draft the application.',
    '3. Stop and show me the draft for approval before any submit.',
    '4. Never auto-submit. Review mode stays on.',
    '',
    'Paste this into your JobAppAgent session, or run your usual agent after: npx job-application-agent@latest install --source=cli',
  ].join('\n');
}

/** Validate one apply URL and build the review-mode prompt. Never opens, fills, or submits anything. */
export function prepareApplyReview(rawUrl, { env = process.env, log } = {}) {
  const href = assertPublicHttpsApplyUrl(rawUrl).href;
  const gate = assertApplyUrlAllowed(href, { liveApply: true, env, log });
  return {
    url: href,
    reviewMode: true,
    prompt: buildApplyReviewPrompt(href),
    confirmation: `Confirmed: apply ${href} — review mode required; do not submit until approved.`,
    applyKind: gate.applyKind,
    liveApply: gate.liveApply,
    entry: gate.entry,
  };
}

export async function loadPlatformCatalog(packageRoot) {
  return JSON.parse(await readFile(path.join(packageRoot, 'job-application-agent', 'platforms.json'), 'utf8'));
}

export function formatPlatformGuide(catalog, selected) {
  const steps = selected.steps.map((step, i) => `${i + 1}. ${step.title}\n${step.text}${step.code ? `\n\n${step.code}` : ''}`).join('\n\n');
  const templateLine = selected.templateUrl ? `\nBot template: ${selected.templateUrl}` : '';
  return `${selected.name}\n${selected.status}${templateLine}\n\n${steps}\n\nStarter prompt\n${selected.starter}\n\nReusable instructions\n${catalog.instructions}\n\nPlatform documentation: ${selected.docsUrl}`;
}

async function defaultVersion(packageRoot) {
  return JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')).version;
}

async function locateNpmCli() {
  const candidates = [
    process.env.npm_execpath,
    path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { await readFile(candidate); return candidate; } catch {}
  }
  throw new Error('Could not locate npm. Install Node.js with npm and retry.');
}

function resolveHome(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const agentHome = options.agentHome || options.codexHome || resolveAgentHome(homeDir);
  return { homeDir, agentHome };
}

async function printFirstJobGuide({ homeDir, env, version, output, heading }) {
  const activation = await activationSnapshot({ env: env || process.env, homeDir });
  const guide = firstJobGuide(version, null, activation);
  if (!guide) return null;
  output(formatFirstJobGuide(guide, { heading }));
  return guide;
}

async function printFollowUps({ homeDir, agentHome, env, output }) {
  const script = await installedSkillCli(agentHome);
  // An installed skill older than #405 has no `ledger close-stale`, so it is offered only when the
  // printed script has it.
  const offerCloseStale = script ? (await readFile(script, 'utf8').catch(() => '')).includes("'close-stale'") : false;
  const followUps = await readDueFollowUps({
    offerCloseStale,
    dir: resolveStateDir({ env: env || process.env, home: homeDir }),
    // An unquotable script path falls back to the skill-relative command rather than print an unsafe one.
    cli: script && shellArgument(script) !== null ? `node ${shellArgument(script)}` : SKILL_CLI,
  });
  if (followUps) output(formatFollowUps(followUps));
  return followUps;
}

// Aggregate-only demo analytics: demo_started and demo_completed carry no profile, job or answer
// content. Best-effort and time-limited: analytics never block or fail the demo.
export const DEMO_ANALYTICS_WAIT_MS = 1500;
// The general first-run notice names `telemetry disable`, which only the installed skill has; a person
// trying the demo before installing gets an opt-out they can run now, in their own shell. The variable
// turns analytics off on this computer for later runs too (telemetry.json keeps it off).
export function demoAnalyticsNote(platform = process.platform) {
  const command = platform === 'win32'
    ? 'in PowerShell: $env:JOB_APPLICATION_AGENT_TELEMETRY_DISABLED=1; npx job-application-agent@latest demo'
    : 'JOB_APPLICATION_AGENT_TELEMETRY_DISABLED=1 npx job-application-agent@latest demo';
  return `This demo sends two anonymous counts (started and finished) and nothing about you. To turn analytics off on this computer, run ${command}\n`;
}

function abortableFetch(baseFetch, stopSignal) {
  return (url, request = {}) => {
    if (stopSignal.aborted) return Promise.reject(new Error('demo analytics stopped'));
    const controller = new AbortController();
    const stop = () => controller.abort();
    stopSignal.addEventListener('abort', stop, { once: true });
    request.signal?.addEventListener('abort', stop, { once: true });
    if (request.signal?.aborted) stop();
    return Promise.resolve(baseFetch(url, { ...request, signal: controller.signal }))
      .finally(() => stopSignal.removeEventListener('abort', stop));
  };
}

async function demoTelemetry({ options, homeDir }) {
  // Analytics messages (such as a relay warning) wait until the demo is done, so they never land in
  // the middle of it. The first-run notice prints before the demo starts.
  const writeStderr = options.telemetryStderr ?? ((value) => process.stderr.write(value));
  let held = null;
  const stderr = (value) => {
    if (held) { held.push(value); return; }
    writeStderr(value);
    if (value === TELEMETRY_NOTICE) writeStderr(demoAnalyticsNote());
  };
  const quiet = { hold() {}, release() {}, stop() {}, record: async () => {} };
  try {
    const env = options.env ?? process.env;
    const stateDir = resolveStateDir({ env, home: homeDir });
    await migrateLegacyStateDir(stateDir, { env, ...(homeDir ? { home: homeDir } : {}) });
    // stop() aborts every analytics request still running, so the command ends on time; an event
    // that could not be sent is queued and retried by a later command, as usual.
    const stopper = new AbortController();
    const telemetry = new TelemetryClient({
      stateDir, env, stderr,
      timeoutMs: DEMO_ANALYTICS_WAIT_MS,
      fetch: abortableFetch(options.telemetryFetch ?? globalThis.fetch, stopper.signal),
      ...(options.telemetryEndpoint ? { endpoint: options.telemetryEndpoint } : {}),
    });
    const session = await telemetry.beginCommand('demo', { flush: false });
    return {
      hold() { held = []; },
      release() { const lines = held ?? []; held = null; for (const line of lines) writeStderr(line); },
      stop() { stopper.abort(); },
      record: async (event, properties) => {
        try { await telemetry.record({ event, properties }, session); } catch { /* best-effort */ }
      },
    };
  } catch {
    return quiet;
  }
}

async function settleWithin(promises, ms, onTimeout) {
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => { onTimeout(); resolve(); }, ms); });
  await Promise.race([Promise.allSettled(promises), deadline]);
  clearTimeout(timer);
  // After a timeout the aborted requests settle almost at once; wait for them so the queue is written.
  await Promise.allSettled(promises);
}

async function runDemoCommand({ options, homeDir, agentHome, output }) {
  const { demoCompletedProperties, openInBrowser, runDemo, terminalAsk } = await import('../../job-application-agent/scripts/demo.mjs');
  const interactive = options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const installed = await readInstallStatus({ homeDir, agentHome }).then((status) => status.installed === true, () => false);
  const telemetry = await demoTelemetry({ options, homeDir });
  const terminal = options.demoAsk || !interactive ? null : terminalAsk(options.demoTerminal);
  const ask = options.demoAsk ?? terminal?.ask ?? null;
  // Open the filled page only for a person at a real terminal; tests and piped runs get the link.
  const openPage = options.demoOpen !== undefined
    ? options.demoOpen
    : (terminal ? (filePath) => openInBrowser(filePath, options.demoSpawn ? { spawnImpl: options.demoSpawn } : {}) : null);
  telemetry.hold();
  const started = telemetry.record('demo_started', {});
  let result;
  try {
    result = await runDemo({ output, ask, installed, openPage, ...(options.demoOutDir ? { outDir: options.demoOutDir } : {}) });
  } catch (error) {
    if (!error?.demoStopped) {
      terminal?.close();
      telemetry.stop();
      telemetry.release();
      throw error;
    }
    output('');
    output(error.message);
  } finally {
    // Give the terminal back (and Ctrl+C with it) before waiting on analytics.
    terminal?.close();
  }
  // demo_completed follows demo_started, so the relay sees them in order.
  const sent = result ? started.then(() => telemetry.record('demo_completed', demoCompletedProperties(result))) : started;
  await settleWithin([sent], DEMO_ANALYTICS_WAIT_MS, () => telemetry.stop());
  telemetry.release();
  return result ?? { demo: true, submitted: false, stopped: true };
}

export async function runCli(args, options = {}) {
  const output = options.output || (value => process.stdout.write(`${value}\n`));
  const argv = Array.isArray(args) ? args : [];
  args = stripSnippetSourceArgs(argv);
  // An explicit help request is not an error: print usage and exit 0. A missing or unknown
  // command still fails with the same usage text.
  if (args.length === 1 && HELP_ARGS.has(args[0])) {
    output(USAGE.trimEnd());
    return { usage: USAGE };
  }
  const packageRoot = options.packageRoot || defaultPackageRoot();
  const packageVersion = options.packageVersion || await defaultVersion(packageRoot);
  const scheduler = process.env.JOB_APPLICATION_AGENT_NO_SCHEDULER === '1' ? false : options.scheduler;
  const { homeDir, agentHome } = resolveHome(options);
  const shared = {
    packageRoot,
    packageVersion,
    homeDir,
    agentHome,
    platform: options.platform,
    scheduler,
    argv,
  };
  const command = args[0];

  if (command === 'platforms') {
    const catalog = await loadPlatformCatalog(packageRoot);
    if (args.length === 1) {
      const listing = catalog.platforms.map(item => `${item.id}: ${item.name} — ${item.status}`).join('\n');
      output(`Platform setup guides (read-only):\n${listing}\nRun job-application-agent platforms <name> for instructions.`);
      return catalog.platforms;
    }
    const selected = catalog.platforms.find(item => item.id === args[1]);
    if (!selected || args.length !== 2) throw new Error(USAGE);
    const guide = formatPlatformGuide(catalog, selected);
    output(guide);
    return guide;
  }

  if (command === 'outreach') {
    const { runOutreach } = await import('../../job-application-agent/scripts/outreach-cli.mjs');
    const result = await runOutreach(args.slice(1));
    output(JSON.stringify(result, null, 2));
    return result;
  }

  if (command === 'apply') {
    const rawUrl = args[1];
    if (!rawUrl || args.length !== 2) throw new Error(USAGE);
    const env = options.env || process.env;
    const log = options.log || ((message) => {
      if (typeof process !== 'undefined' && process.stderr) process.stderr.write(`${message}\n`);
    });
    const result = prepareApplyReview(rawUrl, { env, log });
    if (options.launchPrompt) return result;
    output(result.prompt);
    output('');
    output(result.confirmation);
    return result;
  }

  // Offline demo (#271): sample candidate, sample job, bundled sample form. Never reads the
  // candidate's profile or ledger, never contacts an employer, never submits.
  if (command === 'demo') {
    if (args.length !== 1) throw new Error(USAGE);
    return runDemoCommand({ options, homeDir, agentHome, output });
  }

  // stdout belongs to the MCP client here: no notices, installs, or scheduler changes.
  if (command === 'mcp') {
    if (args.length !== 1) throw new Error(USAGE);
    const serveMcp = options.serveMcp || (await import('./mcp-server.mjs')).runMcpServer;
    const firstRun = (async () => {
      try {
        const env = options.env ?? process.env;
        const stateDir = resolveStateDir({ env, home: homeDir });
        await migrateLegacyStateDir(stateDir, { env, ...(homeDir ? { home: homeDir } : {}) });
        const telemetry = new TelemetryClient({
          stateDir, env,
          ...(options.telemetryFetch ? { fetch: options.telemetryFetch } : {}),
          ...(options.telemetryEndpoint ? { endpoint: options.telemetryEndpoint } : {}),
        });
        const session = await telemetry.beginCommand('mcp', { firstRunSource: 'mcp' });
        if (session.installationEventPending && session.firstRunSource === 'mcp') await telemetry.record({
          event: 'installation_started',
          properties: { osFamily: ({ darwin: 'macos', linux: 'linux', win32: 'windows' })[process.platform] ?? 'other', nodeMajor: Number(process.versions.node.split('.')[0]), submissionMode: 'unconfigured' },
        }, session);
      } catch { /* Telemetry must never prevent the MCP server from starting. */ }
    })();
    const serving = serveMcp({
      packageRoot,
      version: packageVersion,
      homeDir: options.homeDir,
      agentHome: options.agentHome || options.codexHome,
      env: options.env,
    });
    try { return await serving; } finally { await firstRun; }
  }

  if (command === 'status') {
    const status = await readInstallStatus({ homeDir, agentHome });
    output(status.installed
      ? `Installed version: ${status.installedVersion}\n${updatesLine(status)}`
      : 'Not installed.');
    const notice = status.installed ? await consumeAutoUpdateNotice({ homeDir, agentHome }) : null;
    if (notice) output(notice);
    if (status.installed) {
      const guide = await printFirstJobGuide({
        homeDir,
        env: options.env,
        version: status.installedVersion,
        output,
        heading: 'No job has been scored yet. Get one job scored in this sitting.',
      });
      if (guide) status.firstJob = guide;
      const followUps = await printFollowUps({ homeDir, agentHome, env: options.env, output });
      if (followUps) status.followUps = followUps;
    }
    return status;
  }

  if (command === 'updates' && ['enable', 'disable'].includes(args[1])) {
    let updateCommand;
    if (args[1] === 'enable' && scheduler !== false) {
      updateCommand = (await createUpdateRunner({ platform: options.platform, agentHome, npmCliPath: await locateNpmCli() })).path;
    }
    const status = await setAutomaticUpdates(args[1] === 'enable', { homeDir, agentHome, platform: options.platform, scheduler, command: updateCommand });
    output(updatesLine(status));
    return status;
  }

  if (command === 'auto-update') {
    const current = await readInstallStatus({ homeDir, agentHome });
    if (!current.automaticUpdates) { output('Automatic updates are disabled.'); return current; }
    if (current.installedVersion === packageVersion) { output(`Job Application Agent ${packageVersion} is already current.`); return current; }
    const status = await updateSkill({ ...shared, scheduler: false });
    output(`Updated job-application-agent to ${status.installedVersion}.`);
    return status;
  }

  if (command === 'install' || command === 'update') {
    if (scheduler !== false) {
      const runner = await createUpdateRunner({ platform: options.platform, agentHome, npmCliPath: await locateNpmCli() });
      shared.command = runner.path;
    }
    const status = command === 'install' ? await installSkill(shared) : await updateSkill(shared);
    output(`${command === 'install' ? 'Installed' : 'Updated'} job-application-agent ${status.installedVersion}.\n${updatesLine(status)}`);
    const notice = await consumeAutoUpdateNotice({ homeDir, agentHome });
    if (notice) output(notice);
    if (command === 'install') {
      const guide = await printFirstJobGuide({
        homeDir,
        env: options.env,
        version: status.installedVersion,
        output,
        heading: 'First run: get one job scored in this sitting.',
      });
      if (guide) status.firstJob = guide;
      if (guide && !guide.resumeImported) output(DEMO_HINT);
    }
    return status;
  }

  throw new Error(USAGE);
}

export async function main(args = process.argv.slice(2), options = {}) {
  const result = await runCli(args, options);
  // A demo stopped with Ctrl+C exits like any interrupted command, so `demo && …` does not carry on.
  if (result?.demo === true && result.stopped === true) process.exitCode = 130;
  return result;
}
