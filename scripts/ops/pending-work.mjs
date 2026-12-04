// Finds actionable open GitHub work and emits deduplicated, identifier-only alerts.
// GITHUB_TOKEN reads the public repository; OPS_GH_TOKEN is read-only access to hosted.
import { fileURLToPath } from 'node:url';
import { alertedKeys, defaultRunner, dryRun, listAlertKeys, openAlert, setGhRunner, withMarkers } from './lib/alert.mjs';

export const PUBLIC_REPO = 'vaibhavarora14/job-application-agent';
export const HOSTED_REPO = 'vaibhavarora14/jobappagent-hosted';
const defaultGhRunner = defaultRunner;
const authorName = item => item.author?.login ?? item.user?.login ?? '';
const isBot = item => ['app/dependabot', 'dependabot[bot]'].includes(authorName(item));
// Alert issues are opened by GITHUB_TOKEN (app/github-actions); never treat them as external work.
const isOpsBot = item => ['app/github-actions', 'github-actions[bot]'].includes(authorName(item));
const labelNames = item => (item.labels ?? []).map(l => typeof l === 'string' ? l : l.name ?? '');
const dateDaysOld = (date, now) => (now - new Date(date).getTime()) / 86400000;
const checksOf = pr => pr.statusCheckRollup ?? [];
const failed = c => c.__typename === 'CheckRun' ? ['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED'].includes(c.conclusion) : c.__typename === 'StatusContext' && ['FAILURE', 'ERROR'].includes(c.state);
const pending = c => c.__typename === 'CheckRun' ? !c.conclusion || ['QUEUED', 'IN_PROGRESS', 'REQUESTED', 'WAITING', 'PENDING'].includes(c.status) : c.__typename === 'StatusContext' && c.state === 'PENDING';
const checkOk = c => c.__typename === 'CheckRun' ? ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(c.conclusion) : c.__typename === 'StatusContext' && c.state === 'SUCCESS';
const checksGreen = pr => checksOf(pr).length > 0 && checksOf(pr).every(checkOk);
const sha7 = sha => String(sha ?? '').slice(0, 7);
function add(items, repo, number, reason, suffix = '') { items.push({ repo, number, reason, key: `${repo}#${number}:${reason}${suffix ? `:${suffix}` : ''}` }); }
export function detectPendingWork({ repo, prs = [], issues = [], mainRun = null, now = Date.now() }) {
  const items = [];
  for (const pr of prs) {
    if (authorName(pr) !== 'vaibhavarora14' && !isBot(pr)) add(items, repo, pr.number, 'external');
    if (!pr.isDraft && checksOf(pr).some(failed)) add(items, repo, pr.number, 'ci-failing', sha7(pr.headRefOid ?? pr.headSha));
    if (isBot(pr) && dateDaysOld(pr.createdAt, now) > 3 && checksGreen(pr)) add(items, repo, pr.number, 'dependabot-stale-green');
  }
  for (const issue of issues) {
    if (isOpsBot(issue) || labelNames(issue).includes('ops-alert')) continue;
    if (authorName(issue) !== 'vaibhavarora14' && !isBot(issue)) add(items, repo, issue.number, 'external');
    const labels = labelNames(issue);
    if (labels.some(l => l.toLowerCase() === 'p0')) add(items, repo, issue.number, 'p0');
    if (labels.some(l => l.toLowerCase().includes('sentry')) || /sentry/i.test(`${issue.title ?? ''} ${issue.body ?? ''}`)) add(items, repo, issue.number, 'sentry');
  }
  if (repo === PUBLIC_REPO && mainRun?.conclusion === 'failure') add(items, repo, mainRun.number ?? mainRun.databaseId ?? 0, 'main-ci-failing', sha7(mainRun.headSha));
  return items;
}
export function suppressAlreadyAlerted(items, keys) { return items.filter(item => !keys.has(item.key)); }
export function pendingBody(items) {
  const groups = new Map();
  for (const item of items) { if (!groups.has(item.reason)) groups.set(item.reason, []); groups.get(item.reason).push(item.reason === 'main-ci-failing' ? `main@${item.key.split(':').pop()}` : `${item.repo === HOSTED_REPO ? 'hosted' : 'job-application-agent'}#${item.number}`); }
  const lines = [...groups].map(([reason, refs]) => `${reason} count=${refs.length}: ${refs.join(', ')}`);
  return withMarkers('pending-work', lines.join('\n'), items.map(x => x.key));
}
export function skippedHostedMessage(token) { return token ? null : 'SKIPPED hosted: OPS_GH_TOKEN not configured'; }
function ghJson(runner, args, env) { return JSON.parse(runner(args, { env })); }
export async function inventoryRepo(repo, { runner = defaultGhRunner, token } = {}) {
  const env = { ...process.env, GH_TOKEN: token ?? process.env.GITHUB_TOKEN };
  const prArgs = ['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '200', '--json'];
  let prs;
  try { prs = ghJson(runner, [...prArgs, 'number,author,isDraft,createdAt,headRefOid,statusCheckRollup'], env); }
  catch (firstError) {
    if (repo !== HOSTED_REPO) throw firstError;
    try { prs = ghJson(runner, [...prArgs, 'number,author,isDraft,createdAt,headRefOid'], env); }
    catch (retryError) { throw retryError; }
    const warning = `WARN ${repo}: statusCheckRollup unavailable; skipping ci-failing and dependabot-stale-green for this repo. ${firstError.message}`;
    console.log(warning);
    if (process.env.GITHUB_STEP_SUMMARY) (await import('node:fs')).appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${warning}\n`);
  }
  const issues = ghJson(runner, ['issue', 'list', '--repo', repo, '--state', 'open', '--limit', '200', '--json', 'number,author,labels,title,body'], env);
  return { prs, issues };
}
export async function latestMainRun({ runner = defaultGhRunner, token } = {}) {
  const env = { ...process.env, GH_TOKEN: token ?? process.env.GITHUB_TOKEN };
  const runs = ghJson(runner, ['run', 'list', '--repo', PUBLIC_REPO, '--workflow', 'Validate', '--branch', 'main', '--status', 'completed', '--limit', '1', '--json', 'conclusion,headSha,number,databaseId'], env);
  return runs[0] ?? null;
}
export async function main(args = process.argv.slice(2), deps = {}) {
  const runner = deps.ghRunner ?? defaultGhRunner;
  setGhRunner(runner);
  const now = deps.now ?? Date.now();
  const items = [], skipped = skippedHostedMessage(deps.hostedToken ?? process.env.OPS_GH_TOKEN);
  for (const [repo, token] of [[PUBLIC_REPO, deps.publicToken ?? process.env.GITHUB_TOKEN], [HOSTED_REPO, deps.hostedToken ?? process.env.OPS_GH_TOKEN]]) {
    if (repo === HOSTED_REPO && !token) { console.log(skipped); continue; }
    const inventory = await inventoryRepo(repo, { runner, token });
    const mainRun = repo === PUBLIC_REPO ? await latestMainRun({ runner, token }) : null;
    const found = detectPendingWork({ repo, ...inventory, mainRun, now });
    console.log(`${repo}: prs=${inventory.prs.length} issues=${inventory.issues.length} reasons=${found.length}`);
    items.push(...found);
  }
  if (skipped && process.env.GITHUB_STEP_SUMMARY) (await import('node:fs')).appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${skipped}\n`);
  const knownKeys = deps.listAlerts ? alertedKeys(await deps.listAlerts()) : listAlertKeys(PUBLIC_REPO);
  const suppressed = items.filter(item => knownKeys.has(item.key));
  const fresh = suppressAlreadyAlerted(items, knownKeys);
  console.log(`Already alerted keys suppressed: ${suppressed.map(x => x.key).join(', ') || 'none'}`);
  if (!fresh.length) return 0;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now)).map(part => [part.type, part.value]));
  const title = `ops-alert: pending-work ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} IST`;
  const body = pendingBody(fresh);
  if (args.includes('--dry-run')) dryRun({ title, body });
  else openAlert({ repo: PUBLIC_REPO, title, body });
  return 0;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().then(code => { process.exitCode = code; }).catch(error => { console.error(error.message); process.exitCode = 1; });
