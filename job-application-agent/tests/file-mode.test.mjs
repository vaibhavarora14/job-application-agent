// #339: owner-only chmod is best effort on win32 only; POSIX still fails closed.
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { restrictMode, WIN32_IGNORED_CHMOD_CODES } from '../scripts/file-mode.mjs';
import { createSecretStore } from '../scripts/secret-store.mjs';

const failWith = (code) => async () => { throw Object.assign(new Error(`${code}: operation not permitted, chmod 'C:\\Users\\x\\AppData\\Roaming\\job-application-agent\\profile.dat'`), { code }); };

test('win32: EPERM and similar chmod failures are ignored and reported as not applied', async () => {
  for (const code of WIN32_IGNORED_CHMOD_CODES) {
    assert.equal(await restrictMode('C:\\state\\file.json', 0o600, { platform: 'win32', chmodImpl: failWith(code) }), false, code);
  }
});

test('win32: unexpected chmod errors still throw', async () => {
  await assert.rejects(restrictMode('C:\\state\\missing.json', 0o600, { platform: 'win32', chmodImpl: failWith('ENOENT') }), /ENOENT/);
});

test('macOS and Linux: chmod failures still fail closed', async () => {
  for (const platform of ['linux', 'darwin']) {
    await assert.rejects(restrictMode('/state/file.json', 0o600, { platform, chmodImpl: failWith('EPERM') }), /EPERM/, platform);
  }
});

test('a successful chmod applies the owner-only mode', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'file-mode-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'state.json');
  await writeFile(file, '{}', { mode: 0o644 });
  assert.equal(await restrictMode(file, 0o600), true);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('win32 Credential Manager read failure stays authentication_required with one next step and no retry loop', () => {
  const store = createSecretStore({
    platform: 'win32',
    stateDir: join(tmpdir(), 'unused'),
    execFileSync: () => { throw Object.assign(new Error('exit 1'), { stderr: 'Windows profile storage failed: credential-read (win32 5).\n' }); },
  });
  assert.throws(() => store.readProfile(), (error) => {
    assert.equal(error.telemetryErrorCode, 'authentication_required');
    assert.match(error.message, /credential-read, win32 5\)/);
    assert.match(error.message, /Do not retry the same command in this shell/);
    assert.match(error.message, /then run profile check/);
    assert.match(error.message, /no profile data was logged/i);
    return true;
  });
});
