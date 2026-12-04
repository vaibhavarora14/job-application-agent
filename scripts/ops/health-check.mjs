// Public availability and payment-endpoint contract probes. No secrets are required.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { commentAlert, closeAlert, findOpenAlert, latestAlertActivity, isDryRun, openAlert, setGhRunner, withMarkers, dryRun } from './lib/alert.mjs';

export const ORIGINS = ['https://jobappagent.com', 'https://job-application-agent-site.varora1406.workers.dev'];
export const REQUESTS = [
  ['GET', '/api/health'], ['POST', '/api/founding/intent'], ['POST', '/api/webhooks/dodo'], ['POST', '/api/payments/webhook'], ['GET', '/'],
];
// Keep in sync with the forbidden hosted/open claims in site/tests/rendered-html.spec.mjs.
export const FORBIDDEN_HOMEPAGE = [/HOSTED OPEN|Founding hosted open|unlock activatable|When do my 90 days|starts when we activate|still verifying|when cloud opens|when cloud access is ready|hold the founding price/i, /Hosted \+ cloud sequence|Hosted continuity|Hosted and Cloud are both|Hosted access remains coming soon|founding-price reservation for hosted/i];
const requiredHome = ['COMING SOON', 'Founding reservation · $49', 'Reserve for $49'];
const userAgent = 'jobappagent-ops-monitor/1';

async function request(fetcher, origin, method, path) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetcher(`${origin}${path}`, { method, headers: { 'user-agent': userAgent, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) }, ...(method === 'POST' ? { body: '{}' } : {}), signal: AbortSignal.timeout(15000) });
      const text = await response.text();
      let json = null;
      if (path === '/api/health') { try { json = JSON.parse(text); } catch {} }
      return { status: response.status, text, json };
    } catch (error) { lastError = error; }
  }
  return { error: lastError?.name ?? 'network-error' };
}
export async function probeOrigin(origin, fetcher = fetch) {
  const outcomes = [], notes = [];
  const check = async (method, path, valid, expected) => {
    const result = await request(fetcher, origin, method, path);
    const acceptedApex403 = origin === ORIGINS[0] && path === '/api/health' && result.status === 403;
    if (acceptedApex403) notes.push('apex 403 (vercel), accepted');
    const ok = acceptedApex403 || valid(result);
    if (!ok) outcomes.push({ origin, check: `${method} ${path}`, expected, got: result.error ? `network ${result.error}` : `HTTP ${result.status}${result.json ? ` status=${result.json.status}` : ''}` });
    return result;
  };
  await check('GET', '/api/health', r => r.status === 200 && r.json?.status === 'ok', 'HTTP 200 JSON status=ok');
  await check('POST', '/api/founding/intent', r => r.status === 410, 'HTTP 410');
  await check('POST', '/api/webhooks/dodo', r => r.status === 401, 'HTTP 401');
  await check('POST', '/api/payments/webhook', r => r.status === 401 || r.status === 404, 'HTTP 401 or 404');
  const home = await check('GET', '/', r => r.status === 200 || (origin === ORIGINS[0] && r.status === 403), 'HTTP 200 with required content and no open-hosted claims');
  if (origin === ORIGINS[0] && home.status === 403) notes.push('apex homepage 403, content check skipped');
  else if (home.status === 200) {
    for (const term of requiredHome) if (!home.text.includes(term)) outcomes.push({ origin, check: 'GET / content', expected: `contains ${term}`, got: 'missing required text' });
    for (const pattern of FORBIDDEN_HOMEPAGE) if (pattern.test(home.text)) outcomes.push({ origin, check: 'GET / content', expected: 'no open-hosted claims', got: 'forbidden claim matched' });
  }
  return { outcomes, notes };
}
export async function probeAll({ origins = ORIGINS, fetcher = fetch } = {}) {
  const results = [];
  for (const origin of origins) results.push({ origin, ...(await probeOrigin(origin, fetcher)) });
  return { results, mismatches: results.flatMap(r => r.outcomes), notes: results.flatMap(r => r.notes.map(note => `${r.origin}: ${note}`)) };
}
export function isBreach({ currentMismatch, previousConclusion }) { return Boolean(currentMismatch && previousConclusion === 'failure'); }
export function healthBody(report, signature) {
  const lines = report.mismatches.length ? report.mismatches.map(x => `- ${x.origin} ${x.check} expected ${x.expected} got ${x.got}`) : ['- recovered'];
  if (report.notes.length) lines.push('', 'Notes:', ...report.notes.map(note => `- ${note}`));
  lines.push('', `<!-- ops-sig:${signature} -->`);
  return withMarkers('health', lines.join('\n'));
}
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
export async function previousConclusion({ runId, dry, runner } = {}) {
  try {
    if (dry && !process.env.GH_TOKEN) runner(['auth', 'status']);
    const raw = runner(['run', 'list', '--workflow', 'ops-health.yml', '--status', 'completed', '--limit', '5', '--json', 'databaseId,conclusion,event']);
    const runs = JSON.parse(raw);
    // Only scheduled runs count toward the two-consecutive-failure threshold; dry or manual dispatches do not.
    const previous = runs.find(run => String(run.databaseId) !== String(runId) && run.event === 'schedule');
    return previous?.conclusion ?? null;
  } catch { return null; }
}
export async function main(args = process.argv.slice(2), deps = {}) {
  const runner = deps.ghRunner ?? (await import('./lib/alert.mjs')).defaultRunner;
  if (deps.ghRunner) setGhRunner(deps.ghRunner);
  if (args[0] === 'evaluate') {
    const resultPath = process.env.OPS_HEALTH_RESULTS;
    const report = JSON.parse(readFileSync(resultPath, 'utf8'));
    const dry = isDryRun(args);
    const prev = await previousConclusion({ runId: process.env.GITHUB_RUN_ID, dry, runner: (...a) => runner(...a) });
    if (dry && !prev) console.log('Previous run: unknown');
    const breach = isBreach({ currentMismatch: report.mismatches.length > 0, previousConclusion: prev });
    const title = 'ops-alert: health';
    let issue = null;
    try { issue = findOpenAlert(process.env.GITHUB_REPOSITORY || 'vaibhavarora14/job-application-agent', title); }
    catch (error) { if (!dry) throw error; }
    const signature = hash(report.mismatches);
    const body = healthBody(report, signature);
    if (dry) { if (breach || (!report.mismatches.length && issue)) dryRun({ title, body }); return 0; }
    if (breach) {
      if (issue) {
        const activity = latestAlertActivity(process.env.GITHUB_REPOSITORY, issue.number, issue.body);
        const priorSig = activity.body?.match(/<!-- ops-sig:([^\s>]+) -->/)?.[1];
        const recent = Date.now() - new Date(activity.at ?? issue.createdAt ?? 0).getTime() < 6 * 3600000;
        if (priorSig !== signature || !recent) commentAlert(issue.number, body, process.env.GITHUB_REPOSITORY);
      } else openAlert({ repo: process.env.GITHUB_REPOSITORY, title, body });
    } else if (!report.mismatches.length && issue) closeAlert(issue.number, withMarkers('health', 'recovered'), process.env.GITHUB_REPOSITORY);
    return 0;
  }
  const report = await probeAll(deps);
  console.log(JSON.stringify(report, null, 2));
  if (process.env.OPS_HEALTH_RESULTS) writeFileSync(process.env.OPS_HEALTH_RESULTS, JSON.stringify(report));
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `Health probe: ${report.mismatches.length ? 'mismatch' : 'pass'}\n${report.notes.join('\n')}\n`);
  return report.mismatches.length ? 1 : 0;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().then(code => { process.exitCode = code; }).catch(error => { console.error(error.message); process.exitCode = 1; });
