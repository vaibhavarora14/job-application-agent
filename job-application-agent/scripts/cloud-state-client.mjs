import { ACCOUNTING_CAPABILITY, stableJson, validateDelivery, validateLead } from './application-accounting.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { restrictMode } from './file-mode.mjs';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';

export const CLOUD_STREAM_FILES = Object.freeze({
  applications: 'applications.ndjson',
  outcomes: 'outcomes.ndjson',
  rounds: 'rounds.ndjson',
  discovery: 'discovery.ndjson',
  delivery: 'delivery.ndjson',
  attention: 'attention.ndjson',
  reviews: 'reviews.ndjson',
  friction: 'friction.ndjson',
});

const CLOUD_DOCUMENT_FILES = Object.freeze({
  profile: 'cloud-profile-cache.json',
  autonomy: 'autonomy.json',
});

const FORBIDDEN_KEYS = /^(password|passwd|cookie|cookies|mfa|mfaCode|totp|ssn|passport|aadhaar|governmentId|governmentID|nationalId|sessionCookie|browserCookies|credential|credentials)$/i;

export function defaultCloudConfigPath(home = homedir()) {
  if (platform() === 'darwin') return join(home, 'Library', 'Application Support', 'job-application-agent-cloud', 'config.json');
  if (platform() === 'win32') return join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'job-application-agent-cloud', 'config.json');
  return join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'job-application-agent', 'cloud.json');
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function scanForbidden(value, depth = 0) {
  if (depth > 8 || value == null) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = scanForbidden(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== 'object') return null;
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.test(key)) return key;
    const found = scanForbidden(item, depth + 1);
    if (found) return found;
  }
  return null;
}

async function ensurePrivateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await restrictMode(path, 0o700);
}

async function privateWrite(path, contents) {
  await ensurePrivateDirectory(dirname(path));
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, contents, { mode: 0o600 });
  await rename(temporary, path);
  await restrictMode(path, 0o600);
}

async function fileExists(path) {
  try { await stat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

export async function saveCloudConfig(input, { configPath = defaultCloudConfigPath() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Cloud configuration must be a JSON object.');
  const url = String(input.url ?? '').replace(/\/+$/, '');
  const token = String(input.token ?? '');
  if (!/^https:\/\//i.test(url)) throw new Error('Cloud URL must use HTTPS.');
  if (token.length < 32) throw new Error('Cloud token must be at least 32 characters.');
  const config = {
    version: 2,
    url,
    token,
    ...(input.clientId ? { clientId: String(input.clientId) } : {}),
    ...(input.clientName ? { clientName: String(input.clientName) } : {}),
    configuredAt: new Date().toISOString(),
  };
  await privateWrite(configPath, `${JSON.stringify(config, null, 2)}\n`);
  return { ...config, token: tokenSuffix(token) };
}

export async function enableCloudUpdateGuard({ home = homedir(), agentHome = process.env.JOB_APPLICATION_AGENT_HOME } = {}) {
  const root = agentHome || join(home, '.agents');
  const path = join(root, 'job-application-agent', 'install.json');
  let config;
  try { config = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { guarded: false, reason: 'managed-install-not-found' }; throw error; }
  const required = new Set(config.requiredCapabilities ?? []);
  required.add('cloud-state-v2');
  required.add(ACCOUNTING_CAPABILITY);
  await privateWrite(path, `${JSON.stringify({ ...config, requiredCapabilities: [...required].sort() }, null, 2)}\n`);
  return { guarded: true, capability: 'cloud-state-v2' };
}

function tokenSuffix(token) {
  return token.length >= 4 ? `****${token.slice(-4)}` : '****';
}

export async function loadCloudConfig({ configPath = defaultCloudConfigPath(), optional = false } = {}) {
  try {
    const value = JSON.parse(await readFile(configPath, 'utf8'));
    const url = String(value.url ?? '').replace(/\/+$/, '');
    const token = String(value.token ?? '');
    if (!/^https:\/\//i.test(url) || token.length < 24) throw new Error('Cloud configuration is malformed.');
    return { ...value, url, token };
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    if (error.code === 'ENOENT') throw new Error(`Cloud configuration is missing at ${configPath}. Run cloud configure --stdin.`);
    throw error;
  }
}

async function responseError(response) {
  try { return (await response.json()).error ?? `HTTP ${response.status}`; } catch { return `HTTP ${response.status}`; }
}

export class CloudStateClient {
  constructor({ stateDir, configPath = defaultCloudConfigPath(), fetchImpl = fetch, statusCacheTtlMs = 60_000 } = {}) {
    if (!stateDir) throw new Error('stateDir is required.');
    this.stateDir = stateDir;
    this.configPath = configPath;
    this.fetchImpl = fetchImpl;
    this.statusCacheTtlMs = statusCacheTtlMs;
    this.statusCache = null;
  }

  async config(optional = false) {
    return loadCloudConfig({ configPath: this.configPath, optional });
  }

  async configured() {
    return (await this.config(true))?.version === 2;
  }

  async request(path, init = {}) {
    const config = await this.config();
    if (config.version !== 2) throw new Error('Cloud configuration uses the retired whole-file protocol. Run cloud configure --stdin with a v2 client credential.');
    let response;
    try {
      response = await this.fetchImpl(`${config.url}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${config.token}`, ...(init.headers ?? {}) },
      });
    } catch (error) {
      throw new Error(`Cloud state unavailable: ${error.message}`);
    }
    if (!response.ok) throw new Error(`Cloud state request failed (${response.status}): ${await responseError(response)}`);
    return response;
  }

  async status({ maxAgeMs = this.statusCacheTtlMs } = {}) {
    const config = await this.config(true);
    if (!config) return { configured: false, backend: 'local', pendingLocalWrites: 0 };
    const backend = hash(`${config.url}:${config.token}`);
    const now = Date.now();
    if (maxAgeMs > 0 && this.statusCache?.backend === backend && now - this.statusCache.at < maxAgeMs) {
      const pending = await this.pendingWrites();
      return { ...this.statusCache.value, pendingLocalWrites: pending.length };
    }
    const statusPath = join(this.stateDir, 'cloud-status-cache.json');
    if (maxAgeMs > 0) {
      try {
        const cached = JSON.parse(await readFile(statusPath, 'utf8'));
        if (cached.version === 1 && cached.backend === backend && Number.isFinite(cached.at) && now - cached.at >= 0 && now - cached.at < maxAgeMs && cached.value && typeof cached.value === 'object') {
          this.statusCache = { backend, at: cached.at, value: cached.value };
          const pending = await this.pendingWrites();
          return { ...cached.value, pendingLocalWrites: pending.length };
        }
      } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    }
    const pending = await this.pendingWrites();
    const remote = await (await this.request('/v2/status')).json();
    const value = { configured: true, url: config.url, configuredClient: { id: config.clientId ?? null, name: config.clientName ?? null, token: tokenSuffix(config.token) }, ...remote };
    this.statusCache = { backend, at: now, value };
    await privateWrite(statusPath, `${JSON.stringify({ version: 1, backend, at: now, value })}\n`);
    return { ...value, pendingLocalWrites: pending.length };
  }

  async reconcileFresh(maxAgeMs = 60_000) {
    const config = await this.config(true);
    if (!config) return false;
    const backend = hash(`${config.url}:${config.token}`);
    try {
      const cached = JSON.parse(await readFile(join(this.stateDir, 'cloud-sync-cursors.json'), 'utf8'));
      return cached.backend === backend && Number.isFinite(cached.reconciledAt) && Date.now() - cached.reconciledAt >= 0 && Date.now() - cached.reconciledAt < maxAgeMs;
    } catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return false; throw error; }
  }

  async requireAccounting() {
    const config = await this.config(true);
    if (!config) return;
    const backend = hash(`${config.url}:${config.token}`);
    try {
      const status = await this.status();
      if (!status.configured) return;
      if (!status.capabilities?.includes(ACCOUNTING_CAPABILITY)) throw new Error('Private backend upgrade required: application-accounting-v1 is missing.');
      await ensurePrivateDirectory(this.stateDir);
      await privateWrite(join(this.stateDir, 'cloud-accounting-capability.json'), JSON.stringify({ supported: true, backend }));
    } catch (error) {
      if (!/^Cloud state unavailable:/.test(error.message)) throw error;
      try { if (JSON.parse(await readFile(join(this.stateDir, 'cloud-accounting-capability.json'), 'utf8')).backend === backend) return; } catch {}
      throw error;
    }
  }

  async getDocument(name) {
    const response = await this.request(`/v2/documents/${encodeURIComponent(name)}`);
    return response.json();
  }

  async putDocument(name, value, revision) {
    const forbidden = scanForbidden(value);
    if (forbidden) throw new Error(`Cloud document contains forbidden field: ${forbidden}`);
    const response = await this.request(`/v2/documents/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'if-match': String(revision) },
      body: JSON.stringify({ value }),
    });
    return response.json();
  }

  async putDocumentCurrent(name, value) {
    let revision = 0;
    try { revision = (await this.getDocument(name)).revision; }
    catch (error) { if (!/\(404\)/.test(error.message)) throw error; }
    return this.putDocument(name, value, revision);
  }

  async listStream(stream, { after = 0 } = {}) {
    const records = [];
    let cursor = Math.max(0, Number(after) || 0);
    do {
      const page = await (await this.request(`/v2/streams/${encodeURIComponent(stream)}?after=${cursor}&limit=1000`)).json();
      records.push(...page.records);
      if (page.nextCursor === cursor || page.records.length === 0) break;
      cursor = page.nextCursor;
    } while (true);
    return records;
  }

  async appendRecord(stream, value, { recordKey, idempotencyKey, occurredAt, provenance = 'live', queueOnFailure = false } = {}) {
    const forbidden = scanForbidden(value);
    if (forbidden) throw new Error(`Cloud record contains forbidden field: ${forbidden}`);
    const payload = {
      recordKey: String(recordKey ?? value?.id ?? value?.roundId ?? randomUUID()),
      idempotencyKey: String(idempotencyKey ?? `${stream}:${hash(stableJson(value))}`),
      occurredAt: occurredAt ?? value?.occurredAt ?? value?.submittedAt ?? new Date().toISOString(),
      provenance,
      value,
    };
    try {
      return await (await this.request(`/v2/streams/${encodeURIComponent(stream)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })).json();
    } catch (error) {
      if (!queueOnFailure) throw error;
      await this.queueWrite({ type: 'append-record', stream, payload, queuedAt: new Date().toISOString() });
      return { queued: true, error: 'cloud_unavailable' };
    }
  }

  async appendRecordBatch(stream, records) {
    if (!Array.isArray(records) || records.length < 1 || records.length > 100) throw new Error('Cloud record batch must contain 1 to 100 records.');
    const response = await this.request(`/v2/streams/${encodeURIComponent(stream)}/batch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ records }) });
    return response.json();
  }

  async queueWrite(event) {
    await ensurePrivateDirectory(this.stateDir);
    const path = join(this.stateDir, 'cloud-pending.ndjson');
    await appendFile(path, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    await restrictMode(path, 0o600);
  }

  async pendingWrites() {
    const events = await readNdjson(join(this.stateDir, 'cloud-pending.ndjson'));
    const receipts = new Set((await readNdjson(join(this.stateDir, 'cloud-pending-receipts.ndjson'))).map(event => event.key));
    return events.filter(event => !receipts.has(hash(stableJson(event))));
  }

  async flushAccountingWrites(stream) {
    if (!['delivery','discovery'].includes(stream)) return;
    for (const event of (await this.pendingWrites()).filter(event => event.type === 'append-record' && event.stream === stream)) {
      await this.appendRecord(stream, event.payload.value, { ...event.payload, queueOnFailure: false });
      const receipt = { key: hash(stableJson(event)) };
      const path = join(this.stateDir, 'cloud-pending-receipts.ndjson');
      await appendFile(path, `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
      await restrictMode(path, 0o600);
    }
  }

  async putFile(name, bytes, revision) {
    const body = Buffer.from(bytes);
    const response = await this.request(`/v2/files/${encodeURIComponent(name)}`, { method: 'PUT', headers: { 'content-type': name.endsWith('.pdf') ? 'application/pdf' : 'application/json', 'if-match': String(revision), 'x-content-sha256': hash(body) }, body });
    return response.json();
  }

  async putFileCurrent(name, bytes) {
    let revision = 0;
    try {
      const status = await this.status({ maxAgeMs: 0 });
      revision = status.files?.find((file) => file.name === name)?.revision ?? 0;
    } catch (error) { if (!/\(404\)/.test(error.message)) throw error; }
    return this.putFile(name, bytes, revision);
  }

  async fetchResume() {
    const response = await this.request('/v2/files/resume.pdf');
    const bytes = Buffer.from(await response.arrayBuffer());
    const expected = response.headers.get('x-sha256');
    const actual = hash(bytes);
    if (!expected || expected !== actual) throw new Error('Cloud resume checksum verification failed.');
    if (!bytes.subarray(0, 4).equals(Buffer.from('%PDF'))) throw new Error('Cloud resume is not a PDF.');
    const path = join(this.stateDir, 'resume.pdf');
    await privateWrite(path, bytes);
    return { path, sha256: actual, bytes: bytes.length };
  }

  async refreshProfileCache() {
    const document = await this.getDocument('profile');
    await privateWrite(join(this.stateDir, 'cloud-profile-cache.json'), `${JSON.stringify(document.value)}\n`);
    return document.value;
  }

  async refreshDocumentCaches() {
    const refreshed = {};
    for (const [name, filename] of Object.entries(CLOUD_DOCUMENT_FILES)) {
      let document;
      try { document = await this.getDocument(name); }
      catch (error) { if (/\(404\)/.test(error.message)) continue; throw error; }
      await privateWrite(join(this.stateDir, filename), `${JSON.stringify(document.value)}\n`);
      refreshed[name] = { revision: document.revision, updatedAt: document.updatedAt ?? null };
    }
    return refreshed;
  }

  async acquireLease() {
    return (await this.request('/v2/leases/application-run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'acquire' }) })).json();
  }

  async renewLease(leaseId) {
    return (await this.request('/v2/leases/application-run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'renew', leaseId }) })).json();
  }

  async releaseLease(leaseId) {
    return (await this.request('/v2/leases/application-run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'release', leaseId }) })).json();
  }

  async createIntent(value) {
    await this.requireAccounting();
    return (await this.request('/v2/intents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) })).json();
  }

  async confirmRetry(intentId, delivery, leaseId) {
    await this.requireAccounting();
    return (await this.request(`/v2/intents/${encodeURIComponent(intentId)}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ delivery, leaseId }) })).json();
  }

  async markIntentSentUnverified(intentId, leaseId) {
    return (await this.request(`/v2/intents/${encodeURIComponent(intentId)}/sent-unverified`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ leaseId }) })).json();
  }

  async confirmIntent(intentId, application, leaseId, idempotencyKey) {
    return (await this.request(`/v2/intents/${encodeURIComponent(intentId)}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ application, leaseId, idempotencyKey }) })).json();
  }

  async reconcile({ dryRun = true, provenance = 'local-reconcile', streams = null } = {}) {
    await this.requireAccounting();
    const report = { dryRun, streams: {}, imported: 0, downloaded: 0 };
    const selected = streams == null
      ? Object.entries(CLOUD_STREAM_FILES)
      : streams.map((stream) => {
          const filename = CLOUD_STREAM_FILES[stream];
          if (!filename) throw new Error(`Unknown cloud stream: ${stream}.`);
          return [stream, filename];
        });
    const cursors = await this.readSyncCursors();
    // A correction removes a row from the visible stream and decrements this
    // server-maintained count. Compare it with the prior count before trusting a
    // cursor, otherwise late corrections can hide recovered/transmitted records.
    const currentStatus = dryRun ? null : await this.status({ maxAgeMs: 0 });
    const currentCounts = new Map((currentStatus?.streams ?? []).map((row) => [row.stream, Number(row.rows)]));
    for (const [stream, filename] of selected) {
      if (!dryRun) await this.flushAccountingWrites(stream);
      const normalize = value => stream === 'delivery' ? validateDelivery(value) : stream === 'discovery' && value.version === 1 && value.type === 'lead-reviewed' ? validateLead(value) : value;
      let local = (await readNdjson(join(this.stateDir, filename))).map(normalize);
      const previousCount = Number(cursors.rowCounts?.[stream]);
      const currentCount = currentCounts.has(stream) ? currentCounts.get(stream) : (Array.isArray(currentStatus?.streams) ? 0 : undefined);
      const correctionDetected = Number.isFinite(previousCount) && Number.isFinite(currentCount) && currentCount < previousCount;
      const previouslySyncedLocal = new Map(Object.entries(cursors.localHashes?.[stream] ?? {}));
      const localCounts = multiset(local);
      const missingLocalRows = [...previouslySyncedLocal].some(([recordHash, count]) => (localCounts.get(recordHash) ?? 0) < Number(count));
      const savedCursor = Number(cursors.streams?.[stream] ?? 0);
      const fullReconcile = dryRun || correctionDetected || missingLocalRows || !savedCursor;
      const startingCursor = fullReconcile ? 0 : savedCursor;
      if (correctionDetected) delete cursors.localHashes[stream];
      if (fullReconcile) delete cursors.cloudHashes[stream];
      const cloudRecords = await this.listStream(stream, { after: startingCursor });
      let cloud = cloudRecords.map((record) => normalize(record.value));
      if (['delivery','discovery'].includes(stream)) {
        const ids = new Map();
        for (const value of [...local, ...cloud].filter(v => v.version === 1 && (stream === 'delivery' || v.type === 'lead-reviewed'))) {
          if (ids.has(value.id) && stableJson(ids.get(value.id)) !== stableJson(value)) throw new Error('Conflicting accounting event ID during cloud reconciliation.');
          ids.set(value.id, value);
        }
        const unique = values => values.filter((value,index) => value.version !== 1 || (stream === 'discovery' && value.type !== 'lead-reviewed') || values.findIndex(other => other.id === value.id && other.version === 1) === index);
        local = unique(local); cloud = unique(cloud);
      }
      const cloudCounts = multiset(cloud);
      // The page may be incremental, while a first reconcile is a full listing.
      // Treat either observed cloud values or values recorded as previously synced
      // as known; otherwise a fresh cursor file re-uploads legacy local rows.
      const knownCloud = new Map(previouslySyncedLocal);
      for (const [recordHash, count] of cloudCounts) knownCloud.set(recordHash, Math.max(Number(knownCloud.get(recordHash) ?? 0), count));
      const localOnly = multisetDifference(local, dryRun ? cloudCounts : knownCloud);
      const priorCloudCounts = fullReconcile
        ? new Map()
        : new Map(Object.entries(cursors.cloudHashes?.[stream] ?? cursors.localHashes?.[stream] ?? {}));
      const totalCloudCounts = new Map(priorCloudCounts);
      for (const [recordHash, count] of cloudCounts) {
        totalCloudCounts.set(recordHash, (totalCloudCounts.get(recordHash) ?? 0) + count);
      }
      const missingCloudCounts = new Map([...totalCloudCounts].map(([recordHash, count]) => [
        recordHash,
        Math.max(0, count - (localCounts.get(recordHash) ?? 0)),
      ]));
      const cloudOnly = [];
      for (const [index, value] of cloud.entries()) {
        const recordHash = key(value);
        const missing = missingCloudCounts.get(recordHash) ?? 0;
        if (missing > 0) {
          cloudOnly.push({ value, index });
          missingCloudCounts.set(recordHash, missing - 1);
        }
      }
      let insertedRows = 0;
      report.streams[stream] = { localRows: local.length, cloudRows: cloud.length, localOnly: localOnly.length, cloudOnly: cloudOnly.length, unionRows: local.length + cloudOnly.length };
      if (!dryRun) {
        const prepared = localOnly.map(({ value, index }) => ({
          recordKey: String(value?.id ?? value?.roundId ?? value?.applicationId ?? `${stream}-${index}`),
          idempotencyKey: value.version === 1 && (stream === 'delivery' || (stream === 'discovery' && value.type === 'lead-reviewed')) ? `accounting:${value.id}` : `reconcile:${hash(stableJson(value))}:${index}`,
          occurredAt: value?.occurredAt ?? value?.submittedAt ?? new Date().toISOString(),
          provenance,
          value,
        }));
        for (let offset = 0; offset < prepared.length; offset += 100) {
          const result = await this.appendRecordBatch(stream, prepared.slice(offset, offset + 100));
          report.imported += result.inserted;
          insertedRows += result.inserted;
        }
        if (cloudOnly.length) {
          await ensurePrivateDirectory(this.stateDir);
          const path = join(this.stateDir, filename);
          for (const { value } of cloudOnly) await appendFile(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
          await restrictMode(path, 0o600);
          report.downloaded += cloudOnly.length;
        }
        if (cloudRecords.length) cursors.streams[stream] = Math.max(startingCursor, ...cloudRecords.map(record => Number(record.sequence) || 0));
        if (Number.isFinite(currentCount)) cursors.rowCounts[stream] = currentCount + insertedRows;
        const syncedCounts = new Map(Object.entries(cursors.localHashes[stream] ?? {}));
        for (const [recordHash, count] of multiset([...local, ...cloudOnly.map(({ value }) => value)])) {
          syncedCounts.set(recordHash, Math.max(Number(syncedCounts.get(recordHash) ?? 0), count));
        }
        cursors.localHashes[stream] = Object.fromEntries(syncedCounts);
        cursors.cloudHashes[stream] = Object.fromEntries(totalCloudCounts);
        await this.writeSyncCursors(cursors);
      }
    }
    return report;
  }

  async markPrepared() {
    const cursors = await this.readSyncCursors();
    cursors.reconciledAt = Date.now();
    await this.writeSyncCursors(cursors);
  }

  async readSyncCursors() {
    const config = await this.config(true);
    const backend = config ? hash(`${config.url}:${config.token}`) : null;
    const path = join(this.stateDir, 'cloud-sync-cursors.json');
    try {
      const value = JSON.parse(await readFile(path, 'utf8'));
      if (value.backend === backend && value.streams && typeof value.streams === 'object') return { ...value, rowCounts: value.rowCounts ?? {}, localHashes: value.localHashes ?? {}, cloudHashes: value.cloudHashes ?? {} };
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { version: 1, backend, streams: {}, rowCounts: {}, localHashes: {}, cloudHashes: {} };
  }

  async writeSyncCursors(value) {
    await privateWrite(join(this.stateDir, 'cloud-sync-cursors.json'), `${JSON.stringify(value)}\n`);
  }

  async exportTo(path) {
    const status = await this.status({ maxAgeMs: 0 });
    const documents = {};
    for (const item of status.documents ?? []) documents[item.name] = await this.getDocument(item.name);
    const streams = {};
    for (const stream of Object.keys(CLOUD_STREAM_FILES)) streams[stream] = await this.listStream(stream);
    const outreach = status.capabilities?.includes('outreach-tracking-v1') ? {
      snapshot: await (await this.request('/v2/outreach/snapshot')).json(),
      deletionManifest: await (await this.request('/v2/outreach/deletions')).json(),
    } : undefined;
    const output = path ?? join(this.stateDir, `cloud-export-${new Date().toISOString().replaceAll(':', '-')}.json`);
    await privateWrite(output, `${JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), backend: status.backend, documents, streams, files: status.files ?? [], ...(outreach ? { outreach } : {}) })}\n`);
    return { path: output, documents: Object.keys(documents).length, records: Object.values(streams).reduce((sum, rows) => sum + rows.length, 0) };
  }
}

async function readNdjson(path) {
  try { return (await readFile(path, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function key(value) {
  return stableJson(value);
}

function multiset(values) {
  const counts = new Map();
  for (const value of values) counts.set(key(value), (counts.get(key(value)) ?? 0) + 1);
  return counts;
}

function multisetDifference(values, otherCounts) {
  const remaining = new Map(otherCounts);
  const result = [];
  values.forEach((value, index) => {
    const itemKey = key(value);
    const count = remaining.get(itemKey) ?? 0;
    if (count > 0) remaining.set(itemKey, count - 1);
    else result.push({ value, index });
  });
  return result;
}

export async function readCachedCloudProfile(stateDir) {
  try { return JSON.parse(await readFile(join(stateDir, 'cloud-profile-cache.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
