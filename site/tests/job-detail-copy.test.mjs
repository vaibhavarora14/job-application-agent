import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { NPX_SNIPPET_TAGS } from '../../job-application-agent/scripts/install-source.mjs';
import { buildApplyAgentPrompt, buildApplyCliCommand, buildMcpAddCommand, commandWrapSegments } from '../lib/job-apply-copy.mjs';

const siteRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const NPX_PUBLIC_COMMAND = /npx(?:\s+-y)?\s+job-application-agent(?:@[\w.-]+)?\s+(?:install|status|update|updates(?:\s+(?:enable|disable))?|apply|platforms|mcp)\b[^\n`"]*/g;
const SNIPPET_TAG_SET = new Set(NPX_SNIPPET_TAGS);

test('apply CLI command keeps the full URL and --source=jobs tag for clipboard', () => {
  const url = 'https://job-boards.greenhouse.io/exampleco/jobs/1001';
  assert.equal(buildApplyCliCommand(url), `npx job-application-agent@latest apply ${url} --source=jobs`);
});

test('MCP add command is pinned to @latest and omits --source by design', () => {
  assert.equal(buildMcpAddCommand(), 'claude mcp add job-application-agent -- npx -y job-application-agent@latest mcp');
  assert.match(buildMcpAddCommand(), /job-application-agent@latest mcp$/);
  assert.doesNotMatch(buildMcpAddCommand(), /--source=/);
});

test('command wrapping breaks only at slash runs and whole-word boundaries', () => {
  const apply = 'npx job-application-agent@latest apply https://jobs.ashbyhq.com/Railway/6ddcfe47-6cce-469b-ba6d-4f0e83440c9d --source=jobs';
  const applySegments = commandWrapSegments(apply);
  assert.deepEqual(applySegments, [
    'npx ',
    'job-application-agent@latest ',
    'apply ',
    'https://jobs.ashbyhq.com/',
    'Railway/',
    '6ddcfe47-6cce-469b-ba6d-4f0e83440c9d',
    ' --source=jobs',
  ]);
  assert.equal(applySegments.join(''), apply);

  const mcp = 'claude mcp add job-application-agent -- npx -y job-application-agent@latest mcp';
  const mcpSegments = commandWrapSegments(mcp);
  assert.deepEqual(mcpSegments, [
    'claude ', 'mcp ', 'add ', 'job-application-agent', ' -- npx -y ', 'job-application-agent@latest ', 'mcp',
  ]);
  assert.equal(mcpSegments.join(''), mcp);
});

test('emitted apply, platforms, and site copy commands include a valid --source= tag and @latest (#316)', async () => {
  const url = 'https://jobs.ashbyhq.com/livekit/463e2769-bb85-4429-96a3-3a175eb228cd';
  const apply = buildApplyCliCommand(url);
  const prompt = buildApplyAgentPrompt({ role: 'Senior Product Engineer', company: 'LiveKit', url });
  assert.equal(apply, `npx job-application-agent@latest apply ${url} --source=jobs`);
  assert.match(prompt, /npx job-application-agent@latest install --source=jobs/);
  assert.ok(prompt.includes(`npx job-application-agent@latest apply ${url} --source=jobs`));

  const readme = await readFile(path.join(repoRoot, 'README.md'), 'utf8');
  assert.ok(readme.includes('npx job-application-agent@latest apply <url> --source=readme'));
  assert.ok(readme.includes('npx job-application-agent@latest platforms --source=readme'));
  assert.ok(readme.includes('npx job-application-agent@latest platforms hermes --source=readme'));

  const expectedByPath = new Map([
    ['job-application-agent/platforms.json', 'platforms'],
    ['site/public/llms.txt', 'llms'],
    ['site/lib/job-apply-copy.mjs', 'jobs'],
    ['site/app/page.tsx', 'site'],
    ['site/app/open-source/page.tsx', 'opensource'],
    ['site/app/compare/page.tsx', 'compare'],
  ]);
  const sources = [
    ['README.md', readme],
    ['job-application-agent/platforms.json', await readFile(path.join(repoRoot, 'job-application-agent/platforms.json'), 'utf8')],
    ['site/public/llms.txt', await readFile(path.join(siteRoot, 'public/llms.txt'), 'utf8')],
    ['site/lib/job-apply-copy.mjs', await readFile(path.join(siteRoot, 'lib/job-apply-copy.mjs'), 'utf8')],
    ['site/lib/structured-data.mjs', await readFile(path.join(siteRoot, 'lib/structured-data.mjs'), 'utf8')],
    ['site/lib/live-jobs.mjs', await readFile(path.join(siteRoot, 'lib/live-jobs.mjs'), 'utf8')],
    ...(await readSiteAppSources(path.join(siteRoot, 'app'))),
  ];
  let checked = 0;
  for (const [label, rawText] of sources) {
    // Windows checkouts may use CRLF; normalise so the command regex does not capture a trailing \r.
    const text = rawText.replaceAll('\r\n', '\n');
    const expectedTag = expectedByPath.get(label.replaceAll(path.sep, '/')) ?? null;
    let fileMatches = 0;
    for (const match of text.matchAll(NPX_PUBLIC_COMMAND)) {
      checked += 1;
      fileMatches += 1;
      assert.match(match[0], /^npx(?:\s+-y)?\s+job-application-agent@latest\b/, `${label} must pin @latest: ${match[0]}`);
      const tagMatch = match[0].match(/--source=([a-z]+)/);
      const isMcpServer = /\bmcp\s*$/.test(match[0]);
      if (isMcpServer) {
        assert.match(match[0], /^npx -y job-application-agent@latest mcp$/);
        assert.equal(tagMatch, null, 'MCP server tags its own installs');
      } else {
        assert.ok(tagMatch, `user-facing npx command missing --source= (#316) in ${label}: ${match[0]}`);
        assert.ok(SNIPPET_TAG_SET.has(tagMatch[1]), `unknown --source= tag in ${label}: ${match[0]}`);
        if (expectedTag) {
          assert.equal(tagMatch[1], expectedTag, `${label} expected --source=${expectedTag}: ${match[0]}`);
        }
        if (label === 'README.md' && /\s(?:apply|platforms)\b/.test(match[0])) {
          assert.equal(tagMatch[1], 'readme', `README apply/platforms command expected --source=readme: ${match[0]}`);
        }
      }
    }
    if (expectedTag) {
      assert.ok(fileMatches > 0, `expected at least one tagged npx command in ${label}`);
    }
  }
  assert.ok(checked >= 15, `expected to verify public npx commands, saw ${checked}`);
});

async function readSiteAppSources(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const next = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await readSiteAppSources(next));
    else if (/\.(?:tsx|ts|mjs|js|md|txt)$/.test(entry.name)) {
      files.push([path.relative(repoRoot, next), await readFile(next, 'utf8')]);
    }
  }
  return files;
}
