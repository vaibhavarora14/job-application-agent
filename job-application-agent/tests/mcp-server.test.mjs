import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runCli } from '../../installer/src/cli.mjs';
import { createMcpTools, LATEST_PROTOCOL_VERSION, MAX_MESSAGE_CHARS, runMcpServer, SUPPORTED_PROTOCOL_VERSIONS } from '../../installer/src/mcp-server.mjs';
import { ASSESSMENT_DECISIONS_FILE } from '../scripts/routine-gates.mjs';

const bin = fileURLToPath(new URL('../../bin/job-application-agent.mjs', import.meta.url));
const TOOL_NAMES = ['status', 'platforms_list', 'platform_guide', 'community_jobs', 'first_job_guide', 'apply_review_prompt'];

const feedJob = (overrides = {}) => ({
  jobId: 'community-job-abcdef1234567890',
  url: 'https://jobs.ashbyhq.com/fixture/12345678-1234-4123-8123-123456789abc',
  company: 'Fixture Labs',
  role: 'Senior Product Engineer',
  applicationChannel: 'ashby',
  discoverySource: 'job-board',
  providerUrl: 'https://jobs.ashbyhq.com/fixture',
  firstSeenAt: '2026-08-24T00:00:00.000Z',
  lastSeenAt: '2026-08-24T00:00:00.000Z',
  contributionCount: 2,
  ...overrides,
});

const FEED = {
  version: 1,
  jobs: [
    feedJob(),
    feedJob({
      jobId: 'community-job-abcdef1234567891',
      url: 'https://jobs.lever.co/sample/22345678-1234-4123-8123-123456789abc',
      company: 'Sample Co',
      role: 'Data Analyst',
      applicationChannel: 'lever',
      providerUrl: 'https://jobs.lever.co/sample',
    }),
  ],
  nextCursor: 'next-page',
};

async function sandbox(t) {
  const root = await mkdtemp(join(tmpdir(), 'jaa-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentHome = join(root, '.agents');
  const stateDir = join(root, 'state');
  return { root, agentHome, stateDir, env: { JOB_APPLICATION_AGENT_STATE_DIR: stateDir } };
}

async function writeInstall(agentHome, config) {
  const dir = join(agentHome, 'job-application-agent');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'install.json'), JSON.stringify(config));
}

/** Contents of every file below `root`, so a test can show that nothing changed. */
async function tree(root) {
  const files = {};
  for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) {
    const file = join(entry.parentPath ?? entry.path, entry.name);
    files[file] = entry.isFile() ? await readFile(file, 'utf8') : null;
  }
  return files;
}

const refuseFetch = async () => { throw new Error('this test must not fetch'); };

/** Drive the real server over in-memory streams. Never reaches the network or the real home. */
function connect(box, { fetch = refuseFetch } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const logs = [];
  const waiting = [];
  const received = [];
  let buffer = '';
  output.setEncoding('utf8');
  output.on('data', (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const next = waiting.shift();
      if (next) next(message);
      else received.push(message);
    }
  });
  const done = runMcpServer({
    input,
    output,
    version: '9.9.9',
    homeDir: box.root,
    agentHome: box.agentHome,
    env: box.env,
    endpoint: 'https://relay.invalid',
    fetch,
    log: (message) => logs.push(message),
  });
  let lastId = 0;
  const next = () => (received.length ? Promise.resolve(received.shift()) : new Promise((resolve) => { waiting.push(resolve); }));
  const raw = (text) => { input.write(text); return next(); };
  const request = (method, params) => raw(`${JSON.stringify({ jsonrpc: '2.0', id: ++lastId, method, ...(params === undefined ? {} : { params }) })}\n`);
  return {
    logs,
    write: (bytes) => input.write(bytes),
    raw,
    request,
    notify: (method, params) => input.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`),
    initialize: (protocolVersion = LATEST_PROTOCOL_VERSION) => request('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '0' } }),
    call: async (name, args) => (await request('tools/call', { name, ...(args === undefined ? {} : { arguments: args }) })).result,
    close: async () => { input.end(); await done; assert.deepEqual(received, []); },
  };
}

test('initialize negotiates the protocol version and the handshake completes', async (t) => {
  const box = await sandbox(t);
  for (const requested of [...SUPPORTED_PROTOCOL_VERSIONS, '1999-01-01']) {
    const client = connect(box);
    const response = await client.initialize(requested);
    assert.equal(response.jsonrpc, '2.0');
    assert.equal(response.id, 1);
    assert.equal(response.result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : '2025-06-18');
    assert.deepEqual(response.result.capabilities, { tools: { listChanged: false } });
    assert.equal(response.result.serverInfo.name, 'job-application-agent');
    assert.equal(response.result.serverInfo.version, '9.9.9');
    client.notify('notifications/initialized');
    // The notification gets no reply, so the next message is the ping response.
    assert.deepEqual(await client.request('ping'), { jsonrpc: '2.0', id: 2, result: {} });
    await client.close();
  }
});

test('initialize without a protocol version is an invalid-params error', async (t) => {
  const client = connect(await sandbox(t));
  assert.equal((await client.request('initialize', {})).error.code, -32602);
  assert.equal((await client.request('initialize')).error.code, -32602);
  await client.close();
});

test('tools/list returns described, read-only tools with object schemas', async (t) => {
  const client = connect(await sandbox(t));
  await client.initialize();
  const { tools } = (await client.request('tools/list')).result;
  assert.deepEqual(tools.map((tool) => tool.name), TOOL_NAMES);
  for (const tool of tools) {
    assert.ok(tool.description.length > 40, tool.name);
    assert.equal(tool.inputSchema.type, 'object', tool.name);
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
    assert.equal(tool.annotations.destructiveHint, false, tool.name);
    assert.equal(tool.annotations.openWorldHint, tool.name === 'community_jobs', tool.name);
    assert.deepEqual(Object.keys(tool).sort(), ['annotations', 'description', 'inputSchema', 'name']);
  }
  await client.close();
});

test('no tool can submit, send, fill, or change an approval gate', () => {
  const tools = createMcpTools();
  // A new tool has to be added to this list on purpose.
  assert.deepEqual(tools.map((tool) => tool.name), TOOL_NAMES);
  const capable = /submit|send|fill|email|message|outreach|draft|handoff|autonomy|grant|approve|confirm|intent|lease|record|ledger|install|update|enable|disable|upload|browser|open|write|set/i;
  for (const tool of tools) {
    assert.doesNotMatch(tool.name, capable, tool.name);
    for (const name of Object.keys(tool.inputSchema.properties)) assert.doesNotMatch(name, capable, `${tool.name}.${name}`);
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
  }
  assert.deepEqual(tools.filter((tool) => /apply/i.test(tool.name)).map((tool) => tool.name), ['apply_review_prompt']);
});

test('apply_review_prompt returns the review-mode prompt and nothing that authorizes a submit', async (t) => {
  const box = await sandbox(t);
  const before = await tree(box.root);
  const client = connect(box);
  await client.initialize();
  const url = 'https://jobs.lever.co/sample/22345678-1234-4123-8123-123456789abc';
  const result = await client.call('apply_review_prompt', { url });
  assert.equal(result.isError, undefined);
  const [{ type, text }] = result.content;
  assert.equal(type, 'text');
  assert.match(text, /review mode \(do not submit until I approve\)/);
  assert.match(text, /Never auto-submit\. Review mode stays on\./);
  assert.ok(text.includes(`URL: ${url}`));
  assert.doesNotMatch(text, /liveApply|LIVE_APPLY/);
  const cli = await runCli(['apply', url], { homeDir: box.root, agentHome: box.agentHome, env: {}, log: () => {}, launchPrompt: true });
  assert.ok(text.startsWith(cli.prompt), 'same prompt as the apply command');
  await client.close();
  assert.match(client.logs.join('\n'), /\[LIVE_APPLY\]/, 'the URL gate ran and logged off stdout');
  assert.deepEqual(await tree(box.root), before);
});

test('apply_review_prompt rejects non-HTTPS, credentialed, and malformed URLs without echoing them', async (t) => {
  const client = connect(await sandbox(t));
  await client.initialize();
  for (const [url, expected] of [
    ['http://jobs.example.com/role', /must be HTTPS/],
    ['file:///etc/passwd', /must be HTTPS/],
    ['javascript:alert(1)', /must be HTTPS/],
    ['https://user:hunter2@jobs.example.com/role', /must not include username or password/],
    ['https://user@jobs.example.com/role', /must not include username or password/],
    ['not-a-url', /Invalid apply URL/],
  ]) {
    const result = await client.call('apply_review_prompt', { url });
    assert.equal(result.isError, true, url);
    assert.match(result.content[0].text, expected, url);
    assert.ok(!result.content[0].text.includes(url), url);
    assert.doesNotMatch(result.content[0].text, /do not submit until I approve/);
  }
  await client.close();
  assert.doesNotMatch(client.logs.join('\n'), /hunter2/);
});

test('status reports only install facts and consumes no auto-update notice', async (t) => {
  const box = await sandbox(t);
  let client = connect(box);
  await client.initialize();
  const missing = JSON.parse((await client.call('status')).content[0].text);
  assert.equal(missing.installed, false);
  assert.equal(missing.installedVersion, null);
  assert.equal(missing.serverVersion, '9.9.9');
  assert.match(missing.installCommand, /npx job-application-agent@latest install/);
  await client.close();

  await writeInstall(box.agentHome, { installed: true, installedVersion: '3.0.0', automaticUpdates: true, requiredCapabilities: ['outreach-tracking-v1'] });
  const before = await tree(box.root);
  client = connect(box);
  await client.initialize();
  // Some clients send a placeholder argument to tools that take none.
  const installed = JSON.parse((await client.call('status', { random_string: '' })).content[0].text);
  assert.deepEqual(installed, { installed: true, installedVersion: '3.0.0', serverVersion: '9.9.9', automaticUpdates: true });
  await client.close();
  assert.deepEqual(await tree(box.root), before);
});

test('platforms_list and platform_guide serve the packaged guides', async (t) => {
  const client = connect(await sandbox(t));
  await client.initialize();
  const { platforms } = JSON.parse((await client.call('platforms_list')).content[0].text);
  assert.deepEqual(platforms.map((item) => item.id), ['hermes', 'grok', 'openclaw']);
  const guide = (await client.call('platform_guide', { id: 'hermes' })).content[0].text;
  assert.equal(guide, await runCli(['platforms', 'hermes'], { output: () => {} }));
  const unknown = await client.call('platform_guide', { id: 'constructor' });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Available: hermes, grok, openclaw/);
  await client.close();
});

test('community_jobs reads one page of the feed anonymously and filters it', async (t) => {
  const box = await sandbox(t);
  const before = await tree(box.root);
  const requests = [];
  const client = connect(box, {
    fetch: async (url, options) => { requests.push({ url: String(url), options }); return Response.json(FEED); },
  });
  await client.initialize();
  const jobs = async (args) => JSON.parse((await client.call('community_jobs', args)).content[0].text);

  const all = await jobs();
  assert.equal(all.jobs.length, 2);
  assert.equal(all.entriesRead, 2);
  assert.equal(all.nextCursor, 'next-page');
  assert.equal(requests[0].url, 'https://relay.invalid/v1/jobs?limit=50');
  assert.equal(requests[0].options.method, undefined);
  assert.deepEqual(requests[0].options.headers, { accept: 'application/json' });
  assert.equal(requests[0].options.body, undefined);

  assert.deepEqual((await jobs({ limit: 5, cursor: 'abc' })).jobs.length, 2);
  assert.equal(requests[1].url, 'https://relay.invalid/v1/jobs?limit=5&cursor=abc');
  assert.deepEqual((await jobs({ query: 'fixture ENGINEER' })).jobs.map((job) => job.company), ['Fixture Labs']);
  assert.deepEqual((await jobs({ applicationChannel: 'lever' })).jobs.map((job) => job.company), ['Sample Co']);
  const none = await jobs({ query: 'engineer', applicationChannel: 'lever', cursor: null });
  assert.deepEqual(none, { jobs: [], entriesRead: 2, nextCursor: 'next-page' });
  await client.close();
  assert.deepEqual(await tree(box.root), before);
});

test('community_jobs reports an unreachable feed as a tool error and recovers on the next call', async (t) => {
  let attempt = 0;
  const client = connect(await sandbox(t), {
    fetch: async () => {
      attempt += 1;
      if (attempt === 1) throw new TypeError('fetch failed');
      if (attempt === 2) return Response.json({ error: 'rate_limited' }, { status: 429 });
      if (attempt === 3) return Response.json({ version: 1, jobs: [{ jobId: 'bad' }] });
      return Response.json(FEED);
    },
  });
  await client.initialize();
  for (let i = 0; i < 3; i += 1) {
    const result = await client.call('community_jobs');
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /unavailable/);
  }
  assert.equal((await client.call('community_jobs')).isError, undefined);
  await client.close();
});

test('first_job_guide walks an install to review-each and stops once a job is assessed', async (t) => {
  const box = await sandbox(t);
  let client = connect(box);
  await client.initialize();
  const uninstalled = (await client.call('first_job_guide')).content[0].text;
  assert.match(uninstalled, /not installed on this machine/);
  assert.match(uninstalled, /Do not auto-submit/);
  await client.close();

  await writeInstall(box.agentHome, { installed: true, installedVersion: '3.0.0', automaticUpdates: false });
  client = connect(box);
  await client.initialize();
  const pending = (await client.call('first_job_guide')).content[0].text;
  assert.match(pending, /^No job has been scored yet\. Get one job scored in this sitting\./);
  assert.match(pending, /Next step: import the résumé/);
  assert.match(pending, /Then score one job right away/);
  assert.match(pending, /run that one job in review-each/);

  await mkdir(box.stateDir, { recursive: true });
  await writeFile(join(box.stateDir, ASSESSMENT_DECISIONS_FILE), JSON.stringify({ version: 1, jobs: { private_key: { decision: 'review', score: 81 } } }));
  const before = await tree(box.root);
  const assessed = (await client.call('first_job_guide')).content[0].text;
  assert.match(assessed, /already been assessed/);
  assert.match(assessed, /stop before Submit/);
  assert.doesNotMatch(assessed, /private_key|81/);
  await client.close();
  assert.deepEqual(await tree(box.root), before);
});

test('unknown methods, unknown tools, and bad params are JSON-RPC errors', async (t) => {
  const client = connect(await sandbox(t));
  await client.initialize();
  const unknown = await client.request('resources/list');
  assert.equal(unknown.error.code, -32601);
  assert.equal(unknown.result, undefined);
  for (const params of [
    undefined,
    [],
    {},
    { name: 7 },
    { name: 'submit_application' },
    { name: 'toString' },
    { name: 'platform_guide' },
    { name: 'platform_guide', arguments: 'hermes' },
    { name: 'platform_guide', arguments: { id: null } },
    { name: 'platform_guide', arguments: { id: 1 } },
    { name: 'platform_guide', arguments: { id: 'hermes', extra: true } },
    { name: 'community_jobs', arguments: { limit: 0 } },
    { name: 'community_jobs', arguments: { limit: 101 } },
    { name: 'community_jobs', arguments: { limit: 1.5 } },
    { name: 'community_jobs', arguments: { limit: '10' } },
    { name: 'community_jobs', arguments: { applicationChannel: 'nope' } },
    { name: 'apply_review_prompt', arguments: { url: '' } },
    { name: 'apply_review_prompt', arguments: { url: `https://jobs.example.com/${'a'.repeat(2048)}` } },
  ]) {
    const response = await client.request('tools/call', params);
    assert.equal(response.error?.code, -32602, JSON.stringify(params));
    assert.equal(response.result, undefined);
  }
  await client.close();
});

test('malformed input gets a JSON-RPC error and the session keeps working', async (t) => {
  const client = connect(await sandbox(t));
  await client.initialize();
  assert.deepEqual(await client.raw('{not json}\n'), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  for (const [line, id] of [
    ['42', null],
    ['null', null],
    ['{"id":5,"method":"ping"}', 5],
    ['{"jsonrpc":"1.0","id":"a","method":"ping"}', 'a'],
    ['{"jsonrpc":"2.0","id":6}', 6],
    ['{"jsonrpc":"2.0","id":null,"method":"ping"}', null],
    ['{"jsonrpc":"2.0","id":{},"method":"ping"}', null],
    ['[]', null],
    ['[{"jsonrpc":"2.0","id":1,"method":"ping"}]', null],
  ]) {
    const response = await client.raw(`${line}\n`);
    assert.equal(response.error?.code, -32600, line);
    assert.equal(response.id, id, line);
  }
  assert.equal((await client.raw(`"${'x'.repeat(MAX_MESSAGE_CHARS + 1)}"\n`)).error.code, -32600);
  // Blank lines, stray responses, and notifications (even of a callable method) get no reply.
  const pong = await client.raw([
    '', '\r',
    '{"jsonrpc":"2.0","id":9,"result":{}}',
    '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"status"}}',
    '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}',
    '{"jsonrpc":"2.0","id":"last","method":"ping"}\r', '',
  ].join('\n'));
  assert.deepEqual(pong, { jsonrpc: '2.0', id: 'last', result: {} });
  await client.close();
});

test('messages survive chunk boundaries inside a character and a raw U+2028', async (t) => {
  const client = connect(await sandbox(t));
  const bytes = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 'é ', method: 'ping' })}\n`);
  assert.ok(bytes.includes(Buffer.from(' ')), 'the separator is sent raw');
  const split = bytes.indexOf(Buffer.from('é')) + 1;
  client.write(bytes.subarray(0, split));
  assert.equal((await client.raw(bytes.subarray(split))).id, 'é ');
  await client.close();
});

test('a final request without a newline is answered before the server stops', async (t) => {
  const client = connect(await sandbox(t), { fetch: async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); return Response.json(FEED); } });
  const response = client.raw(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'community_jobs' } }));
  await client.close();
  assert.equal(JSON.parse((await response).result.content[0].text).jobs.length, 2);
});

test('batches are answered only for protocol versions that define them', async (t) => {
  const client = connect(await sandbox(t));
  await client.initialize('2025-03-26');
  const responses = await client.raw('[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","method":"notifications/initialized"},{"jsonrpc":"2.0","id":2,"method":"nope"}]\n');
  assert.deepEqual(responses.map((item) => [item.id, item.error?.code]), [[1, undefined], [2, -32601]]);
  await client.close();
});

test('the server stops quietly when the client closes its read side', async (t) => {
  const box = await sandbox(t);
  const input = new PassThrough();
  const output = new PassThrough();
  const done = runMcpServer({ input, output, homeDir: box.root, agentHome: box.agentHome, env: box.env, fetch: refuseFetch, log: () => {} });
  output.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  await done;
  assert.equal(input.destroyed, true);
});

test('the mcp command takes no arguments and passes the install locations through', async (t) => {
  const box = await sandbox(t);
  const calls = [];
  const options = { packageVersion: '3.0.0', homeDir: box.root, agentHome: box.agentHome, env: box.env, output: () => {}, serveMcp: async (value) => { calls.push(value); } };
  await runCli(['mcp', '--source=readme'], options);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].version, '3.0.0');
  assert.equal(calls[0].agentHome, box.agentHome);
  await assert.rejects(runCli(['mcp', 'extra'], options), /Usage:/);
  assert.equal(calls.length, 1);
});

test('the npm bin speaks only JSON-RPC on stdout and exits when stdin closes', async (t) => {
  const box = await sandbox(t);
  await writeInstall(box.agentHome, { installed: true, installedVersion: '3.0.0', automaticUpdates: true });
  const before = await tree(box.root);
  const child = spawn(process.execPath, [bin, 'mcp'], {
    env: {
      ...process.env,
      HOME: box.root,
      USERPROFILE: box.root,
      APPDATA: join(box.root, 'AppData'),
      JOB_APPLICATION_AGENT_HOME: box.agentHome,
      JOB_APPLICATION_AGENT_STATE_DIR: box.stateDir,
      JOB_APPLICATION_AGENT_TELEMETRY_DISABLED: '1',
      JOB_APPLICATION_AGENT_CLOUD_CONFIG: join(box.root, 'no-cloud.json'),
      // Unroutable: connections are refused on this machine, so nothing leaves it.
      JOB_APPLICATION_AGENT_SOURCE_COMMUNITY_URL: 'http://127.0.0.1:9',
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  const requests = [
    ['initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } }],
    ['tools/list'],
    ['tools/call', { name: 'status' }],
    ['tools/call', { name: 'platforms_list' }],
    ['tools/call', { name: 'platform_guide', arguments: { id: 'grok' } }],
    ['tools/call', { name: 'community_jobs' }],
    ['tools/call', { name: 'first_job_guide' }],
    ['tools/call', { name: 'apply_review_prompt', arguments: { url: 'https://jobs.example.com/boards/acme/jobs/123' } }],
  ];
  child.stdin.end(requests.map(([method, params], index) => `${JSON.stringify({ jsonrpc: '2.0', id: index + 1, method, params })}\n`).join(''));
  assert.equal(await exited, 0, stderr);
  assert.ok(stdout, `missing stdout; stderr: ${stderr}`);
  const responses = stdout.trimEnd().split('\n').map((line) => JSON.parse(line)).sort((a, b) => a.id - b.id);
  assert.deepEqual(responses.map((item) => item.id), requests.map((_, index) => index + 1));
  for (const item of responses) assert.equal(item.error, undefined, JSON.stringify(item));
  assert.deepEqual(responses[1].result.tools.map((tool) => tool.name), TOOL_NAMES);
  assert.equal(responses[5].result.isError, true);
  assert.doesNotMatch(stdout + stderr, /Automatic updates are ON/);
  const after = await tree(box.root);
  delete after[join(box.stateDir, 'telemetry.json')];
  delete after[box.stateDir];
  assert.deepEqual(after, before);
});

test('server.json matches the npm package that the registry entry points at', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  const server = JSON.parse(await readFile(new URL('../../server.json', import.meta.url), 'utf8'));
  assert.equal(server.name, 'io.github.vaibhavarora14/job-application-agent');
  assert.equal(manifest.mcpName, server.name);
  assert.equal(server.version, manifest.version);
  assert.ok(server.description.length <= 100);
  const [entry] = server.packages;
  assert.equal(entry.registryType, 'npm');
  assert.equal(entry.identifier, manifest.name);
  assert.equal(entry.version, manifest.version);
  assert.deepEqual(entry.transport, { type: 'stdio' });
  assert.deepEqual(entry.packageArguments, [{ type: 'positional', value: 'mcp' }]);
});


test('MCP first run records a closed source and preserves it across launches', async (t) => {
  const box = await sandbox(t);
  const events = [];
  const telemetryFetch = async (url, request) => {
    if (url.endsWith('/v1/install')) return Response.json({ installationId: '11111111-1111-4111-8111-111111111111', token: 'signed-token', expiresAt: '2099-01-01T00:00:00Z' }, { status: 201 });
    events.push(JSON.parse(request.body));
    return Response.json({ ok: true }, { status: 202 });
  };
  const options = { homeDir: box.root, agentHome: box.agentHome, env: box.env, telemetryFetch, telemetryEndpoint: 'https://relay.invalid', serveMcp: async () => {} };
  await runCli(['mcp'], options);
  const file = join(box.stateDir, 'telemetry.json');
  const first = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(first.firstRunSource, 'mcp');
  await runCli(['mcp'], options);
  const second = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(second.firstRunSource, 'mcp');
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'installation_started');
  assert.equal(events[0].installSource, 'mcp');
  assert.doesNotMatch(JSON.stringify(second), new RegExp(box.root));
});


test('MCP does not relabel existing state or send when opted out', async (t) => {
  const box = await sandbox(t);
  await mkdir(box.stateDir, { recursive: true });
  await writeFile(join(box.stateDir, 'existing-state'), 'private');
  let calls = 0;
  const options = { homeDir: box.root, agentHome: box.agentHome, env: box.env, telemetryFetch: async () => { calls++; throw new Error('unexpected'); }, serveMcp: async () => {} };
  await runCli(['mcp'], options);
  assert.equal(JSON.parse(await readFile(join(box.stateDir, 'telemetry.json'), 'utf8')).firstRunSource, undefined);
  assert.equal(calls, 0);
  const disabled = await sandbox(t);
  await runCli(['mcp'], { ...options, homeDir: disabled.root, agentHome: disabled.agentHome, env: { ...disabled.env, JOB_APPLICATION_AGENT_TELEMETRY_DISABLED: '1' } });
  assert.equal(JSON.parse(await readFile(join(disabled.stateDir, 'telemetry.json'), 'utf8')).firstRunSource, undefined);
  assert.equal(calls, 0);
});
