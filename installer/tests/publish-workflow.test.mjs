import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const workflowUrl = new URL('../../.github/workflows/publish-npm.yml', import.meta.url);

test('npm publishing requires a published release and skips versions already on the registry', async () => {
  const workflow = await readFile(workflowUrl, 'utf8');

  assert.match(workflow, /release:\s*\n\s+types:\s*\[published\]/);
  assert.doesNotMatch(workflow, /push:\s*\n\s+branches:\s*\[main\]/);
  assert.match(workflow, /id-token:\s*write/);
  assert.match(workflow, /if:\s*github\.event\.release\.prerelease == false/);
  assert.match(workflow, /fetch-depth:\s*0/);
  assert.match(workflow, /git fetch --no-tags origin main:refs\/remotes\/origin\/main/);
  assert.match(workflow, /git merge-base --is-ancestor "\$GITHUB_SHA" (?:refs\/remotes\/)?origin\/main/);
  const checkoutIndex = workflow.indexOf('uses: actions/checkout@');
  const ancestryGuardIndex = workflow.indexOf('name: Verify release commit belongs to main');
  const setupNodeIndex = workflow.indexOf('uses: actions/setup-node@');
  assert.ok(checkoutIndex < ancestryGuardIndex, 'the ancestry guard must run after checkout');
  assert.ok(ancestryGuardIndex < setupNodeIndex, 'the ancestry guard must run before setup and dependency installation');
  assert.match(workflow, /RELEASE_TAG:\s*\$\{\{ github\.event\.release\.tag_name \}\}/);
  assert.equal(workflow.match(/github\.event\.release\.tag_name/g)?.length, 1, 'release tag expressions belong only in env');
  assert.match(workflow, /"\$RELEASE_TAG"/);
  assert.match(workflow, /v\$\(node -p/);
  assert.match(workflow, /npm view [^\n]+version/);
  assert.match(workflow, /publish_needed/);
  assert.match(workflow, /if: steps\.version-check\.outputs\.publish_needed == 'true'/);
  assert.match(workflow, /npm publish --access public/);
  assert.doesNotMatch(workflow, /NPM_TOKEN|NODE_AUTH_TOKEN/);
});

test('the MCP Registry listing publishes after npm with GitHub OIDC and a verified, pinned mcp-publisher', async () => {
  const workflow = await readFile(workflowUrl, 'utf8');
  const job = workflow.slice(workflow.indexOf('\n  mcp-registry:'));

  assert.ok(job.length > 1, 'mcp-registry job exists');
  assert.match(job, /needs:\s*publish/);
  assert.match(job, /id-token:\s*write/);
  assert.match(job, /MCP_PUBLISHER_VERSION:\s*v\d+\.\d+\.\d+/);
  assert.doesNotMatch(job, /releases\/latest/);
  assert.match(job, /cosign verify-blob/);
  assert.match(job, /require\('\.\/server\.json'\)\.version/);
  assert.match(job, /mcp-publisher login github-oidc/);
  assert.match(job, /mcp-publisher publish/);
  assert.ok(job.indexOf('cosign verify-blob') < job.indexOf('mcp-publisher login'), 'verify the binary before using it');
  assert.ok(job.indexOf('npm view') < job.indexOf('mcp-publisher publish'), 'wait for npm before publishing to the registry');
  assert.match(job, /registry\.modelcontextprotocol\.io\/v0\/servers\/\$\{name\}\/versions\/\$\{version\}/);
  assert.match(job, /if: steps\.registry-check\.outputs\.publish_needed == 'true'\r?\n\s+run: \.\/mcp-publisher publish/);
  assert.doesNotMatch(job, /secrets\.|MCP_GITHUB_TOKEN|GITHUB_TOKEN/);
});
