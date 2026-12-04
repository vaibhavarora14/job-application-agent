// Reviews recent submission telemetry for missing telemetry or unknown/too-fast duration buckets.
// POSTHOG_PERSONAL_API_KEY needs query:read on project 556627; no other secrets are read.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { commentAlert, dryRun, findOpenAlert, isDryRun, openAlert, withMarkers } from './lib/alert.mjs';

export const PROJECT_ID = 556627;
export const POSTHOG_HOST = 'https://us.posthog.com';
export const QUERY = `SELECT distinct_id, timestamp, properties.skillVersion AS skillVersion, properties.ats AS ats, properties.telemetrySupplied AS telemetrySupplied, properties.durationBucket AS durationBucket, properties.entryOrigin AS entryOrigin, properties.domain AS domain, properties.installSource AS installSource FROM events WHERE event = 'application_submitted' AND timestamp > now() - INTERVAL 24 HOUR LIMIT 5000`;
const matches = (value, pattern) => pattern.test(String(value ?? '').toLowerCase());
// Delimited markers so production sources like `npx-latest` are not excluded by a bare /test/.
const MARKER = /(?:^|[._/-])(?:dev|test|internal|fixture|simulator|staging)(?:[._/-]|$)/;
export function isExcludedInstall(event) {
  return matches(event.distinct_id, /internal|test|simulator|staging|example|fixture|dev/) ||
    matches(prop(event, 'skillVersion'), MARKER) ||
    matches(prop(event, 'domain'), /example|localhost|127\.0\.0\.1|fixture|test/) ||
    matches(prop(event, 'installSource'), MARKER);
}
export function prop(event, name) {
  for (const value of [event[name], event[`properties.${name}`], event.properties?.[name]]) if (value !== undefined) return value;
  return undefined;
}
export function classifyEvents(events, { hasMore = false } = {}) {
  const excluded = events.filter(isExcludedInstall);
  const eligible = events.filter(e => !isExcludedInstall(e));
  const logged = eligible.filter(e => prop(e, 'entryOrigin') === 'logged');
  const real = eligible.filter(e => prop(e, 'entryOrigin') !== 'logged');
  const flagged = [];
  for (const event of real) {
    const reasons = [];
    const telemetry = prop(event, 'telemetrySupplied');
    const bucket = prop(event, 'durationBucket');
    const normalizedTelemetry = typeof telemetry === 'string' ? telemetry.toLowerCase() : telemetry;
    if (![true, false, 'true', 'false', '1', '0'].includes(normalizedTelemetry) || normalizedTelemetry === false || normalizedTelemetry === 'false' || normalizedTelemetry === '0') reasons.push('telemetry-missing');
    if (bucket === 'unknown') reasons.push('bucket-unknown');
    if (bucket === 'under-1s') reasons.push('bucket-under-1s');
    if (reasons.length) flagged.push({ skillVersion: String(prop(event, 'skillVersion') ?? 'unknown'), ats: String(prop(event, 'ats') ?? 'unknown'), id: String(event.distinct_id ?? '').slice(0, 8) || 'unknown', reasons });
  }
  const groups = new Map();
  for (const row of flagged) for (const reason of row.reasons) {
    const key = [row.skillVersion, row.ats, row.id, reason].join('\u0000');
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  return { total: events.length, excluded: excluded.length, logged: logged.length, real: real.length, flagged: flagged.length, hasMore: Boolean(hasMore || events.length === 5000), groups: [...groups].map(([key, count]) => { const [skillVersion, ats, installPrefix, reason] = key.split('\u0000'); return { skillVersion, ats, installPrefix, reason, count }; }) };
}
export function submitBody(stats) {
  const lines = [`total=${stats.total} excluded=${stats.excluded} logged-skipped=${stats.logged} real=${stats.real} flagged=${stats.flagged}`, ...(stats.hasMore ? ['result-cap=5000 (hasMore or limit reached)'] : []), '', 'Flagged groups (skillVersion | ats | install-id prefix | reason | count):', ...stats.groups.map(g => `- ${g.skillVersion} | ${g.ats} | ${g.installPrefix} | ${g.reason} | ${g.count}`)];
  return withMarkers('submit-quality', lines.join('\n'));
}
export function istDate(date = new Date()) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date); }
export async function fetchEvents({ apiKey, host = process.env.POSTHOG_HOST || POSTHOG_HOST, fetcher = fetch } = {}) {
  const response = await fetcher(`${host}/api/projects/${PROJECT_ID}/query/`, { method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ query: { kind: 'HogQLQuery', query: QUERY } }) });
  if (!response.ok) throw new Error(`PostHog query failed with HTTP ${response.status}`);
  const json = await response.json();
  let results = json.results ?? json.data ?? [];
  const columns = Array.isArray(json.results?.columns) ? json.results.columns : json.columns;
  if (results && !Array.isArray(results) && Array.isArray(results.results)) results = results.results;
  let events = results;
  if (!Array.isArray(events)) throw new Error('PostHog response did not contain an event array');
  if (events.length && Array.isArray(events[0]) && Array.isArray(columns)) {
    events = events.map(row => Object.fromEntries(columns.map((column, index) => [String(column).split('.').at(-1), row[index]])));
  }
  return { events, hasMore: Boolean(json.hasMore ?? json.has_more) };
}
export async function main(args = process.argv.slice(2), deps = {}) {
  const fileArg = args.indexOf('--events-file');
  let events, hasMore = false;
  if (fileArg >= 0) events = JSON.parse(readFileSync(args[fileArg + 1], 'utf8'));
  else {
    const apiKey = deps.apiKey ?? process.env.POSTHOG_PERSONAL_API_KEY;
    if (!apiKey) { const msg = 'SKIPPED: POSTHOG_PERSONAL_API_KEY not configured'; console.log(msg); if (process.env.GITHUB_STEP_SUMMARY) (await import('node:fs')).appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${msg}\n`); return 0; }
    ({ events, hasMore } = await fetchEvents({ apiKey, host: deps.host, fetcher: deps.fetcher ?? fetch }));
  }
  if (!Array.isArray(events)) throw new Error('Events input must be a JSON array');
  const stats = classifyEvents(events, { hasMore });
  const title = `ops-alert: submit-quality ${istDate(deps.now)}`;
  const body = submitBody(stats);
  if (isDryRun(args)) { console.log(`Submit quality: ${JSON.stringify(stats)}`); if (stats.flagged) dryRun({ title, body }); return 0; }
  if (stats.flagged) {
    const issue = findOpenAlert(process.env.GITHUB_REPOSITORY, title);
    if (issue) commentAlert(issue.number, body, process.env.GITHUB_REPOSITORY);
    else openAlert({ repo: process.env.GITHUB_REPOSITORY, title, body });
  }
  return 0;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().then(code => { process.exitCode = code; }).catch(error => { console.error(error.message); process.exitCode = 1; });
