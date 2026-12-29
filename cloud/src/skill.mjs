import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { scoreJob, validateLedgerEntry, validateProfile, profileStatus } from '../../job-application-agent/scripts/job-application.mjs';
import { createSecretStore, resolveStateDir } from '../../job-application-agent/scripts/secret-store.mjs';
import { nowIso, openDb } from './db.mjs';
import { SKILL_CLI, ensureDataDirs, skillStateDir } from './paths.mjs';

export { scoreJob, validateLedgerEntry, validateProfile, profileStatus };

export function extrasFromBody(body = {}) {
  return {
    motivationBlurb: body.motivationBlurb ?? body.motivation_blurb ?? '',
    howHeard: body.howHeard ?? body.how_heard ?? 'company careers page',
    authorizedWithoutSponsorship: body.authorizedWithoutSponsorship ?? body.authorized_without_sponsorship ?? 'unclear',
    needsSponsorship: body.needsSponsorship ?? body.needs_sponsorship ?? 'unclear',
    willingToRelocate: body.willingToRelocate ?? body.willing_to_relocate ?? 'unclear',
  };
}

function hasExplicit(body, camel, snake) {
  return body?.[camel] != null || body?.[snake] != null;
}

function yesNoConsensus(values) {
  const votes = values.map((value) => {
    const text = String(value || '').trim().toLowerCase();
    if (!text) return null;
    if (/^no\b/.test(text) && !/\byes\b/.test(text)) return 'no';
    if (/\byes\b/.test(text) || /\bwilling\b/.test(text) || /\bopen to\b/.test(text)) return 'yes';
    return null;
  }).filter(Boolean);
  if (!votes.length) return null;
  return votes.every((vote) => vote === votes[0]) ? votes[0] : null;
}

export function inferExtrasFromApplications(stateDir) {
  const file = join(stateDir, 'applications.ndjson');
  if (!stateDir || !existsSync(file)) return {};
  const relocate = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const answers = row.answers && typeof row.answers === 'object' ? row.answers : {};
    for (const [key, value] of Object.entries(answers)) {
      if (/relocat/i.test(key)) relocate.push(value);
    }
  }
  const extras = {};
  const willingToRelocate = yesNoConsensus(relocate);
  if (willingToRelocate) extras.willingToRelocate = willingToRelocate;
  return extras;
}

export function extrasFromSkillState(profile = {}, stateDir = null) {
  const fromProfile = extrasFromBody(profile);
  const inferred = inferExtrasFromApplications(stateDir);
  return {
    motivationBlurb: fromProfile.motivationBlurb,
    howHeard: hasExplicit(profile, 'howHeard', 'how_heard') ? fromProfile.howHeard : (inferred.howHeard || fromProfile.howHeard),
    authorizedWithoutSponsorship: hasExplicit(profile, 'authorizedWithoutSponsorship', 'authorized_without_sponsorship')
      ? fromProfile.authorizedWithoutSponsorship
      : (inferred.authorizedWithoutSponsorship || fromProfile.authorizedWithoutSponsorship),
    needsSponsorship: hasExplicit(profile, 'needsSponsorship', 'needs_sponsorship')
      ? fromProfile.needsSponsorship
      : (inferred.needsSponsorship || fromProfile.needsSponsorship),
    willingToRelocate: hasExplicit(profile, 'willingToRelocate', 'willing_to_relocate')
      ? fromProfile.willingToRelocate
      : (inferred.willingToRelocate || fromProfile.willingToRelocate),
  };
}

export function saveProfile(profileInput, extras = {}, resumePath = null, env = process.env) {
  const profile = validateProfile(profileInput);
  const db = openDb(env);
  db.prepare(`INSERT INTO profile (id, json, motivation_blurb, how_heard, authorized_without_sponsorship, needs_sponsorship, willing_to_relocate, resume_path, updated_at)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      json = excluded.json,
      motivation_blurb = excluded.motivation_blurb,
      how_heard = excluded.how_heard,
      authorized_without_sponsorship = excluded.authorized_without_sponsorship,
      needs_sponsorship = excluded.needs_sponsorship,
      willing_to_relocate = excluded.willing_to_relocate,
      resume_path = COALESCE(excluded.resume_path, profile.resume_path),
      updated_at = excluded.updated_at`)
    .run(
      JSON.stringify(profile),
      extras.motivationBlurb ?? '',
      extras.howHeard ?? '',
      extras.authorizedWithoutSponsorship ?? 'unclear',
      extras.needsSponsorship ?? 'unclear',
      extras.willingToRelocate ?? 'unclear',
      resumePath,
      nowIso(),
    );
  return getProfile(env);
}

export function getProfile(env = process.env) {
  const row = openDb(env).prepare('SELECT * FROM profile WHERE id = 1').get();
  if (!row) return { configured: false, missing: ['profile'], profile: null, extras: {} };
  const profile = JSON.parse(row.json);
  const status = profileStatus(profile);
  return {
    ...status,
    profile,
    extras: {
      motivationBlurb: row.motivation_blurb,
      howHeard: row.how_heard,
      authorizedWithoutSponsorship: row.authorized_without_sponsorship,
      needsSponsorship: row.needs_sponsorship,
      willingToRelocate: row.willing_to_relocate,
    },
    resumePath: row.resume_path,
  };
}

export async function storeResume(sourcePath, env = process.env) {
  ensureDataDirs(env);
  const dest = join(skillStateDir(env), 'resume.pdf');
  await mkdir(skillStateDir(env), { recursive: true, mode: 0o700 });
  await copyFile(sourcePath, dest);
  const db = openDb(env);
  db.prepare('UPDATE profile SET resume_path = ?, updated_at = ? WHERE id = 1').run(dest, nowIso());
  try {
    await runSkill(['resume', 'import', dest], null, env);
  } catch {
    // Headless boxes may lack a keyring; the copied PDF is enough for Playwright.
  }
  return dest;
}

export function hostSkillEnv(env = process.env) {
  const host = { ...env };
  if (env.CLOUD_HOST_SKILL_STATE_DIR) {
    // Test seam: never read the operator Keychain/profile. isolatedEnv points this at an empty temp dir.
    host.JOB_APPLICATION_AGENT_STATE_DIR = env.CLOUD_HOST_SKILL_STATE_DIR;
  } else {
    delete host.JOB_APPLICATION_AGENT_STATE_DIR;
  }
  delete host.CLOUD_DATA_DIR;
  delete host.CLOUD_DB_PATH;
  return host;
}

function readHostSkillProfile(host) {
  if (host.CLOUD_HOST_SKILL_STATE_DIR) {
    const file = join(host.CLOUD_HOST_SKILL_STATE_DIR, 'profile.json');
    if (!existsSync(file)) {
      throw new Error('The stored profile is missing or unreadable. Run profile set again.');
    }
    return readFileSync(file, 'utf8');
  }
  return createSecretStore({ env: host }).readProfile();
}

export async function importLocalCandidate({
  profile,
  resumePath = null,
  extras = {},
  env = process.env,
} = {}) {
  if (!profile) throw new Error('No profile to import.');
  const saved = saveProfile(profile, extrasFromBody({ ...profile, ...extras }), null, env);
  let copiedResume = null;
  if (resumePath && existsSync(resumePath)) copiedResume = await storeResume(resumePath, env);
  return { ...saved, resumePath: copiedResume || saved.resumePath, imported: true };
}

export async function importFromLocalSkill(env = process.env, {
  readProfile = null,
  resumePath = null,
} = {}) {
  const host = hostSkillEnv(env);
  let profile;
  try {
    const raw = readProfile
      ? readProfile()
      : readHostSkillProfile(host);
    profile = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (error) {
    throw new Error(`Could not read the laptop skill profile. ${error.message}`);
  }
  const hostDir = resolveStateDir({ env: host });
  const resume = resumePath || join(hostDir, 'resume.pdf');
  const imported = await importLocalCandidate({
    profile,
    extras: extrasFromSkillState(profile, hostDir),
    resumePath: existsSync(resume) ? resume : null,
    env,
  });
  const autonomy = join(hostDir, 'autonomy.json');
  if (existsSync(autonomy)) {
    ensureDataDirs(env);
    await mkdir(skillStateDir(env), { recursive: true, mode: 0o700 });
    await copyFile(autonomy, join(skillStateDir(env), 'autonomy.json'));
  }
  return imported;
}

export async function runSkill(args, stdinObject = null, env = process.env) {
  ensureDataDirs(env);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SKILL_CLI, ...args], {
      env: { ...env, JOB_APPLICATION_AGENT_STATE_DIR: skillStateDir(env) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || stdout.trim() || `skill exited ${code}`));
        return;
      }
      try { resolve(JSON.parse(stdout)); }
      catch { resolve(stdout.trim() ? { raw: stdout.trim() } : {}); }
    });
    if (stdinObject != null) child.stdin.end(`${JSON.stringify(stdinObject)}\n`);
    else child.stdin.end();
  });
}

export async function ledgerCheck(candidate, env = process.env) {
  try {
    return await runSkill(['ledger', 'check', '--stdin'], candidate, env);
  } catch {
    const db = openDb(env);
    const dup = db.prepare(`SELECT id, status FROM applications WHERE url = ? OR id = ? LIMIT 1`)
      .get(candidate.url, candidate.id);
    return {
      duplicate: Boolean(dup),
      source: 'cloud-db',
      existing: dup ?? null,
    };
  }
}

export async function ledgerAdd(entry, env = process.env) {
  const validated = validateLedgerEntry(entry);
  try {
    return await runSkill(['ledger', 'add', '--stdin'], validated, env);
  } catch (error) {
    return { stored: 'cloud-only', warning: error.message, id: validated.id };
  }
}
