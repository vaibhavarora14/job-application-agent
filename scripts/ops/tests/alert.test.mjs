import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIssuePages, alertedKeys, listAlertIssues, setGhRunner, defaultRunner, openAlert, commentAlert } from '../lib/alert.mjs';

test('parseIssuePages flattens gh api --paginate --slurp pages and leaves a flat list alone', () => {
  const page1 = [{ number: 1, body: '<!-- ops-key:repo#1:external -->' }];
  const page2 = [{ number: 2, body: '<!-- ops-key:repo#2:p0 -->' }];
  assert.deepEqual(parseIssuePages(JSON.stringify([page1, page2])).map(i => i.number), [1, 2]);
  assert.deepEqual(parseIssuePages(JSON.stringify([...page1, ...page2])).map(i => i.number), [1, 2]);
  const keys = alertedKeys(parseIssuePages(JSON.stringify([page1, page2])));
  assert.deepEqual([...keys].sort(), ['repo#1:external', 'repo#2:p0']);
});

test('listAlertIssues paginates every ops-alert issue rather than capping at 200', () => {
  const calls = [];
  const pages = [
    Array.from({ length: 100 }, (_, i) => ({ number: i + 1, body: `<!-- ops-key:k${i + 1} -->` })),
    Array.from({ length: 50 }, (_, i) => ({ number: i + 101, body: `<!-- ops-key:k${i + 101} -->` })),
  ];
  setGhRunner((args) => {
    calls.push(args);
    return JSON.stringify(pages);
  });
  try {
    const issues = listAlertIssues('vaibhavarora14/job-application-agent');
    assert.equal(issues.length, 150);
    assert.equal(alertedKeys(issues).size, 150);
    assert.ok(calls[0].includes('--paginate'));
    assert.ok(calls[0].includes('--slurp'));
    assert.equal(calls[0].some(arg => String(arg).includes('labels=ops-alert')), true);
    assert.equal(calls[0].includes('--limit'), false);
  } finally {
    setGhRunner(defaultRunner);
  }
});

test('defaultRunner includes gh arguments, exit status and stderr on failure', () => {
  assert.throws(() => defaultRunner(['pr', 'list', '--repo', 'owner/repo'], {
    env: {}, spawn: () => ({ status: 7, stderr: 'permission denied', stdout: 'fallback', error: null }),
  }), /gh pr list --repo owner\/repo exited 7: permission denied/);
});

test('openAlert and commentAlert assign ops alerts to the owner', () => {
  const calls = [];
  setGhRunner(args => { calls.push(args); return args[0] === 'label' ? '' : 'ok\n'; });
  try {
    openAlert({ repo: 'owner/repo', title: 'ops-alert: test', body: 'body\n\n<!-- ops-check:test -->' });
    commentAlert(42, 'follow-up', 'owner/repo');
  } finally { setGhRunner(defaultRunner); }
  const create = calls.find(args => args[0] === 'issue' && args[1] === 'create');
  assert.ok(create.includes('--assignee'));
  assert.ok(create.includes('vaibhavarora14'));
  assert.deepEqual(calls.find(args => args[0] === 'issue' && args[1] === 'edit'), ['issue', 'edit', '42', '--repo', 'owner/repo', '--add-assignee', 'vaibhavarora14']);
});
