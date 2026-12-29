import { guessRoleFamily, guessSeniority } from '../llm.mjs';

const ENGINEER_TITLE = /\b(software|engineer|engineering|developer|full[-\s]?stack|back[-\s]?end|front[-\s]?end|platform|sre|devops|infrastructure|machine learning|ml engineer|ai engineer|data engineer|product engineer|staff engineer|principal engineer)\b/i;
const NON_ENGINEER_TITLE = /\b(acquisition manager|claims manager|compensation partner|community engagement|community support|business operations|recruiter|recruiting|account executive|sales manager|brand manager|people partner|human resources|\bhr\b|customer support|forecasting and demand)\b/i;

function haystack(job) {
  const locations = Array.isArray(job.locations) ? job.locations.join(' ') : '';
  return `${job.title || job.role || ''}\n${job.description || ''}\n${locations}`.toLowerCase();
}

export function targetingScore(job, profile) {
  if (!profile) return 0;
  const title = String(job.title || job.role || '');
  const description = String(job.description || '');
  const hay = haystack(job);
  let score = 0;

  const family = guessRoleFamily(title, description);
  const wantedFamilies = new Set((profile.roleFamilies || []).map((item) => String(item).toLowerCase()));
  if (wantedFamilies.has(family)) score += 40;
  else if (ENGINEER_TITLE.test(title)) score += 24;

  if (NON_ENGINEER_TITLE.test(title)) score -= 50;

  const seniority = guessSeniority(title);
  const wantedSeniority = new Set((profile.seniority || []).map((item) => String(item).toLowerCase()));
  if (wantedSeniority.has(seniority)) score += 20;
  else if (seniority === 'junior' || seniority === 'manager') score -= 12;

  const workMode = String(job.workMode || job.work_mode || '').toLowerCase();
  const wantedModes = new Set((profile.workModes || []).map((item) => String(item).toLowerCase()));
  if (workMode && workMode !== 'unspecified' && wantedModes.has(workMode)) score += 10;

  for (const place of profile.targetLocations || []) {
    const token = String(place).toLowerCase().trim();
    if (!token || token === 'worldwide') continue;
    if (hay.includes(token)) score += 8;
  }

  for (const skill of profile.skills || []) {
    const token = String(skill).toLowerCase().trim();
    if (token.length >= 3 && hay.includes(token)) score += 4;
  }

  return score;
}

export function rankJobs(jobs, profile) {
  if (!profile || !Array.isArray(jobs) || jobs.length < 2) return jobs || [];
  return jobs
    .map((job, index) => ({ job, index, score: targetingScore(job, profile) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((row) => row.job);
}
