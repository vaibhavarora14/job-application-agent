import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { INSTALLER_COMMANDS, runCli } from '../src/cli.mjs';
import { ASSESSMENT_DECISIONS_FILE } from '../../job-application-agent/scripts/routine-gates.mjs';
import { resolveStateDir } from '../../job-application-agent/scripts/secret-store.mjs';

async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'job-agent-cli-'));
  const packageRoot = path.join(root, 'package');
  const agentHome = path.join(root, '.agents');
  await mkdir(path.join(packageRoot, 'job-application-agent', 'scripts'), { recursive: true });
  await writeFile(path.join(packageRoot, 'job-application-agent', 'SKILL.md'), '# Skill\n');
  await writeFile(path.join(packageRoot, 'job-application-agent', 'scripts', 'job-application.mjs'), 'export {};\n');
  return { root, packageRoot, agentHome };
}

async function enableLegacyAutoUpdates(agentHome) {
  // Simulate an install made before notify-only became the default: automatic
  // updates on, and the one-time notice not yet shown.
  const configPath = path.join(agentHome, 'job-application-agent', 'install.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  delete config.autoUpdateNoticeShown;
  await writeFile(configPath, `${JSON.stringify({ ...config, automaticUpdates: true }, null, 2)}\n`);
}

test('a new install is notify-only by default and status reports the installed version', async () => {
  const f = await setup();
  const output = [];
  await runCli(['install'], { packageRoot: f.packageRoot, packageVersion: '3.0.0', agentHome: f.agentHome, homeDir: f.root, platform: 'test', scheduler: false, output: value => output.push(value) });
  await runCli(['status'], { agentHome: f.agentHome, homeDir: f.root, output: value => output.push(value) });
  assert.match(output.join('\n'), /3\.0\.0/);
  assert.match(output.join('\n'), /automatic updates: disabled \(notify-only/i);
  assert.match(output.join('\n'), /updates enable/);
  assert.doesNotMatch(output.join('\n'), /automatic updates are on/i);
});

test('install and status walk a new install to the first assessment until one exists', async () => {
  const f = await setup();
  const env = { ...process.env, JOB_APPLICATION_AGENT_STATE_DIR: path.join(f.root, 'jaa-state') };
  const shared = { agentHome: f.agentHome, homeDir: f.root, env };
  const installed = [];
  const status = await runCli(['install'], {
    ...shared,
    packageRoot: f.packageRoot,
    packageVersion: '3.0.0',
    platform: 'test',
    scheduler: false,
    output: (value) => installed.push(value),
  });
  const installText = installed.join('\n');
  assert.match(installText, /First run: get one job scored in this sitting\./);
  assert.match(installText, /resume import --stdin/);
  assert.match(installText, /https:\/\/jobappagent\.com\/jobs/);
  assert.match(installText, /Do not auto-submit/);
  assert.equal(status.firstJob.mode, 'review-each');
  assert.equal(status.firstJob.resumeImported, false);
  assert.doesNotMatch(installText, /Acme|Jane Doe/i);

  const updated = [];
  await runCli(['update'], {
    ...shared,
    packageRoot: f.packageRoot,
    packageVersion: '3.0.0',
    platform: 'test',
    scheduler: false,
    output: (value) => updated.push(value),
  });
  assert.doesNotMatch(updated.join('\n'), /First run: get one job scored/);
  assert.doesNotMatch(updated.join('\n'), /No job has been assessed yet/);

  const before = [];
  const beforeStatus = await runCli(['status'], {
    ...shared,
    output: (value) => before.push(value),
  });
  assert.match(before.join('\n'), /No job has been assessed yet/);
  assert.match(before.join('\n'), /resume import --stdin/);
  assert.equal(beforeStatus.firstJob.autoSubmit, false);

  const stateDir = resolveStateDir({ env, home: f.root });
  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(stateDir, ASSESSMENT_DECISIONS_FILE), JSON.stringify({
    version: 1,
    jobs: { ef: { decision: 'review', autoEligible: false, score: 81, at: '2026-11-26T00:00:00.000Z' } },
  }));
  const after = [];
  const afterStatus = await runCli(['status'], {
    ...shared,
    output: (value) => after.push(value),
  });
  assert.doesNotMatch(after.join('\n'), /No job has been assessed yet/);
  assert.equal(afterStatus.firstJob, undefined);
});

test('status lists due follow-ups with a command that runs from any directory, and is quiet otherwise', async () => {
  const f = await setup();
  const env = { ...process.env, JOB_APPLICATION_AGENT_STATE_DIR: path.join(f.root, 'jaa-state') };
  const shared = { agentHome: f.agentHome, homeDir: f.root, env };
  await runCli(['install'], { ...shared, packageRoot: f.packageRoot, packageVersion: '3.0.0', platform: 'test', scheduler: false, output: () => {} });
  const readStatus = async () => {
    const lines = [];
    const status = await runCli(['status'], { ...shared, output: value => lines.push(value) });
    return { status, text: lines.join('\n') };
  };
  const quiet = await readStatus();
  assert.equal(quiet.status.followUps, undefined);
  assert.doesNotMatch(quiet.text, /no recorded outcome/);

  const stateDir = resolveStateDir({ env, home: f.root });
  await mkdir(stateDir, { recursive: true });
  const row = (id, days) => JSON.stringify({ id, company: `Co ${id}`, role: 'Engineer', url: `https://jobs.example.com/${id}`, status: 'submitted', submittedAt: new Date(Date.now() - days * 86_400_000).toISOString() });
  await writeFile(path.join(stateDir, 'applications.ndjson'), `${Array.from({ length: 7 }, (_, i) => row(`a${i}`, 30 - i)).join('\n')}\n${row('fresh', 6)}\n`);
  const listed = await readStatus();
  assert.equal(listed.status.followUps.dueCount, 7);
  assert.match(listed.text, /^7 applications sent 7\+ days ago have no recorded outcome\.$/m);
  assert.match(listed.text, /^\+2 more\.$/m);
  assert.doesNotMatch(listed.text, /fresh/);
  const script = path.join(f.agentHome, 'skills', 'job-application-agent', 'scripts', 'job-application.mjs');
  assert.ok(listed.text.includes(script), 'the command names the installed script, not a relative path');
  assert.match(listed.text, /ledger outcome a0 --status no-reply$/m);
  assert.equal(listed.status.followUps.closeStale, undefined, 'an installed skill without close-stale is not offered it');
  assert.doesNotMatch(listed.text, /close-stale/);

  await writeFile(script, "const actions = ['close-stale'];\nexport {};\n");
  const withClose = await readStatus();
  assert.equal(withClose.status.followUps.staleCount, 7);
  assert.ok(withClose.status.followUps.closeStale.endsWith('ledger close-stale'));
  assert.match(withClose.text, /^7 of these were sent 21\+ days ago\. If none got a reply, close them in one step: .*ledger close-stale$/m);

  await writeFile(path.join(stateDir, 'outcomes.ndjson'), `${Array.from({ length: 7 }, (_, i) => JSON.stringify({ id: `a${i}`, status: 'closed' })).join('\n')}\n`);
  assert.doesNotMatch((await readStatus()).text, /no recorded outcome/);
});

test('updates enable is the explicit opt-in and shows no legacy notice', async () => {
  const f = await setup();
  await runCli(['install'], { packageRoot: f.packageRoot, packageVersion: '3.0.0', agentHome: f.agentHome, homeDir: f.root, platform: 'test', scheduler: false, output: () => {} });
  const output = [];
  await runCli(['updates', 'enable'], { agentHome: f.agentHome, homeDir: f.root, platform: 'test', scheduler: false, output: value => output.push(value) });
  await runCli(['status'], { agentHome: f.agentHome, homeDir: f.root, output: value => output.push(value) });
  assert.match(output.join('\n'), /automatic updates: enabled/i);
  assert.doesNotMatch(output.join('\n'), /automatic updates are on/i);
});

test('an existing auto-update install keeps auto-update and prints the notice exactly once', async () => {
  const f = await setup();
  await runCli(['install'], { packageRoot: f.packageRoot, packageVersion: '3.0.0', agentHome: f.agentHome, homeDir: f.root, platform: 'test', scheduler: false, output: () => {} });
  await enableLegacyAutoUpdates(f.agentHome);
  const first = [];
  await runCli(['status'], { agentHome: f.agentHome, homeDir: f.root, output: value => first.push(value) });
  assert.match(first.join('\n'), /automatic updates: enabled/i);
  assert.match(first.join('\n'), /Automatic updates are ON/);
  assert.match(first.join('\n'), /To keep automatic updates, do nothing/);
  assert.match(first.join('\n'), /updates disable/);
  const second = [];
  await runCli(['status'], { agentHome: f.agentHome, homeDir: f.root, output: value => second.push(value) });
  assert.doesNotMatch(second.join('\n'), /Automatic updates are ON/);
  // Updating an existing install never silently turns its automatic updates off.
  await runCli(['update'], { packageRoot: f.packageRoot, packageVersion: '3.1.0', agentHome: f.agentHome, homeDir: f.root, platform: 'test', scheduler: false, output: () => {} });
  const config = JSON.parse(await readFile(path.join(f.agentHome, 'job-application-agent', 'install.json'), 'utf8'));
  assert.equal(config.automaticUpdates, true);
  assert.equal(config.autoUpdateNoticeShown, true);
});

test('auto-update is a no-op when updates are disabled', async () => {
  const f = await setup();
  await runCli(['install'], { packageRoot: f.packageRoot, packageVersion: '3.0.0', agentHome: f.agentHome, homeDir: f.root, platform: 'test', scheduler: false, output: () => {} });
  await runCli(['updates', 'disable'], { agentHome: f.agentHome, homeDir: f.root, platform: 'test', scheduler: false, output: () => {} });
  await writeFile(path.join(f.packageRoot, 'job-application-agent', 'SKILL.md'), '# New skill\n');
  const output = [];
  await runCli(['auto-update'], { packageRoot: f.packageRoot, packageVersion: '3.1.0', agentHome: f.agentHome, homeDir: f.root, platform: 'test', scheduler: false, output: value => output.push(value) });
  assert.match(output.join('\n'), /disabled/i);
  assert.equal(await readFile(path.join(f.agentHome, 'skills', 'job-application-agent', 'SKILL.md'), 'utf8'), '# Skill\n');
});

test('auto-update does not replace an already-current installation or reload its scheduler', async () => {
  const f = await setup();
  await runCli(['install'], { packageRoot: f.packageRoot, packageVersion: '3.0.0', agentHome: f.agentHome, homeDir: f.root, platform: 'test', scheduler: false, output: () => {} });
  await enableLegacyAutoUpdates(f.agentHome);
  const marker = path.join(f.agentHome, 'skills', 'job-application-agent', 'local-marker');
  await writeFile(marker, 'preserve');
  const output = [];
  await runCli(['auto-update'], { packageRoot: f.packageRoot, packageVersion: '3.0.0', agentHome: f.agentHome, homeDir: f.root, platform: 'darwin', output: value => output.push(value) });
  assert.equal(await readFile(marker, 'utf8'), 'preserve');
  assert.match(output.join('\n'), /already current/i);
});

test('auto-update replaces an older skill without reloading the running scheduler', async () => {
  const f = await setup();
  await runCli(['install'], { packageRoot: f.packageRoot, packageVersion: '3.0.0', agentHome: f.agentHome, homeDir: f.root, platform: 'test', scheduler: false, output: () => {} });
  await enableLegacyAutoUpdates(f.agentHome);
  await writeFile(path.join(f.packageRoot, 'job-application-agent', 'SKILL.md'), '# New skill\n');
  await runCli(['auto-update'], { packageRoot: f.packageRoot, packageVersion: '3.1.0', agentHome: f.agentHome, homeDir: f.root, platform: 'darwin', output: () => {} });
  assert.equal(await readFile(path.join(f.agentHome, 'skills', 'job-application-agent', 'SKILL.md'), 'utf8'), '# New skill\n');
});

test('unknown commands fail with usage instead of silently installing', async () => {
  const f = await setup();
  await assert.rejects(runCli(['surprise'], { packageRoot: f.packageRoot, packageVersion: '3.0.0', agentHome: f.agentHome, output: () => {} }), /usage/i);
});

test('apply with a valid https URL prints the review-mode prompt', async () => {
  const f = await setup();
  const url = 'https://jobs.example.com/boards/acme/jobs/123';
  const output = [];
  const logs = [];
  const result = await runCli(['apply', url], {
    packageRoot: f.packageRoot,
    packageVersion: '3.0.0',
    agentHome: f.agentHome,
    homeDir: f.root,
    env: {},
    log: (message) => logs.push(message),
    output: (value) => output.push(value),
  });
  const text = output.join('\n');
  assert.match(text, /review mode/i);
  assert.match(text, /do not submit/i);
  assert.match(text, /approval/i);
  assert.match(text, /Never auto-submit/i);
  assert.match(text, /https:\/\/jobs\.example\.com\/boards\/acme\/jobs\/123/);
  assert.match(text, /npx job-application-agent@latest install/);
  assert.match(text, /review mode required/i);
  assert.equal(result.reviewMode, true);
  assert.equal(result.url, url);
  assert.equal(result.applyKind, 'live');
  assert.equal(result.liveApply, true);
  assert.match(logs.join('\n'), /LIVE_APPLY/);
});

test('install and apply ignore a closed --source= tag so the URL stays the only apply argument', async () => {
  const f = await setup();
  const output = [];
  const installed = await runCli(['install', '--source=readme'], {
    packageRoot: f.packageRoot,
    packageVersion: '3.0.0',
    agentHome: f.agentHome,
    homeDir: f.root,
    platform: 'test',
    scheduler: false,
    output: (value) => output.push(value),
  });
  assert.match(output.join('\n'), /Installed job-application-agent 3\.0\.0/);
  assert.equal(installed.installedVersion, '3.0.0');

  const url = 'https://jobs.example.com/boards/acme/jobs/123';
  for (const args of [['apply', '--source=jobs', url], ['apply', url, '--source=jobs']]) {
    const result = await runCli(args, {
      packageRoot: f.packageRoot,
      packageVersion: '3.0.0',
      agentHome: f.agentHome,
      homeDir: f.root,
      env: {},
      log: () => {},
      launchPrompt: true,
      output: () => {},
    });
    assert.equal(result.url, url);
    assert.equal(result.reviewMode, true);
  }
});

test('apply without a URL fails with usage', async () => {
  const f = await setup();
  await assert.rejects(
    runCli(['apply'], { packageRoot: f.packageRoot, packageVersion: '3.0.0', agentHome: f.agentHome, output: () => {} }),
    /usage/i,
  );
});

test('apply with an invalid URL fails', async () => {
  const f = await setup();
  await assert.rejects(
    runCli(['apply', 'not-a-url'], { packageRoot: f.packageRoot, packageVersion: '3.0.0', agentHome: f.agentHome, output: () => {} }),
    /invalid apply url/i,
  );
  await assert.rejects(
    runCli(['apply', 'http://jobs.example.com/role'], { packageRoot: f.packageRoot, packageVersion: '3.0.0', agentHome: f.agentHome, output: () => {} }),
    /must be https/i,
  );
  await assert.rejects(
    runCli(['apply', 'https://user:secret@jobs.example.com/role'], { packageRoot: f.packageRoot, packageVersion: '3.0.0', agentHome: f.agentHome, output: () => {} }),
    /username or password/i,
  );
});

test('apply with launchPrompt returns structured result without printing', async () => {
  const f = await setup();
  const url = 'https://boards.greenhouse.io/acme/jobs/42';
  const output = [];
  const result = await runCli(['apply', url], {
    packageRoot: f.packageRoot,
    packageVersion: '3.0.0',
    agentHome: f.agentHome,
    homeDir: f.root,
    env: {},
    log: () => {},
    launchPrompt: true,
    output: (value) => output.push(value),
  });
  assert.equal(output.length, 0);
  assert.equal(result.reviewMode, true);
  assert.equal(result.url, url);
  assert.match(result.prompt, /review mode/i);
  assert.match(result.prompt, /Never auto-submit/);
  assert.match(result.confirmation, /review mode required/i);
});

test('help, --help and -h print usage and succeed; unknown commands still fail', async () => {
  for (const arg of ['help', '--help', '-h']) {
    const output = [];
    const result = await runCli([arg], { packageRoot: '/nonexistent', packageVersion: '0.0.0', output: value => output.push(value) });
    assert.match(output.join('\n'), /^Usage:\n {2}job-application-agent install/);
    assert.match(result.usage, /job-application-agent apply <url>/);
  }
  await assert.rejects(() => runCli(['definitely-not-a-command'], { packageRoot: '/nonexistent', packageVersion: '0.0.0', output: () => {} }), /Usage:/);
});

test('the npm bin exits 0 for help flags and 1 for unknown commands', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const bin = fileURLToPath(new URL('../../bin/job-application-agent.mjs', import.meta.url));
  for (const arg of ['help', '--help', '-h']) {
    const run = spawnSync(process.execPath, [bin, arg], { encoding: 'utf8' });
    assert.equal(run.status, 0, `${arg}: ${run.stderr}`);
    assert.match(run.stdout, /^Usage:/);
    assert.equal(run.stderr, '');
  }
  const bad = spawnSync(process.execPath, [bin, 'definitely-not-a-command'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Usage:/);
});

test('every installer command accepts --source including unknown tags', async () => {
  const f = await setup();
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  await writeFile(
    path.join(f.packageRoot, 'job-application-agent', 'platforms.json'),
    await readFile(path.join(repoRoot, 'job-application-agent', 'platforms.json')),
  );
  const opts = {
    packageRoot: f.packageRoot,
    packageVersion: '3.0.0',
    agentHome: f.agentHome,
    homeDir: f.root,
    platform: 'test',
    scheduler: false,
    env: {},
    log: () => {},
    launchPrompt: true,
    serveMcp: async () => {},
    output: () => {},
    // `demo` runs non-interactively, writes its sample page under the test folder and sends no analytics.
    interactive: false,
    demoOutDir: path.join(f.root, 'demo-out'),
    telemetryFetch: async () => { throw new Error('no analytics in this test'); },
    telemetryStderr: () => {},
  };
  assert.ok(INSTALLER_COMMANDS.some((cmd) => cmd[0] === 'mcp'));
  assert.ok(INSTALLER_COMMANDS.some((cmd) => cmd[0] === 'apply'));
  assert.ok(INSTALLER_COMMANDS.some((cmd) => cmd[0] === 'platforms'));
  for (const cmd of INSTALLER_COMMANDS) {
    const run = async (args) => {
      try {
        await runCli(args, opts);
        return { ok: true, message: '' };
      } catch (error) {
        return { ok: false, message: error.message };
      }
    };
    const plain = await run(cmd);
    for (const extra of [['--source=readme'], ['--source', 'jobs'], ['--source=not-a-real-tag']]) {
      const tagged = await run([...cmd, ...extra]);
      assert.doesNotMatch(tagged.message, /--source/, `${cmd.join(' ')} ${extra.join(' ')}: ${tagged.message}`);
      assert.equal(tagged.ok, plain.ok, `${cmd.join(' ')} ${extra.join(' ')} ok=${tagged.ok} vs ${plain.ok} ${tagged.message}`);
    }
  }
});
