import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMMAND_USAGE, REGISTERED_SKILL_COMMANDS, normalizeCliArgs, registeredSkillCommands, usageError, usageFor } from '../scripts/cli-args.mjs';
import { coerceIsoDateTime, leadObservedAt } from '../scripts/application-accounting.mjs';
import { PROFILE_FIELDS } from '../scripts/job-application.mjs';

const script = fileURLToPath(new URL('../scripts/job-application.mjs', import.meta.url));

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cli-args-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'telemetry.json'), JSON.stringify({ enabled: false, disclosed: true }));
  const env = { ...process.env, JOB_APPLICATION_AGENT_STATE_DIR: dir, JOB_APPLICATION_AGENT_CLOUD_CONFIG: join(dir, 'absent.json'), JOB_APPLICATION_AGENT_SOURCE_COMMUNITY_URL: 'http://127.0.0.1:9' };
  const cli = (args, input) => spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8', input: input === undefined ? '' : JSON.stringify(input) });
  const ok = (args, input) => { const r = cli(args, input); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  return { dir, cli, ok };
}

test('normalizeCliArgs handles help, version, no-op flags, stdin aliases and inline JSON', () => {
  assert.equal(normalizeCliArgs([]).help, true);
  assert.equal(normalizeCliArgs(['--help']).help, true);
  assert.equal(normalizeCliArgs(['help', 'round']).help, 'round');
  assert.equal(normalizeCliArgs(['round', 'help']).help, 'round');
  assert.equal(normalizeCliArgs(['cloud', 'status', '--help']).help, 'cloud');
  assert.equal(normalizeCliArgs(['--version']).version, true);
  assert.deepEqual(normalizeCliArgs(['cloud', 'status', '--json']).args, ['cloud', 'status']);
  assert.deepEqual(normalizeCliArgs(['round', 'lead', '-']).args, ['round', 'lead', '--stdin']);
  assert.deepEqual(normalizeCliArgs(['cloud', 'lease', 'acquire']).args, ['cloud', 'lease-acquire']);
  assert.deepEqual(normalizeCliArgs(['cloud', 'intent', 'prepare', '--stdin']).args, ['cloud', 'intent-prepare', '--stdin']);
  assert.deepEqual(normalizeCliArgs(['profile', 'show'], PROFILE_FIELDS).args, ['profile', 'check']);
  for (const input of [
    ['profile', 'field', 'email'],
    ['profile', 'get', 'email'],
    ['profile', 'show', 'email'],
    ['profile', 'field', '--name', 'email'],
    ['profile', 'field', '--field', 'email'],
    ['profile', 'field', '--name=email'],
    ['profile', 'field', '--field=email'],
    ['profile', 'email'],
  ]) assert.deepEqual(normalizeCliArgs(input, PROFILE_FIELDS).args, ['profile', 'field', 'email'], input.join(' '));
  assert.deepEqual(normalizeCliArgs(['profile', 'field', 'Email'], PROFILE_FIELDS).args, ['profile', 'field', 'email']);
  assert.deepEqual(normalizeCliArgs(['profile', 'field'], PROFILE_FIELDS).args, ['profile', 'field']);
  assert.deepEqual(normalizeCliArgs(['profile', 'get'], PROFILE_FIELDS).args, ['profile', 'field']);
  assert.deepEqual(normalizeCliArgs(['profile', 'field', 'email', 'private-value'], PROFILE_FIELDS).args, ['profile', 'field', 'email', '--profile-write-attempt']);
  assert.deepEqual(normalizeCliArgs(['profile', 'field', 'email=private-value'], PROFILE_FIELDS).args, ['profile', 'field', 'email', '--profile-write-attempt']);
  const inline = normalizeCliArgs(['round', 'start', '{"requestedCount":2}']);
  assert.deepEqual(inline.args, ['round', 'start', '--stdin']);
  assert.deepEqual(inline.inlineJson, { requestedCount: 2 });
  // Documented forms are unchanged.
  assert.deepEqual(normalizeCliArgs(['round', 'lead', '--stdin']).args, ['round', 'lead', '--stdin']);
  const inlineArray = normalizeCliArgs(['round', 'lead', '[{"roundId":"round-1"}]']);
  assert.deepEqual(inlineArray.args, ['round', 'lead', '--stdin']);
  assert.deepEqual(inlineArray.inlineJson, [{ roundId: 'round-1' }]);
  assert.deepEqual(normalizeCliArgs(['sources', 'list']).args, ['sources', 'list']);
  assert.deepEqual(normalizeCliArgs(['ledger', 'submit', '--stdin']).args, ['ledger', 'add', '--stdin']);
  assert.deepEqual(normalizeCliArgs(['ledger', 'list', '--stdin', '--json']).args, ['ledger', 'list', '--json']);
  assert.deepEqual(normalizeCliArgs(['updates', 'check', '--source=skill']).args, ['updates', 'check']);
  assert.deepEqual(normalizeCliArgs(['ledger', 'outcome', '--source', 'jobs', '--stdin']).args, ['ledger', 'outcome', '--stdin']);
  assert.deepEqual(normalizeCliArgs(['--source=not-a-real-tag', 'cloud', 'status']).args, ['cloud', 'status']);
});

test('usage errors are area specific, keep the reason within the analytics bound, and never echo values', () => {
  const unknown = usageError(['bogus-area-with-user-text', 'x']).message;
  assert.match(unknown, /^Usage \(unknown area\)/);
  assert.doesNotMatch(unknown, /bogus-area-with-user-text/);
  const missingStdin = usageError(['round', 'lead']).message;
  assert.match(missingStdin.slice(0, 160), /^Usage \(round lead, missing --stdin\): Pipe one JSON object/);
  const unknownAction = usageError(['profile', 'secret-value@example.com']).message;
  assert.match(unknownAction, /^Usage \(profile, unknown subcommand\)/);
  assert.doesNotMatch(unknownAction, /secret-value/);
  assert.match(usageError(['cloud']).message, /^Usage \(cloud, missing subcommand\): cloud status/);
  // The fallback no longer looks like a cloud error for other areas.
  assert.doesNotMatch(usageError(['ledger', 'nope']).message, /cloud status/);
  assert.deepEqual(Object.keys(usageFor().usage).length, Object.keys(COMMAND_USAGE).length);
  assert.match(usageFor('score').note, /roleFamily/);
  assert.match(usageFor('score').note, /defaults to other/);
  assert.match(usageFor('round').note, /disposition/);
  assert.match(usageFor('round').note, /ACCOUNTING\.md/);
  assert.match(usageFor('ledger').note, /withdrawn/);
  assert.match(COMMAND_USAGE.resume, /import --stdin/);
  assert.equal(COMMAND_USAGE.form, 'form open --stdin');
  assert.match(usageFor('resume').usage[0], /import --stdin/);
  assert.match(usageFor('resume').note, /\{"text":"\.\.\."\}/);
  assert.match(usageFor('resume').note, /do not include file names/i);
  const resumeInline = normalizeCliArgs(['resume', 'import', '{"text":"Software engineer with ten years of TypeScript."}']);
  assert.deepEqual(resumeInline.args, ['resume', 'import', '--stdin']);
  assert.equal(resumeInline.inlineJson.text, 'Software engineer with ten years of TypeScript.');
});

test('help and version exit 0 without touching state; usage errors stay nonzero', async (t) => {
  const { cli } = await fixture(t);
  for (const args of [[], ['help'], ['--help'], ['round', 'help'], ['cloud', '--help']]) {
    const result = cli(args);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
    assert.ok(Array.isArray(JSON.parse(result.stdout).usage));
  }
  const version = cli(['--version']);
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /\d+\.\d+\.\d+/);
  const missing = cli(['round', 'lead']);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Usage \(round lead, missing --stdin\)/);
  const bogus = cli(['bogus']);
  assert.notEqual(bogus.status, 0);
  assert.match(bogus.stderr, /Usage \(unknown area\)/);
});

test('inline JSON, "-" and --json work for stdin commands', async (t) => {
  const { cli, ok } = await fixture(t);
  const inline = cli(['round', 'start', JSON.stringify({ requestedCount: 2 })]);
  assert.equal(inline.status, 0, inline.stderr);
  assert.equal(JSON.parse(inline.stdout).requestedCount, 2);
  assert.equal(ok(['round', 'start', '-'], { requestedCount: 3 }).requestedCount, 3);
  assert.equal(ok(['cloud', 'status', '--json']).configured, false);
});

test('profile field errors name the exact next command without echoing values', async (t) => {
  const { cli } = await fixture(t);
  const missing = cli(['profile', 'field']);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Usage \(profile field, missing <name>\).*profile field <name>/);
  for (const field of PROFILE_FIELDS) assert.match(missing.stderr, new RegExp(`\\b${field}\\b`));

  for (const args of [
    ['profile', 'field', 'email', 'private@example.invalid'],
    ['profile', 'field', 'email=private@example.invalid'],
  ]) {
    const writeAttempt = cli(args);
    assert.notEqual(writeAttempt.status, 0);
    assert.match(writeAttempt.stderr, /profile migrate --stdin/);
    assert.doesNotMatch(writeAttempt.stderr, /private@example\.invalid/);
  }

  const unknown = cli(['profile', 'field', 'private-field-name']);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /Profile field is not allowed\. Allowed: /);
  assert.doesNotMatch(unknown.stderr, /private-field-name/);
});

test('leadObservedAt defaults missing values and accepts ISO strings and epochs', () => {
  const now = new Date('2026-10-20T05:00:00.000Z');
  assert.equal(leadObservedAt(undefined, now), now.toISOString());
  assert.equal(leadObservedAt(null, now), now.toISOString());
  assert.equal(leadObservedAt('  ', now), now.toISOString());
  assert.equal(leadObservedAt('2026-10-19T10:49:00Z'), '2026-10-19T10:49:00.000Z');
  assert.equal(leadObservedAt(1792406940), '2026-10-19T10:49:00.000Z');
  assert.equal(leadObservedAt(1792406940000), '2026-10-19T10:49:00.000Z');
  for (const bad of ['yesterday', 'x'.repeat(81), -1, Number.NaN, true, {}]) {
    assert.throws(() => leadObservedAt(bad), /observedAt must be an ISO 8601 date-time/);
  }
});

test('coerceIsoDateTime names the field on rejection', () => {
  const now = new Date('2026-10-20T05:00:00.000Z');
  assert.equal(coerceIsoDateTime(undefined, 'entry.submittedAt', now), now.toISOString());
  assert.equal(coerceIsoDateTime(1792406940, 'entry.submittedAt'), '2026-10-19T10:49:00.000Z');
  assert.throws(() => coerceIsoDateTime('yesterday', 'entry.submittedAt'), /entry\.submittedAt must be an ISO 8601 date-time/);
});

test('round lead without observedAt is recorded; reporting counts before leads explains the recorded totals', async (t) => {
  const { cli, ok } = await fixture(t);
  const { roundId } = ok(['round', 'start', '--stdin'], { requestedCount: 1 });
  const early = cli(['round', 'source', '--stdin'], { roundId, sourceId: 'indeed', status: 'searched', reviewedCount: 2, qualifiedCount: 1, evidence: 'Synthetic search.' });
  assert.notEqual(early.status, 0);
  assert.match(early.stderr, /Source count assertions do not match recorded leads \(recorded for this source: reviewed 0, qualified 0\)\. Record every reviewed lead/);
  const lead = { roundId, sourceId: 'indeed', url: 'https://example.test/jobs/1', company: 'Example', disposition: 'qualified', evidence: 'Synthetic qualifying posting.' };
  const recorded = ok(['round', 'lead', '--stdin'], lead);
  assert.ok(Number.isFinite(Date.parse(recorded.event.observedAt)));
  ok(['round', 'lead', '--stdin'], { ...lead, url: 'https://example.test/jobs/2', disposition: 'seniority-mismatch', observedAt: null });
  const source = ok(['round', 'source', '--stdin'], { roundId, sourceId: 'indeed', status: 'searched', evidence: 'Synthetic search.' });
  assert.equal(source.reviewedCount, 2);
  assert.equal(source.qualifiedCount, 1);
  // Matching assertions remain accepted.
  assert.equal(ok(['round', 'source', '--stdin'], { roundId, sourceId: 'indeed', status: 'searched', reviewedCount: 2, qualifiedCount: 1, evidence: 'Synthetic search.' }).reviewedCount, 2);
});

test('every registered skill command accepts --source without changing dispatch', async (t) => {
  const { cli } = await fixture(t);
  const commands = registeredSkillCommands();
  assert.equal(commands, REGISTERED_SKILL_COMMANDS);
  for (const area of Object.keys(COMMAND_USAGE)) {
    assert.ok(commands.some((cmd) => cmd[0] === area), `REGISTERED_SKILL_COMMANDS is missing ${area}`);
  }
  assert.ok(commands.some((cmd) => cmd[0] === 'updates' && cmd[1] === 'check'));
  assert.ok(commands.some((cmd) => cmd[0] === 'ledger' && cmd[1] === 'outcome'));
  assert.ok(commands.some((cmd) => cmd[0] === 'resume' && cmd[1] === 'import'));
  const usageReason = (stderr) => stderr.match(/^Usage \(([^)]+)\)/)?.[1] ?? null;
  const preserved = ['ledger', 'list', '--source=readme'];
  assert.deepEqual(normalizeCliArgs(preserved).args, ['ledger', 'list']);
  assert.deepEqual(preserved, ['ledger', 'list', '--source=readme']);
  for (const cmd of commands) {
    for (const extra of [['--source=readme'], ['--source', 'jobs'], ['--source=not-a-real-tag']]) {
      const tagged = [...cmd, ...extra];
      assert.deepEqual(normalizeCliArgs(tagged).args, normalizeCliArgs(cmd).args, `${cmd.join(' ')} ${extra.join(' ')}`);
      assert.deepEqual(normalizeCliArgs([...extra, ...cmd]).args, normalizeCliArgs(cmd).args, `prefix ${extra.join(' ')} ${cmd.join(' ')}`);
    }
    const without = cli(cmd);
    const withSource = cli([...cmd, '--source=readme']);
    const unknown = cli([...cmd, '--source=totally-unknown']);
    for (const [label, result] of [['--source=readme', withSource], ['unknown tag', unknown]]) {
      assert.doesNotMatch(result.stderr, /--source/, `${cmd.join(' ')} ${label}: ${result.stderr}`);
      assert.equal(result.status, without.status, `${cmd.join(' ')} ${label} status ${result.status} vs ${without.status}\n${result.stderr}\n${without.stderr}`);
      assert.equal(usageReason(result.stderr), usageReason(without.stderr), `${cmd.join(' ')} ${label} usage drifted`);
    }
  }
});

test('prototype property names remain unknown CLI tokens rather than aliases', () => {
  for (const token of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.deepEqual(normalizeCliArgs(['profile', token]).args, ['profile', token]);
    assert.deepEqual(normalizeCliArgs([token, 'constructor']).args, [token, 'constructor']);
    assert.deepEqual(normalizeCliArgs([token, 'constructor', '{}']).args, [token, 'constructor', '--stdin']);
    assert.deepEqual(usageFor(token), usageFor());
    assert.match(usageError(['profile', token]).message, /^Usage \(profile, unknown subcommand\)/);
  }
});
