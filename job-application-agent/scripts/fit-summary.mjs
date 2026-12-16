// Short, honest "why this job fits" lines for the review-each approve-submit step in chat (#359).
//
// Built only from what `score` already decided: the score, the matched reasons and gaps, the
// posting facts the agent passed in, and the must-have statuses. No model call, no new facts, and
// never the private résumé evidence attached to a must-have. The summary is returned to the local
// agent in the `score` output only: it is not stored and never sent in telemetry.

const MAX_MATCHED = 5;
const MAX_GAPS = 3;
const MAX_ITEM_LENGTH = 60;

/**
 * One short display fragment: single line, no control or hidden direction characters, no markdown
 * that could turn posting text into a link or formatting, no trailing period, capped.
 */
function fragment(value, max = MAX_ITEM_LENGTH) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g, ' ')
    .replace(/\b(?:https?:\/\/|www\.)[^\s)]+/gi, 'link')
    .replace(/[\\`*_~[\]<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.;,:]+$/, '');
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

/** `3 of 4 must-haves met: Go, PostgreSQL +1 more`: count first, then names while the line fits. */
function metLine(names, total) {
  const base = `${names.length} of ${total} must-haves met`;
  let best = base;
  for (let count = 1; count <= names.length; count += 1) {
    const rest = names.length - count;
    const line = `${base}: ${names.slice(0, count).join(', ')}${rest > 0 ? ` +${rest} more` : ''}`;
    if (line.length > MAX_ITEM_LENGTH) break;
    best = line;
  }
  return best;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The candidate's own terms found as whole words in the text. `score` matches by substring, so a
 * target like "US" can match "Australia"; the summary only states a match it can see as a word.
 */
function wholeWordMatches(text, profileTerms) {
  const haystack = String(text ?? '');
  return (Array.isArray(profileTerms) ? profileTerms : [])
    .map((term) => String(term ?? '').trim())
    .filter((term) => term && new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(term)}(?=$|[^\\p{L}\\p{N}])`, 'iu').test(haystack));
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
    return finish({ headline: 'No fit score', matched, gaps, cantCheck, gapsTitle: 'Check before you submit' });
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
  if (met.length) matched.push(metLine(met, rows.length));

  // `score` adds one location reason when a target location matched (by substring) or the job is
  // remote. Name only the targets that appear as whole words; say remote only for remote work.
  const job_ = job ?? {};
  const workMode = String(job_.workMode ?? (job_.remote === true ? 'remote' : 'unspecified')).toLowerCase();
  if (reason(/^(Remote-compatible|Target location:)/i)) {
    const places = wholeWordMatches(Array.isArray(job_.locations) ? job_.locations.join(' | ') : '', profile?.targetLocations)
      .filter((place) => !/^remote$/i.test(place))
      .map((place) => fragment(place, 30))
      .join(', ');
    if (workMode === 'remote') matched.push(places ? `Remote work: ${places}` : 'Remote work');
    else if (places) matched.push(`Location: ${places}`);
    // `score` credited the location, but not as a whole word we can name: do not claim it either way.
    else cantCheck.push('Location: check it is one of your targets');
  }

  if (reason(/^Industry:/i)) {
    const [industry] = wholeWordMatches(`${job_.title ?? ''}\n${job_.description ?? ''}`, profile?.industries);
    if (industry) matched.push(`Industry: ${fragment(industry, 40)}`);
  }
  if (reason(/^Published compensation meets/i)) matched.push('Posted pay meets your minimum');

  // Job-level gaps first and never folded away; must-have gaps fill the remaining lines.
  const jobGaps = [];
  for (const gap of resultGaps) {
    if (/^Role family/i.test(gap)) jobGaps.push('Role type is outside the roles you target');
    else if (/^Location or work mode/i.test(gap)) jobGaps.push('Location is not one of your target locations');
    else if (/experience range/i.test(gap)) {
      const ask = experienceAsk(job_);
      const years = Number.isInteger(profile?.yearsExperience) ? profile.yearsExperience : null;
      jobGaps.push(ask && years != null ? `Asks for ${ask}, you have ${years}` : 'Experience range does not match yours');
    } else if (/^Published compensation is unavailable/i.test(gap)) {
      // Missing pay is never a gap. Only say it when the candidate set a minimum we could not check.
      if (profile?.compensationFloor) {
        if (job_.salaryMaximum == null) cantCheck.push('Your pay minimum: no maximum pay is posted');
        else if (!String(job_.salaryCurrency ?? '').trim()) cantCheck.push('Your pay minimum: posted pay has no currency');
        else cantCheck.push('Your pay minimum: posted pay is in another currency');
      }
    }
  }
  const mustHaveGaps = [];
  for (const row of rows) {
    if (row.status === 'partial') mustHaveGaps.push(`${row.name}: only partly shown on your résumé`);
    else if (row.status === 'missing') mustHaveGaps.push(`${row.name}: not shown on your résumé`);
  }
  gaps.push(...jobGaps, ...mustHaveGaps);
  return finish({ headline: `Fit ${result.score}/100`, matched, gaps, cantCheck, keepGaps: jobGaps.length });
}

/** Lines for the message: at most `max`, never cutting the first `keep`, overflow as one line. */
function shown(lines, max, keep = 0) {
  const room = Math.max(max, keep);
  if (lines.length <= room) return lines;
  const visible = Math.max(room - 1, keep);
  const rest = lines.length - visible;
  if (rest === 1) return lines; // One hidden gap: show it instead of a line about it.
  return [...lines.slice(0, visible), `+${rest} more ${rest === 1 ? 'gap' : 'gaps'}, ask me to list them`];
}

function finish({ headline, matched, gaps, cantCheck, gapsTitle = 'Gaps', keepGaps = 0 }) {
  // `matched`, `gaps` and `cantCheck` are complete; `text` shows a capped version.
  const summary = {
    headline,
    matched: matched.slice(0, MAX_MATCHED).map((line) => capitalize(line)),
    gaps: gaps.map((line) => capitalize(line)),
    cantCheck: cantCheck.map((line) => capitalize(line)),
  };
  const lines = [`**${headline}**`];
  const section = (title, items) => {
    if (!items.length) return;
    // Blank line first so markdown keeps the title and list apart from the section above.
    lines.push('', title, ...items.map((item) => `- ${item}`));
  };
  section('Why it fits', summary.matched);
  section(gapsTitle, shown(summary.gaps, MAX_GAPS, keepGaps));
  section("Can't check", summary.cantCheck);
  summary.text = lines.join('\n');
  return summary;
}

function capitalize(text) {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}
