import { chmod, cp, lstat, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { classifyPackageRoot, publicInstallOrigin, VENDOR_SKILL_DIRS } from '../../job-application-agent/scripts/install-source.mjs';
import { FIRST_JOB_PROMPTED_VERSION } from '../../job-application-agent/scripts/managed-runtime.mjs';
import { installScheduler, removeScheduler } from './scheduler.mjs';

export const CONFIG_FILENAME = 'install.json';
export const SKILL_NAME = 'job-application-agent';
export { VENDOR_SKILL_DIRS };

export function resolveAgentHome(homeDir = os.homedir()) {
  return process.env.JOB_APPLICATION_AGENT_HOME || path.join(homeDir, '.agents');
}

export function resolveLegacyCodexHome(homeDir = os.homedir()) {
  return process.env.CODEX_HOME || path.join(homeDir, '.codex');
}

function pathsFor(agentHome) {
  const managerDir = path.join(agentHome, SKILL_NAME);
  return {
    agentHome,
    managerDir,
    configPath: path.join(managerDir, CONFIG_FILENAME),
    target: path.join(agentHome, 'skills', SKILL_NAME),
    previous: path.join(managerDir, 'previous'),
  };
}

/** The installed skill CLI, for commands printed where the working directory is unknown. */
export async function installedSkillCli(agentHome) {
  const script = path.join(pathsFor(agentHome).target, 'scripts', 'job-application.mjs');
  return await exists(script) ? script : null;
}

async function exists(filePath) {
  try { await lstat(filePath); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function isDirectory(filePath) {
  try { return (await lstat(filePath)).isDirectory(); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function packagedCapabilities(source) {
  try {
    const value = JSON.parse(await readFile(path.join(source, 'capabilities.json'), 'utf8'));
    return Array.isArray(value.capabilities) ? value.capabilities.filter((item) => typeof item === 'string') : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error('Invalid packaged skill: capabilities.json is malformed.');
  }
}

async function validatePackagedSkill(source, requiredCapabilities = []) {
  const skillFile = path.join(source, 'SKILL.md');
  const content = await readFile(skillFile, 'utf8').catch(() => '');
  if (!content.trim()) throw new Error('Invalid packaged skill: SKILL.md is missing or empty.');
  await stat(path.join(source, 'scripts', 'job-application.mjs')).catch(() => { throw new Error('Invalid packaged skill: application CLI is missing.'); });
  const capabilities = await packagedCapabilities(source);
  for (const required of requiredCapabilities) {
    if (!capabilities.includes(required)) throw new Error(`Invalid packaged skill: required capability ${required} is missing.`);
  }
  return capabilities;
}

async function writeConfig(configPath, config) {
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await chmod(configPath, 0o600);
}

async function readConfigFile(configPath) {
  try {
    return JSON.parse(await readFile(configPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function migrateLegacyCodexInstall({
  homeDir = os.homedir(),
  agentHome = resolveAgentHome(homeDir),
  legacyHome = resolveLegacyCodexHome(homeDir),
} = {}) {
  const paths = pathsFor(agentHome);
  const legacy = pathsFor(legacyHome);
  if (path.resolve(paths.agentHome) === path.resolve(legacy.agentHome)) return { migratedSkill: false, migratedConfig: false };

  let migratedSkill = false;
  let migratedConfig = false;
  if (!(await exists(paths.target)) && await exists(legacy.target)) {
    await mkdir(path.dirname(paths.target), { recursive: true });
    await cp(legacy.target, paths.target, { recursive: true });
    migratedSkill = true;
  }
  if (!(await exists(paths.configPath)) && await exists(legacy.configPath)) {
    await mkdir(paths.managerDir, { recursive: true });
    await cp(legacy.configPath, paths.configPath);
    migratedConfig = true;
  }
  return { migratedSkill, migratedConfig };
}

export async function syncVendorSkillCopies({ homeDir = os.homedir(), sourceSkillDir }) {
  const copied = [];
  const canonical = path.resolve(sourceSkillDir);
  for (const relative of VENDOR_SKILL_DIRS) {
    const skillsDir = path.join(homeDir, ...relative.split('/'));
    if (!(await isDirectory(skillsDir))) continue;
    const dest = path.join(skillsDir, SKILL_NAME);
    if (path.resolve(dest) === canonical) continue;
    await rm(dest, { recursive: true, force: true });
    await cp(sourceSkillDir, dest, { recursive: true, force: true });
    copied.push(dest);
  }
  return copied;
}

export async function readInstallStatus({
  homeDir = os.homedir(),
  agentHome,
  codexHome,
} = {}) {
  const home = agentHome || codexHome || resolveAgentHome(homeDir);
  const current = await readConfigFile(pathsFor(home).configPath);
  if (current) return current;
  const legacyHome = resolveLegacyCodexHome(homeDir);
  if (path.resolve(legacyHome) !== path.resolve(home)) {
    const legacy = await readConfigFile(pathsFor(legacyHome).configPath);
    if (legacy) return legacy;
  }
  return { installed: false, automaticUpdates: false };
}

function defaultCommand(agentHome, platform = process.platform) {
  return path.join(agentHome, SKILL_NAME, platform === 'win32' ? 'update.cmd' : 'update');
}

export async function installSkill({
  packageRoot,
  packageVersion,
  homeDir = os.homedir(),
  agentHome,
  codexHome,
  legacyHome,
  platform = process.platform,
  scheduler = true,
  command,
  argv = process.argv,
} = {}) {
  const home = agentHome || codexHome || resolveAgentHome(homeDir);
  const paths = pathsFor(home);
  const source = path.join(packageRoot, SKILL_NAME);
  await migrateLegacyCodexInstall({ homeDir, agentHome: home, legacyHome: legacyHome || resolveLegacyCodexHome(homeDir) });
  const prior = await readInstallStatus({ homeDir, agentHome: home });
  const capabilities = await validatePackagedSkill(source, prior.requiredCapabilities ?? []);
  await mkdir(path.dirname(paths.target), { recursive: true });
  await mkdir(paths.managerDir, { recursive: true });
  const staging = path.join(paths.managerDir, `staging-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await cp(source, staging, { recursive: true, force: true });
  if (capabilities.includes('outreach-tracking-v1')) {
    const require = createRequire(import.meta.url);
    const runtime = path.join(staging, 'scripts', 'runtime');
    await mkdir(runtime, { recursive: true });
    await cp(require.resolve('sql.js/dist/sql-asm.js'), path.join(runtime, 'sql-asm.cjs'));
    await cp(require.resolve('sql.js/LICENSE'), path.join(runtime, 'sql.js-LICENSE'));
  }
  await validatePackagedSkill(staging, prior.requiredCapabilities ?? []);

  const hadTarget = await exists(paths.target);
  if (hadTarget) {
    await rm(paths.previous, { recursive: true, force: true });
    await rename(paths.target, paths.previous);
  }
  try {
    await rename(staging, paths.target);
  } catch (error) {
    if (hadTarget && await exists(paths.previous) && !(await exists(paths.target))) await rename(paths.previous, paths.target);
    await rm(staging, { recursive: true, force: true });
    throw error;
  }

  let installOrigin = { installSource: 'unknown' };
  try {
    installOrigin = publicInstallOrigin(await classifyPackageRoot(packageRoot, { packageVersion, argv }));
    if (!installOrigin.installSource) installOrigin = { installSource: 'unknown' };
  } catch {
    installOrigin = { installSource: 'unknown' };
  }
  const config = {
    installed: true,
    installedVersion: packageVersion,
    installSource: installOrigin.installSource,
    ...(installOrigin.installCache ? { installCache: installOrigin.installCache } : {}),
    // New installs are notify-only: automatic installation is an explicit opt-in
    // (`updates enable`). Existing installs keep whatever they already had.
    automaticUpdates: prior.installed ? prior.automaticUpdates === true : false,
    ...(prior.autoUpdateNoticeShown ? { autoUpdateNoticeShown: true } : {}),
    installedAt: prior.installedAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    capabilities,
    ...(prior.requiredCapabilities ? { requiredCapabilities: prior.requiredCapabilities } : {}),
    ...(typeof prior[FIRST_JOB_PROMPTED_VERSION] === 'string' ? { [FIRST_JOB_PROMPTED_VERSION]: prior[FIRST_JOB_PROMPTED_VERSION] } : {}),
  };
  await writeConfig(paths.configPath, config);
  await syncVendorSkillCopies({ homeDir, sourceSkillDir: paths.target });
  const updateCommand = command || defaultCommand(home, platform);
  if (scheduler && config.automaticUpdates) await installScheduler({ platform, homeDir, agentHome: home, command: updateCommand });
  return config;
}

export const updateSkill = installSkill;

export const AUTO_UPDATE_NOTICE = [
  'Automatic updates are ON for this installation: a background job installs new versions of job-application-agent from npm at login and hourly.',
  'New installs now default to update notifications only (nothing is installed without you asking).',
  'To keep automatic updates, do nothing. To switch to notifications only, run: npx job-application-agent@latest updates disable',
].join('\n');

/**
 * One-time notice for installs that still have automatic updates enabled.
 * Returns the notice text the first time (and records that it was shown), otherwise null.
 * Never changes automaticUpdates or the scheduled job.
 */
export async function consumeAutoUpdateNotice({ homeDir = os.homedir(), agentHome, codexHome } = {}) {
  const home = agentHome || codexHome || resolveAgentHome(homeDir);
  const paths = pathsFor(home);
  const current = await readConfigFile(paths.configPath);
  if (!current?.installed || current.automaticUpdates !== true || current.autoUpdateNoticeShown === true) return null;
  await writeConfig(paths.configPath, { ...current, autoUpdateNoticeShown: true });
  return AUTO_UPDATE_NOTICE;
}

export async function setAutomaticUpdates(enabled, {
  homeDir = os.homedir(),
  agentHome,
  codexHome,
  platform = process.platform,
  scheduler = true,
  command,
} = {}) {
  const home = agentHome || codexHome || resolveAgentHome(homeDir);
  await migrateLegacyCodexInstall({ homeDir, agentHome: home });
  const paths = pathsFor(home);
  const current = await readInstallStatus({ homeDir, agentHome: home });
  if (!current.installed) throw new Error('The skill is not installed.');
  const next = { ...current, automaticUpdates: enabled, autoUpdateNoticeShown: true, updatedAt: new Date().toISOString() };
  await writeConfig(paths.configPath, next);
  if (scheduler) {
    const updateCommand = command || defaultCommand(home, platform);
    if (enabled) await installScheduler({ platform, homeDir, agentHome: home, command: updateCommand });
    else await removeScheduler({ platform, homeDir, agentHome: home });
  }
  return next;
}
