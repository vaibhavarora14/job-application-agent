// Weekly first-run funnel and per-site submit success report (#402).
// Prints aggregates only: no install ids, job hashes, domains or other per-install values leave this script.
// POSTHOG_PERSONAL_API_KEY needs query:read on project 556627; no other secrets are read.
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { commentAlert, dryRun, findOpenAlert, isDryRun, openAlert, withMarkers } from './lib/alert.mjs';
import { POSTHOG_HOST, PROJECT_ID, isExcludedInstall, istDate, prop } from './submit-quality.mjs';

export const FIRST_RUN_DAYS = 30;
export const SITE_DAYS = 28;
// `application_started` means "employer form opened" only from this version (startTrigger=form).
export const FORM_START_VERSION = '3.8.19';
export const MIN_FORMS_FOR_ALERT = 10;
// One heavy install (a local dogfood or batch run) must not trigger the alert on its own (#413).
export const MIN_INSTALLS_FOR_ALERT = 3;
export const LOW_SUCCESS_RATE = 0.5;
export const ROW_LIMIT = 50000;
const PROFILE_COMMANDS = ['onboard', 'profile', 'resume'];
// Same fixture/test domain rule as the site query, so a fixture submit never counts as a real first submit.
const TEST_DOMAIN_SQL = "match(lower(coalesce(properties.domain, '')), 'example|localhost|127\\\\.0\\\\.0\\\\.1|fixture|test')";

export const FIRST_RUN_QUERY = `SELECT distinct_id, argMin(properties.skillVersion, timestamp) AS skillVersion, argMin(properties.installSource, timestamp) AS installSource, groupUniqArray(properties.skillVersion) AS skillVersions, groupUniqArray(properties.installSource) AS installSources, countIf(event = 'installation_started') AS installed, countIf(event = 'command_completed') AS ranCommand, countIf(event = 'command_completed' AND properties.command IN (${PROFILE_COMMANDS.map(c => `'${c}'`).join(', ')}) AND properties.result = 'success') AS profile, countIf(event = 'job_assessed') AS assessed, countIf(event = 'application_submitted' AND coalesce(properties.entryOrigin, '') != 'logged' AND NOT ${TEST_DOMAIN_SQL}) AS submitted FROM events WHERE timestamp > now() - INTERVAL ${FIRST_RUN_DAYS} DAY GROUP BY distinct_id HAVING installed > 0 LIMIT ${ROW_LIMIT}`;

export const SITE_QUERY = `SELECT distinct_id, event, properties.ats AS ats, properties.skillVersion AS skillVersion, properties.installSource AS installSource, properties.startTrigger AS startTrigger, properties.entryOrigin AS entryOrigin, properties.reason AS reason, properties.errorCode AS errorCode, ${TEST_DOMAIN_SQL} AS testDomain, count() AS n, uniq(properties.jobHash) AS jobs FROM events WHERE timestamp > now() - INTERVAL ${SITE_DAYS} DAY AND event IN ('application_started', 'application_submitted', 'application_paused', 'skill_error') GROUP BY distinct_id, event, ats, skillVersion, installSource, startTrigger, entryOrigin, reason, errorCode, testDomain LIMIT ${ROW_LIMIT}`;

const num = value => { const n = Number(value); return Number.isFinite(n) ? n : 0; };
const truthy = value => value === true || value === 1 || value === '1' || value === 'true';
export function versionAtLeast(version, minimum) {
  const parse = v => { const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? '')); return m ? m.slice(1).map(Number) : null; };
  const a = parse(version), b = parse(minimum);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}
export const pct = (part, whole) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : 'n/a');

// An install is test/internal when any of its events carries a marker, not only its first one (#413).
const list = value => (Array.isArray(value) ? value : []);
export function isTestInstall(row) {
  if (isExcludedInstall(row)) return true;
  return list(prop(row, 'installSources')).some(installSource => isExcludedInstall({ installSource })) ||
    list(prop(row, 'skillVersions')).some(skillVersion => isExcludedInstall({ skillVersion }));
}

export function firstRunFunnel(rows) {
  const eligible = rows.filter(row => num(prop(row, 'installed')) > 0 && !isTestInstall(row));
  const step = name => eligible.filter(row => num(prop(row, name)) > 0).length;
  return {
    excluded: rows.length - eligible.length,
    installed: eligible.length,
    ranCommand: step('ranCommand'),
    profile: step('profile'),
    assessed: step('assessed'),
    submitted: step('submitted'),
    capped: rows.length >= ROW_LIMIT,
  };
}

export function siteSuccess(rows) {
  const sites = new Map();
  let excluded = 0;
  const site = ats => {
    const key = String(ats ?? 'unknown') || 'unknown';
    if (!sites.has(key)) sites.set(key, { ats: key, formsOpened: 0, submitted: 0, installs: new Set(), paused: {}, errors: {} });
    return sites.get(key);
  };
  // A marker on any row excludes every row of that install (#413).
  const testInstalls = new Set(rows.filter(row => isExcludedInstall(row)).map(row => String(row.distinct_id ?? '')));
  for (const row of rows) {
    const n = num(prop(row, 'n'));
    // Distinct jobs, not raw events: repeated opens or submits of one job count once (#413).
    const jobs = prop(row, 'jobs') === undefined ? n : num(prop(row, 'jobs'));
    if (testInstalls.has(String(row.distinct_id ?? '')) || truthy(prop(row, 'testDomain'))) { excluded += n; continue; }
    if (!versionAtLeast(prop(row, 'skillVersion'), FORM_START_VERSION)) continue;
    const event = prop(row, 'event');
    if (event === 'application_started') {
      if (prop(row, 'startTrigger') === 'form') {
        const s = site(prop(row, 'ats'));
        s.formsOpened += jobs;
        s.installs.add(String(row.distinct_id ?? ''));
      }
    } else if (event === 'application_submitted') {
      if (prop(row, 'entryOrigin') !== 'logged') site(prop(row, 'ats')).submitted += jobs;
    } else if (event === 'application_paused') {
      const s = site(prop(row, 'ats')); const reason = String(prop(row, 'reason') ?? 'unknown');
      s.paused[reason] = (s.paused[reason] ?? 0) + n;
    } else if (event === 'skill_error') {
      const ats = prop(row, 'ats');
      if (ats === undefined || ats === null || ats === '') continue; // errors without a site are not per-site
      const s = site(ats); const code = String(prop(row, 'errorCode') ?? 'unknown');
      s.errors[code] = (s.errors[code] ?? 0) + n;
    }
  }
  const all = [...sites.values()].map(s => ({ ...s, installs: s.installs.size, rate: s.formsOpened > 0 ? Math.min(1, s.submitted / s.formsOpened) : null }));
  all.sort((a, b) => b.formsOpened - a.formsOpened || b.submitted - a.submitted || a.ats.localeCompare(b.ats));
  const lowRate = all.filter(s => s.formsOpened >= MIN_FORMS_FOR_ALERT && s.rate !== null && s.rate < LOW_SUCCESS_RATE);
  const low = lowRate.filter(s => s.installs >= MIN_INSTALLS_FOR_ALERT);
  const fewInstalls = lowRate.filter(s => s.installs < MIN_INSTALLS_FOR_ALERT);
  return { excluded, sites: all, low, fewInstalls, capped: rows.length >= ROW_LIMIT };
}

const counts = obj => Object.entries(obj).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, v]) => `${k} ${v}`).join(', ') || '0';
export function reportBody(funnel, sites) {
  const f = funnel;
  const lines = [
    `## First run: installs that started in the last ${FIRST_RUN_DAYS} days`,
    '',
    '| Step | Installs | Of installed |',
    '|---|---|---|',
    `| Installed | ${f.installed} | 100% |`,
    `| Ran a command | ${f.ranCommand} | ${pct(f.ranCommand, f.installed)} |`,
    `| Set up profile or résumé | ${f.profile} | ${pct(f.profile, f.installed)} |`,
    `| Scored a job | ${f.assessed} | ${pct(f.assessed, f.installed)} |`,
    `| Submitted an application | ${f.submitted} | ${pct(f.submitted, f.installed)} |`,
    '',
    `Test/internal installs excluded: ${f.excluded}.${f.capped ? ` Result cap ${ROW_LIMIT} reached; counts are partial.` : ''}`,
    '',
    `## Submit success by site: last ${SITE_DAYS} days, CLI ${FORM_START_VERSION}+`,
    '',
    '| Site | Jobs opened | Submitted | Success | Installs | Pauses | Errors |',
    '|---|---|---|---|---|---|---|',
    ...sites.sites.map(s => `| ${s.ats} | ${s.formsOpened} | ${s.submitted} | ${s.rate === null ? 'n/a' : pct(s.submitted, s.formsOpened)} | ${s.installs} | ${counts(s.paused)} | ${counts(s.errors)} |`),
    '',
    `Jobs opened and submitted count distinct jobs per install. Success = submitted ÷ jobs opened (capped at 100%; a submit can follow a form opened before the window). Test/internal events excluded: ${sites.excluded}.${sites.capped ? ` Result cap ${ROW_LIMIT} reached; counts are partial.` : ''}`,
  ];
  if (sites.fewInstalls?.length) lines.push('', `Not alerted, fewer than ${MIN_INSTALLS_FOR_ALERT} installs: ${sites.fewInstalls.map(s => `${s.ats} (${pct(s.submitted, s.formsOpened)}, ${s.installs} install${s.installs === 1 ? '' : 's'})`).join(', ')}.`);
  if (sites.low.length) lines.push('', `Below ${Math.round(LOW_SUCCESS_RATE * 100)}% success with ${MIN_FORMS_FOR_ALERT}+ jobs opened from ${MIN_INSTALLS_FOR_ALERT}+ installs: ${sites.low.map(s => `${s.ats} (${pct(s.submitted, s.formsOpened)})`).join(', ')}.`);
  return lines.join('\n');
}

export async function runQuery(query, { apiKey, host = process.env.POSTHOG_HOST || POSTHOG_HOST, fetcher = fetch } = {}) {
  const response = await fetcher(`${host}/api/projects/${PROJECT_ID}/query/`, { method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ query: { kind: 'HogQLQuery', query } }) });
  if (!response.ok) throw new Error(`PostHog query failed with HTTP ${response.status}`);
  const json = await response.json();
  let results = json.results ?? json.data ?? [];
  const columns = Array.isArray(json.results?.columns) ? json.results.columns : json.columns;
  if (results && !Array.isArray(results) && Array.isArray(results.results)) results = results.results;
  if (!Array.isArray(results)) throw new Error('PostHog response did not contain a row array');
  if (results.length && Array.isArray(results[0])) {
    if (!Array.isArray(columns)) throw new Error('PostHog response rows had no columns');
    return results.map(row => Object.fromEntries(columns.map((column, index) => [String(column).split('.').at(-1), row[index]])));
  }
  return results;
}

function summary(text) { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`); }
export async function main(args = process.argv.slice(2), deps = {}) {
  const fileArg = args.indexOf('--rows-file');
  let firstRunRows, siteRows;
  if (fileArg >= 0) ({ firstRun: firstRunRows, sites: siteRows } = JSON.parse(readFileSync(args[fileArg + 1], 'utf8')));
  else {
    const apiKey = deps.apiKey ?? process.env.POSTHOG_PERSONAL_API_KEY;
    if (!apiKey) { const msg = 'SKIPPED: POSTHOG_PERSONAL_API_KEY not configured'; console.log(msg); summary(msg); return 0; }
    const options = { apiKey, host: deps.host, fetcher: deps.fetcher ?? fetch };
    firstRunRows = await runQuery(FIRST_RUN_QUERY, options);
    siteRows = await runQuery(SITE_QUERY, options);
  }
  if (!Array.isArray(firstRunRows) || !Array.isArray(siteRows)) throw new Error('Rows input must contain firstRun and sites arrays');
  const funnel = firstRunFunnel(firstRunRows);
  const sites = siteSuccess(siteRows);
  const report = reportBody(funnel, sites);
  console.log(report);
  summary(report);
  if (!sites.low.length) return 0;
  const title = `ops-alert: funnel-report ${istDate(deps.now)}`;
  const body = withMarkers('funnel-report', report);
  if (isDryRun(args)) { dryRun({ title, body }); return 0; }
  const issue = findOpenAlert(process.env.GITHUB_REPOSITORY, title);
  if (issue) commentAlert(issue.number, body, process.env.GITHUB_REPOSITORY);
  else openAlert({ repo: process.env.GITHUB_REPOSITORY, title, body });
  return 0;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().then(code => { process.exitCode = code; }).catch(error => { console.error(error.message); process.exitCode = 1; });
