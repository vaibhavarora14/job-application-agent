import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CloudStateClient, saveCloudConfig } from '../scripts/cloud-state-client.mjs';
import worker, { sha256Hex } from '../../state-worker/src/worker.mjs';
import { createMemoryD1, hasNodeSqlite } from '../../state-worker/tests/d1-mock.mjs';
import { createMemoryR2 } from '../../state-worker/tests/r2-mock.mjs';

const TOKEN = 'test-client-token-with-sufficient-length-cloud';
const sqliteTest = hasNodeSqlite ? test : test.skip;

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'job-agent-cloud-'));
  const stateDir = join(root, 'state');
  const configPath = join(root, 'cloud', 'config.json');
  await mkdir(stateDir, { recursive: true });
  const schema = await readFile(new URL('../../state-worker/migrations/0001_private_state.sql', import.meta.url), 'utf8');
  const DB = createMemoryD1(schema);
  await DB.exec(await readFile(new URL('../../state-worker/migrations/0004_stream_stats_and_read_indexes.sql', import.meta.url), 'utf8'));
  await DB.prepare('INSERT INTO clients (client_id, name, token_hash, created_at) VALUES (?, ?, ?, ?)')
    .bind('client-test', 'Test Client', sha256Hex(TOKEN), new Date().toISOString()).run();
  const bindings = { DB, STATE: createMemoryR2(), STATE_TOKEN: 'legacy', LEGACY_WRITES_DISABLED: '1' };
  const fetchImpl = (input, init) => worker.fetch(new Request(input, init), bindings);
  await saveCloudConfig({ version: 2, url: 'https://state.example.com', token: TOKEN, clientId: 'client-test', clientName: 'Test Client' }, { configPath });
  const client = new CloudStateClient({ stateDir, configPath, fetchImpl });
  return { root, stateDir, configPath, bindings, client };
}

sqliteTest('cloud config and profile cache are owner-only and work without Keychain', async () => {
  const ctx = await setup();
  await ctx.client.putDocument('profile', { name: 'Ada', email: 'ada@example.com' }, 0);
  const profile = await ctx.client.refreshProfileCache();
  assert.equal(profile.name, 'Ada');
  if (process.platform !== 'win32') assert.equal((await stat(ctx.configPath)).mode & 0o777, 0o600);
  const cache = join(ctx.stateDir, 'cloud-profile-cache.json');
  if (process.platform !== 'win32') assert.equal((await stat(cache)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(cache, 'utf8')), profile);
});

sqliteTest('cloud documents refresh the owner-only local caches', async () => {
  const ctx = await setup();
  await ctx.client.putDocument('autonomy', { version: 1, enabled: true, mode: 'routine-auto' }, 0);

  const refreshed = await ctx.client.refreshDocumentCaches();

  assert.equal(refreshed.autonomy.revision, 1);
  assert.equal(JSON.parse(await readFile(join(ctx.stateDir, 'autonomy.json'), 'utf8')).enabled, true);
  if (process.platform !== 'win32') assert.equal((await stat(join(ctx.stateDir, 'autonomy.json'))).mode & 0o777, 0o600);
});

sqliteTest('reconcile dry-run reports the exact union without writing', async () => {
  const ctx = await setup();
  const local = [
    { id: 'app-1', company: 'A', submittedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'app-2', company: 'B', submittedAt: '2026-01-02T00:00:00.000Z' },
  ];
  await writeFile(join(ctx.stateDir, 'applications.ndjson'), `${local.map(JSON.stringify).join('\n')}\n`);
  await ctx.client.appendRecord('applications', local[0], { recordKey: 'app-1', idempotencyKey: 'migration:app-1' });
  const report = await ctx.client.reconcile({ dryRun: true });
  assert.deepEqual(report.streams.applications, { localRows: 2, cloudRows: 1, localOnly: 1, cloudOnly: 0, unionRows: 2 });
  assert.equal((await ctx.bindings.DB.prepare("SELECT COUNT(*) AS count FROM records WHERE stream = 'applications'").first()).count, 1);
});

sqliteTest('reconcile imports local-only rows idempotently and preserves provenance', async () => {
  const ctx = await setup();
  const local = [{ id: 'app-1', company: 'A', submittedAt: '2026-01-01T00:00:00.000Z' }];
  await writeFile(join(ctx.stateDir, 'applications.ndjson'), `${JSON.stringify(local[0])}\n`);
  const first = await ctx.client.reconcile({ dryRun: false, provenance: 'mac-cutover' });
  const second = await ctx.client.reconcile({ dryRun: false, provenance: 'mac-cutover' });
  assert.equal(first.imported, 1);
  assert.equal(second.imported, 0);
  const row = await ctx.bindings.DB.prepare("SELECT provenance FROM records WHERE stream = 'applications'").first();
  assert.equal(row.provenance, 'mac-cutover');
});

sqliteTest('reconcile includes the owner-only discovery review ledger', async () => {
  const ctx = await setup();
  const lead = { type: 'lead-reviewed', roundId: 'round-1', leadId: 'lead-1', disposition: 'duplicate', occurredAt: '2026-01-01T00:00:00.000Z' };
  await writeFile(join(ctx.stateDir, 'discovery.ndjson'), `${JSON.stringify(lead)}\n`);

  const report = await ctx.client.reconcile({ dryRun: false });

  assert.equal(report.streams.discovery.imported ?? report.streams.discovery.localOnly, 1);
  assert.deepEqual((await ctx.client.listStream('discovery'))[0].value, lead);
});

sqliteTest('targeted reconcile only syncs the requested stream', async () => {
  const ctx = await setup();
  await writeFile(join(ctx.stateDir, 'applications.ndjson'), `${JSON.stringify({ id: 'app-1', company: 'A', submittedAt: '2026-01-01T00:00:00.000Z' })}\n`);
  await writeFile(join(ctx.stateDir, 'rounds.ndjson'), `${JSON.stringify({ type: 'started', roundId: 'round-1', requestedCount: 1, occurredAt: '2026-01-01T00:00:00.000Z' })}\n`);
  const report = await ctx.client.reconcile({ dryRun: false, streams: ['rounds'] });
  assert.equal(report.imported, 1);
  assert.ok(report.streams.rounds);
  assert.equal(report.streams.applications, undefined);
  assert.equal((await ctx.bindings.DB.prepare("SELECT COUNT(*) AS count FROM records WHERE stream = 'applications'").first()).count, 0);
  assert.equal((await ctx.bindings.DB.prepare("SELECT COUNT(*) AS count FROM records WHERE stream = 'rounds'").first()).count, 1);
});

sqliteTest('resume download verifies checksum and creates a private path cache', async () => {
  const ctx = await setup();
  const bytes = Buffer.from('%PDF-1.7\ncloud-resume-fixture');
  await ctx.client.putFile('resume.pdf', bytes, 0);
  const result = await ctx.client.fetchResume();
  assert.equal(result.sha256, sha256Hex(bytes));
  if (process.platform !== 'win32') assert.equal((await stat(result.path)).mode & 0o777, 0o600);
  assert.equal(Buffer.from(await readFile(result.path)).equals(bytes), true);
});

sqliteTest('outage queues an already observed append but blocks application intents', async () => {
  const ctx = await setup();
  const offline = new CloudStateClient({ stateDir: ctx.stateDir, configPath: ctx.configPath, fetchImpl: async () => { throw new Error('offline'); } });
  const queued = await offline.appendRecord('outcomes', { id: 'app-1', status: 'interview' }, { recordKey: 'app-1', idempotencyKey: 'outcome:1', queueOnFailure: true });
  assert.equal(queued.queued, true);
  await assert.rejects(() => offline.createIntent({ applicationId: 'app-2', canonicalUrl: 'https://jobs.example/app-2', leaseId: 'lease' }), /cloud state unavailable/i);
});

sqliteTest('reconcile persists per-stream cursors and requests only records after the saved cursor', async () => {
  const ctx = await setup();
  await ctx.client.appendRecord('applications', { id: 'app-1' }, { recordKey: 'app-1', idempotencyKey: 'app-1' });
  await ctx.client.reconcile({ dryRun: false, streams: ['applications'] });
  const cursorPath = join(ctx.stateDir, 'cloud-sync-cursors.json');
  const saved = JSON.parse(await readFile(cursorPath, 'utf8'));
  assert.ok(saved.streams.applications > 0);

  let after;
  const fetchImpl = async (input, init) => {
    const url = new URL(input);
    if (url.pathname === '/v2/streams/applications' && !init?.method) after = url.searchParams.get('after');
    return ctx.client.fetchImpl(input, init);
  };
  const restarted = new CloudStateClient({ stateDir: ctx.stateDir, configPath: ctx.configPath, fetchImpl });
  await restarted.reconcile({ dryRun: false, streams: ['applications'] });
  assert.equal(Number(after), saved.streams.applications);
  if (process.platform !== 'win32') assert.equal((await stat(cursorPath)).mode & 0o777, 0o600);
});

sqliteTest('status reuses the remote status response within its TTL', async () => {
  const ctx = await setup();
  let requests = 0;
  const fetchImpl = async (input, init) => {
    if (new URL(input).pathname === '/v2/status') requests++;
    return ctx.client.fetchImpl(input, init);
  };
  const cached = new CloudStateClient({ stateDir: ctx.stateDir, configPath: ctx.configPath, fetchImpl, statusCacheTtlMs: 60_000 });
  await cached.status();
  const restarted = new CloudStateClient({ stateDir: ctx.stateDir, configPath: ctx.configPath, fetchImpl, statusCacheTtlMs: 60_000 });
  await restarted.status();
  assert.equal(requests, 1);
  await restarted.status({ maxAgeMs: 0 });
  assert.equal(requests, 2);
  if (process.platform !== 'win32') assert.equal((await stat(join(ctx.stateDir, 'cloud-status-cache.json'))).mode & 0o777, 0o600);
});

sqliteTest('reconcile downloads cloud history again when the local stream is missing', async () => {
  const ctx = await setup();
  const first = { id: 'app-1', company: 'A' };
  const truncated = { id: 'app-2', company: 'B' };
  await ctx.client.appendRecord('applications', first, { recordKey: 'app-1', idempotencyKey: 'app-1' });
  await ctx.client.appendRecord('applications', truncated, { recordKey: 'app-2', idempotencyKey: 'app-2' });
  await ctx.client.reconcile({ dryRun: false, streams: ['applications'] });
  await writeFile(join(ctx.stateDir, 'applications.ndjson'), `${JSON.stringify(first)}\n`);

  const report = await ctx.client.reconcile({ dryRun: false, streams: ['applications'] });

  assert.equal(report.streams.applications.cloudOnly, 1);
  const restored = (await readFile(join(ctx.stateDir, 'applications.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(restored, [first, truncated]);
});

sqliteTest('reconcile preserves repeated identical cloud records with distinct idempotency keys', async () => {
  const ctx = await setup();
  const record = { id: 'app-1', company: 'A' };
  await ctx.client.appendRecord('applications', record, { recordKey: 'app-1', idempotencyKey: 'app-1-first' });
  await ctx.client.reconcile({ dryRun: false, streams: ['applications'] });
  await ctx.client.appendRecord('applications', record, { recordKey: 'app-1-copy', idempotencyKey: 'app-1-second' });

  await ctx.client.reconcile({ dryRun: false, streams: ['applications'] });

  const localRows = (await readFile(join(ctx.stateDir, 'applications.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(localRows.length, 2);
  assert.deepEqual(localRows, [record, record]);
});

sqliteTest('reconcile does not upload a duplicate already present in an incremental cloud page', async () => {
  const ctx = await setup();
  const record = { id: 'app-1', company: 'A' };
  await ctx.client.appendRecord('applications', record, { recordKey: 'app-1-first', idempotencyKey: 'app-1-first' });
  await writeFile(join(ctx.stateDir, 'applications.ndjson'), `${JSON.stringify(record)}\n`);
  await ctx.client.reconcile({ dryRun: false, streams: ['applications'] });
  await ctx.client.appendRecord('applications', record, { recordKey: 'app-1-copy', idempotencyKey: 'app-1-second' });
  await writeFile(join(ctx.stateDir, 'applications.ndjson'), `${JSON.stringify(record)}\n${JSON.stringify(record)}\n`);

  const report = await ctx.client.reconcile({ dryRun: false, streams: ['applications'] });

  assert.equal(report.streams.applications.localOnly, 0);
  assert.equal(report.imported, 0);
  assert.equal((await ctx.bindings.DB.prepare("SELECT COUNT(*) AS count FROM records WHERE stream = 'applications'").first()).count, 2);
});

sqliteTest('cloud export refreshes document inventory instead of using cached status', async () => {
  const ctx = await setup();
  await ctx.client.status();
  await ctx.client.putDocument('profile', { name: 'Ada' }, 0);

  const restarted = new CloudStateClient({ stateDir: ctx.stateDir, configPath: ctx.configPath, fetchImpl: ctx.client.fetchImpl });
  const exportedPath = join(ctx.root, 'cloud-export.json');
  await restarted.exportTo(exportedPath);

  const exported = JSON.parse(await readFile(exportedPath, 'utf8'));
  assert.deepEqual(exported.documents.profile.value, { name: 'Ada' });
});

sqliteTest('bare reconciliation does not mark document caches fresh', async () => {
  const ctx = await setup();
  await ctx.client.putDocument('profile', { name: 'Ada' }, 0);

  await ctx.client.reconcile({ dryRun: false });

  assert.equal(await ctx.client.reconcileFresh(), false);
  await ctx.client.refreshDocumentCaches();
  await ctx.client.markPrepared();
  assert.equal(await ctx.client.reconcileFresh(), true);
});
