import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPendingWork, inventoryRepo, pendingBody, suppressAlreadyAlerted, skippedHostedMessage, PUBLIC_REPO, HOSTED_REPO, main } from '../pending-work.mjs';
const now = Date.parse('2026-12-04T00:00:00Z');
const reasons = (items, n) => items.filter(x => x.reason === n).length;
test('detects external, failing CI, stale green dependabot, P0, Sentry and failed main Validate', () => {
  const prs = [
    { number: 1, author: { login: 'someone' }, isDraft: false, headRefOid: '123456789', statusCheckRollup: [] },
    { number: 2, author: { login: 'app/dependabot' }, isDraft: false, headRefOid: 'abcdefghi', createdAt: '2026-11-20T00:00:00Z', statusCheckRollup: [{ __typename: 'CheckRun', conclusion: 'FAILURE' }] },
    { number: 3, author: { login: 'dependabot[bot]' }, isDraft: false, createdAt: '2026-11-20T00:00:00Z', statusCheckRollup: [{ __typename: 'CheckRun', conclusion: 'SUCCESS', status: 'COMPLETED' }] },
  ];
  const issues = [{ number: 4, author: { login: 'vaibhavarora14' }, labels: [{ name: 'P0' }], title: 'plain', body: '' }, { number: 5, author: { login: 'vaibhavarora14' }, labels: [], title: 'SENTRY-123', body: '' }];
  const found = detectPendingWork({ repo: PUBLIC_REPO, prs, issues, mainRun: { conclusion: 'failure', headSha: '987654321' }, now });
  for (const reason of ['external','ci-failing','dependabot-stale-green','p0','sentry','main-ci-failing']) assert.ok(reasons(found, reason) >= 1, reason);
  assert.ok(found.some(x => x.key.endsWith('ci-failing:abcdefg')));
});
test('deduplicates stable keys and alert body contains no titles or author logins', () => {
  const items = [{ repo: HOSTED_REPO, number: 10, reason: 'external', key: `${HOSTED_REPO}#10:external` }];
  assert.equal(suppressAlreadyAlerted(items, new Set([items[0].key])).length, 0);
  const body = pendingBody(items);
  assert.match(body, /hosted#10/); assert.doesNotMatch(body, /SENTRY|someone|dependabot|\btitle\b/i);
  assert.match(body, /ops-key:/);
});
test('hosted repository is skipped without its token', () => { assert.equal(skippedHostedMessage(''), 'SKIPPED hosted: OPS_GH_TOKEN not configured'); });
test('main inventories public work and skips hosted without a token', async () => {
  const calls = []; let output = '';
  const original = console.log; console.log = value => { output += `${value}\n`; };
  const runner = (args) => { calls.push(args); return '[]'; };
  try { assert.equal(await main(['--dry-run'], { ghRunner: runner, publicToken: 'test-token', hostedToken: '', listAlerts: () => [], now }), 0); }
  finally { console.log = original; }
  assert.ok(calls.some(args => args.includes(PUBLIC_REPO)));
  assert.ok(!calls.some(args => args.includes(HOSTED_REPO)));
  assert.match(output, /SKIPPED hosted: OPS_GH_TOKEN not configured/);
});
test('ops-alert issues and github-actions bot issues are never external work', () => {
  const issues = [
    { number: 7, author: { login: 'app/github-actions' }, labels: [{ name: 'ops-alert' }], title: 'x', body: 'sentry p0' },
    { number: 8, author: { login: 'someone' }, labels: [{ name: 'ops-alert' }], title: 'x', body: '' },
  ];
  assert.equal(detectPendingWork({ repo: PUBLIC_REPO, issues, now }).length, 0);
});
test('main-ci-failing body references the commit, not a run number', () => {
  const found = detectPendingWork({ repo: PUBLIC_REPO, mainRun: { conclusion: 'failure', headSha: '987654321', number: 42 }, now });
  const visible = pendingBody(found).split('\n').filter(line => !line.startsWith('<!--')).join('\n');
  assert.match(visible, /main@9876543/); assert.doesNotMatch(visible, /#42/);
});

test('stale green Dependabot PRs accept intentionally skipped checks', () => {
  const prs = [{
    number: 71, author: { login: 'app/dependabot' }, isDraft: false, createdAt: '2026-11-20T00:00:00Z',
    statusCheckRollup: [
      { __typename: 'CheckRun', conclusion: 'SUCCESS', status: 'COMPLETED' },
      { __typename: 'CheckRun', conclusion: 'SKIPPED', status: 'COMPLETED' },
    ],
  }];
  const found = detectPendingWork({ repo: PUBLIC_REPO, prs, now });
  assert.ok(found.some(x => x.reason === 'dependabot-stale-green' && x.number === 71));
});

test('hosted inventory retries without statusCheckRollup and reports the first error', async () => {
  const calls = []; let output = '';
  const original = console.log; console.log = value => { output += `${value}\n`; };
  const runner = args => {
    calls.push(args);
    if (args[0] === 'pr' && args.at(-1).includes('statusCheckRollup')) throw new Error('gh pr list failed: Resource not accessible by integration');
    if (args[0] === 'pr') return JSON.stringify([{ number: 12, author: { login: 'someone' }, isDraft: false }]);
    return JSON.stringify([{ number: 13, author: { login: 'someone' }, labels: [], title: 'issue', body: '' }]);
  };
  try {
    const inventory = await inventoryRepo(HOSTED_REPO, { runner, token: 'test-token' });
    assert.equal(inventory.prs.length, 1);
    assert.equal(inventory.issues.length, 1);
  } finally { console.log = original; }
  assert.ok(calls[0].at(-1).includes('statusCheckRollup'));
  assert.ok(!calls[1].at(-1).includes('statusCheckRollup'));
  assert.match(output, /WARN vaibhavarora14\/jobappagent-hosted: statusCheckRollup unavailable/);
  assert.match(output, /Resource not accessible by integration/);
});

test('hosted inventory throws the retry error when the reduced query also fails', async () => {
  const runner = args => { throw new Error(`gh ${args.join(' ')} exited 1: denied`); };
  await assert.rejects(inventoryRepo(HOSTED_REPO, { runner, token: 'test-token' }), /gh pr list .* exited 1: denied/);
});
