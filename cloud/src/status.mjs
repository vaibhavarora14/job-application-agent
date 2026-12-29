import { homePiles } from './attention.mjs';
import { providerStatus } from './llm.mjs';
import { queuedCounts } from './queue.mjs';
import { listRounds } from './round.mjs';
import { getProfile } from './skill.mjs';

function publicProfile(stored) {
  const p = stored.profile || {};
  return {
    configured: stored.configured,
    missing: stored.missing,
    resumePath: Boolean(stored.resumePath),
    submissionMode: p.submissionMode || null,
    extras: stored.extras || {},
    name: p.name || '',
    email: p.email || '',
    phone: p.phone || '',
    location: p.location || '',
    workAuthorization: p.workAuthorization || '',
    linkedin: p.linkedin || '',
    github: p.github || '',
    portfolio: p.portfolio || '',
    availability: p.availability || '',
    roleFamilies: p.roleFamilies || [],
    seniority: p.seniority || [],
    targetLocations: p.targetLocations || [],
    workModes: p.workModes || [],
    skills: p.skills || [],
  };
}

export async function cloudStatus(env = process.env, fetchImpl = fetch) {
  const profile = getProfile(env);
  return {
    profile: publicProfile(profile),
    llm: await providerStatus(env, fetchImpl),
    piles: homePiles(env),
    queue: queuedCounts(env),
    rounds: listRounds(env),
  };
}
