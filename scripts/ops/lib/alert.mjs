// GitHub issue alert helpers. GH_TOKEN is supplied by the caller; no token is logged.
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

export const ALERT_ASSIGNEE = 'vaibhavarora14';
export const defaultRunner = (args, { env = process.env, spawn = spawnSync } = {}) => {
  const result = spawn('gh', args, { encoding: 'utf8', env });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim();
    throw new Error(`gh ${args.join(' ')} exited ${result.status}:${detail ? ` ${detail}` : ''}`);
  }
  return result.stdout;
};

let runner = defaultRunner;
export function setGhRunner(value) { runner = value ?? defaultRunner; }
const gh = args => runner(args, { env: process.env });
export function ensureLabel(repo, name = 'ops-alert') {
  try { gh(['label', 'create', name, '--repo', repo, '--color', 'D93F0B', '--description', 'Operational monitor alert']); }
  catch (error) { // Existing label is normal; verify it before suppressing failures.
    const labels = JSON.parse(gh(['label', 'list', '--repo', repo, '--json', 'name']));
    if (!labels.some(label => label.name === name)) throw error;
  }
}
export function findOpenAlert(repo, title) {
  const issues = JSON.parse(gh(['issue', 'list', '--repo', repo, '--state', 'open', '--label', 'ops-alert', '--search', `in:title "${title}"`, '--json', 'number,title,body,createdAt,updatedAt']));
  return issues.find(issue => issue.title === title) ?? null;
}
export function latestAlertActivity(repo, number, issueBody = '') {
  const details = JSON.parse(gh(['issue', 'view', String(number), '--repo', repo, '--json', 'comments']));
  const latest = [...(details.comments ?? [])].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
  return latest ? { body: latest.body ?? '', at: latest.createdAt } : { body: issueBody, at: null };
}
export function openAlert({ repo = process.env.GITHUB_REPOSITORY, title, body }) {
  if (!title?.startsWith('ops-alert: ')) throw new Error('Alert title must start with ops-alert:');
  if (!/<!-- ops-check:[^\s>]+ -->\s*$/.test(body ?? '')) throw new Error('Alert body must end with an ops-check marker');
  ensureLabel(repo);
  const out = gh(['issue', 'create', '--repo', repo, '--title', title, '--body', body, '--label', 'ops-alert', '--assignee', ALERT_ASSIGNEE]);
  return out.trim();
}
export function ensureAssignee(number, repo = process.env.GITHUB_REPOSITORY) {
  try { return gh(['issue', 'edit', String(number), '--repo', repo, '--add-assignee', ALERT_ASSIGNEE]); }
  catch (error) { if (/already assigned/i.test(error.message)) return ''; throw error; }
}
export function commentAlert(number, body, repo = process.env.GITHUB_REPOSITORY) {
  const result = gh(['issue', 'comment', String(number), '--repo', repo, '--body', body]);
  ensureAssignee(number, repo);
  return result;
}
export function closeAlert(number, comment, repo = process.env.GITHUB_REPOSITORY) {
  commentAlert(number, comment, repo);
  return gh(['issue', 'close', String(number), '--repo', repo]);
}
export function parseIssuePages(raw) {
  const data = JSON.parse(raw);
  if (!Array.isArray(data)) throw new Error('ops-alert issue list was not an array');
  return (data.length && Array.isArray(data[0]) ? data.flat() : data);
}
export function listAlertIssues(repo) {
  // Paginate the full ops-alert history. `gh issue list --limit` is capped and would
  // drop older keys once more than 200 alerts exist.
  const raw = gh([
    'api',
    '--paginate',
    '--slurp',
    `repos/${repo}/issues?labels=ops-alert&state=all&per_page=100`,
  ]);
  return parseIssuePages(raw);
}
export function alertedKeys(issues) {
  const keys = new Set();
  for (const issue of issues) for (const match of String(issue.body ?? '').matchAll(/<!-- ops-key:([^\s>]+) -->/g)) keys.add(match[1]);
  return keys;
}
export function listAlertKeys(repo) { return alertedKeys(listAlertIssues(repo)); }
export function withMarkers(check, body, keys = []) {
  return `${body.trim()}\n\n${keys.map(key => `<!-- ops-key:${key} -->`).join('\n')}${keys.length ? '\n' : ''}<!-- ops-check:${check} -->`;
}
export function dryRun({ title, body }, { stdout = process.stdout, env = process.env } = {}) {
  const output = `DRY RUN\n${title}\n\n${body}\n`;
  stdout.write(output);
  if (env.GITHUB_STEP_SUMMARY) requireAppend(env.GITHUB_STEP_SUMMARY, output);
}
function requireAppend(path, data) {
  appendFileSync(path, data);
}
export function isDryRun(args = process.argv.slice(2)) { return args.includes('--dry-run'); }
