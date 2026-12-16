// Short, honest "why this job fits" lines for the review-each approve-submit step in chat (#359).
//
// Built only from what `score` already decided: the score, the matched reasons and gaps, the
// posting facts the agent passed in, and the must-have statuses. No model call, no new facts, and
// never the private résumé evidence attached to a must-have. The summary is returned to the local
// agent in the `score` output only: it is not stored and never sent in telemetry.

const MAX_MATCHED = 5;
const MAX_GAPS = 3;
const MAX_NAMED_MUST_HAVES = 3;
const MAX_ITEM_LENGTH = 60;

/** One short display fragment: single line, no control characters, no trailing period, capped. */
function fragment(value, max = MAX_ITEM_LENGTH) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.;,:]+$/, '');
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

function namedList(names) {
  const shown = names.slice(0, MAX_NAMED_MUST_HAVES).join(', ');
  const rest = names.length - MAX_NAMED_MUST_HAVES;
  return rest > 0 ? `${shown} +${rest} more` : shown;
}

const words = (value) => String(value ?? '').replace(/[-_]+/g, ' ').trim();

function experienceAsk(job) {
  const min = Number.isInteger(job.experienceMin) ? job.experienceMin : null;
  const max = Number.isInteger(job.experienceMax) ? job.experienceMax : null;
  if (min != null && max != null) return `${min}–${max} years`;
  if (min != null) return `${min}+ years`;
  if (max != null) return `up to ${max} years`;
  return null;
}

// `score` matches profile terms in lower case; show them the way the candidate wrote them.
function asWritten(term, profileTerms) {
  const match = (Array.isArray(profileTerms) ? profileTerms : []).find((value) => String(value).toLowerCase().trim() === term);
  return match ? fragment(match) : term;
}

function mustHaveRows(job) {
  if (!Array.isArray(job?.mustHaves)) return [];
  return job.mustHaves
    .filter((item) => item && typeof item === 'object' && typeof item.requirement === 'string')
    .map((item) => ({ name: fragment(item.requirement, 40), status: String(item.status ?? '').toLowerCase() }))
    .filter((item) => item.name);
}

// `ask` gaps from `score`, said to the candidate. Unknown wording passes through as one short line.
const ASK_LINES = [
  [/^Work eligibility or authorization/i, 'Work authorization: confirm you can take this job'],
  [/^Posting status or application channel/i, 'Posting: check it is still open'],
  [/^Work mode or location/i, 'Work mode or location is not stated'],
  [/^Seniority is outside the candidate target: unspecified/i, 'Level is not stated in the posting'],
  [/^Structured must-have evidence is missing/i, 'Must-haves were not compared with your résumé'],
  [/^One or more must-have requirements need evidence/i, 'Some must-haves still need checking against your résumé'],
];

function askLine(gap) {
  const known = ASK_LINES.find(([pattern]) => pattern.test(gap));
  return known ? known[1] : fragment(gap, 120);
}

/**
 * Returns { headline, matched, gaps, cantCheck, text } for a `review` or `ask` decision (the only
 * decisions that can reach an approve-submit step), or null for anything else.
 */
export function buildFitSummary(job, profile, result) {
  if (!result || !['review', 'ask'].includes(result.decision)) return null;
  const reasons = Array.isArray(result.reasons) ? result.reasons : [];
  const resultGaps = Array.isArray(result.gaps) ? result.gaps : [];
  const matched = [];
  const gaps = [];
  const cantCheck = [];

  if (result.decision === 'ask') {
    // An `ask` job has no score yet: say what still needs the candidate, nothing more.
    for (const gap of resultGaps) gaps.push(askLine(gap));
    return finish({ headline: 'Not scored yet', matched, gaps, cantCheck, gapsTitle: 'Needs your check' });
  }

  const reason = (pattern) => reasons.find((text) => pattern.test(text));
  const roleFamily = reason(/^Role family:/i);
  const seniority = reason(/^Seniority:/i);
  const level = seniority ? fragment(seniority.replace(/^Seniority:\s*/i, '')) : null;
  if (roleFamily) {
    const family = words(fragment(roleFamily.replace(/^Role family:\s*/i, '')));
    matched.push(level ? `${family} role at ${level} level` : `${family} role`);
  } else if (level) {
    matched.push(`${level} level matches your target`);
  }

  const rows = mustHaveRows(job);
  const met = rows.filter((row) => row.status === 'met').map((row) => row.name);
  if (met.length) matched.push(`Must-haves you meet: ${namedList(met)} (${met.length} of ${rows.length})`);

  // `score` adds one location reason when a target location matched or the job is remote.
  const remote = reason(/^Remote-compatible/i);
  const location = reason(/^Target location:/i);
  const places = location ? fragment(location.replace(/^Target location:\s*/i, '')) : '';
  if (places) matched.push(`Location: ${places.split(/,\s*/).map((place) => asWritten(place, profile?.targetLocations)).join(', ')}`);
  else if (remote || location) matched.push('Remote');

  const industry = reason(/^Industry:/i);
  if (industry) matched.push(`Industry: ${asWritten(fragment(industry.replace(/^Industry:\s*/i, '')), profile?.industries)}`);
  if (reason(/^Published compensation meets/i)) matched.push('Posted pay meets your minimum');

  for (const row of rows) {
    if (row.status === 'partial') gaps.push(`${row.name}: only partly shown on your résumé`);
    else if (row.status === 'missing') gaps.push(`${row.name}: not shown on your résumé`);
  }
  for (const gap of resultGaps) {
    if (/^Role family/i.test(gap)) gaps.push('Role type is outside your target role families');
    else if (/^Location or work mode/i.test(gap)) gaps.push('Location is not one of your target locations');
    else if (/experience range/i.test(gap)) {
      const ask = experienceAsk(job ?? {});
      const years = Number.isInteger(profile?.yearsExperience) ? profile.yearsExperience : null;
      gaps.push(ask && years != null ? `Asks for ${ask}; you have ${years} ${years === 1 ? 'year' : 'years'}` : 'Experience range does not match yours');
    } else if (/^Published compensation is unavailable/i.test(gap)) {
      // Missing pay is never a gap. Only say it when the candidate set a minimum we could not check.
      if (profile?.compensationFloor) cantCheck.push("Pay is not posted, so your minimum can't be checked");
    }
  }
  return finish({ headline: `Fit ${result.score}/100`, matched, gaps, cantCheck });
}

function capped(lines, max, noun) {
  if (lines.length <= max) return lines;
  const rest = lines.length - (max - 1);
  return [...lines.slice(0, max - 1), `+${rest} more ${noun}`];
}

function finish({ headline, matched, gaps, cantCheck, gapsTitle = 'Gaps' }) {
  const summary = {
    headline,
    matched: capped(matched.map((line) => capitalize(line)), MAX_MATCHED, 'matches'),
    gaps: capped(gaps.map((line) => capitalize(line)), MAX_GAPS, 'gaps'),
    cantCheck: cantCheck.map((line) => capitalize(line)),
  };
  const lines = [`**${headline}**`];
  const section = (title, items) => {
    if (!items.length) return;
    lines.push(title, ...items.map((item) => `- ${item}`));
  };
  section('Why it fits', summary.matched);
  section(gapsTitle, summary.gaps);
  section("Can't check", summary.cantCheck);
  summary.text = lines.join('\n');
  return summary;
}

function capitalize(text) {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}
