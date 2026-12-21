// #221: sources list names its real filters and says it has no text query.
import assert from 'node:assert/strict';
import test from 'node:test';

import { readFile } from 'node:fs/promises';

import { knownDiscoverySourceId, sourcesList } from '../scripts/job-application.mjs';
import { SOURCE_KINDS } from '../scripts/source-community-schema.mjs';
import { validateEvent } from '../scripts/telemetry-schema.mjs';

const catalog = JSON.parse(await readFile(new URL('../references/SOURCES.json', import.meta.url), 'utf8'));
const companyBoards = catalog.filter((source) => source.coverageSourceId != null);

test('an unknown source filter lists the allowed keys; a job-search key explains there is no text query', async () => {
  await assert.rejects(sourcesList({ query: 'backend engineer' }), (error) => {
    assert.match(error.message, /^Unknown source filter: query\. Allowed filters: regions, roleFamilies, kinds \(string arrays\) and requiresSession \(Boolean\)/);
    assert.match(error.message, /it has no text query/);
    return true;
  });
  await assert.rejects(sourcesList({ region: ['india'] }), (error) => /Unknown source filter: region\. Allowed filters/.test(error.message) && !/text query/.test(error.message));
  const remote = await sourcesList({ regions: ['remote'] });
  assert.ok(remote.count > 0);
});

// #408: the packaged catalog, including the single-company boards. These tests never use the network.
const BOARD_URLS = [
  /^https:\/\/job-boards\.greenhouse\.io\/[a-z0-9]+$/,
  /^https:\/\/jobs\.ashbyhq\.com\/[A-Za-z0-9.-]+$/,
  /^https:\/\/jobs\.lever\.co\/[a-z0-9-]+$/,
  /^https:\/\/[a-z0-9-]+\.wd\d+\.myworkdayjobs\.com\/[A-Za-z0-9_-]+$/,
];

test('packaged catalog entries have unique ids, canonical HTTPS URLs and known field values', () => {
  const regions = new Set(['global', 'india', 'north-america', 'remote']);
  const kinds = new Set(SOURCE_KINDS);
  assert.equal(new Set(catalog.map((source) => source.id)).size, catalog.length);
  const urls = catalog.map((source) => source.jobsUrl?.toLowerCase()).filter(Boolean);
  assert.equal(new Set(urls).size, urls.length);
  for (const source of catalog) {
    assert.match(source.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.ok(source.name.trim(), source.id);
    assert.ok(kinds.has(source.kind), `${source.id}: ${source.kind}`);
    assert.ok(source.regions.length > 0 && source.regions.every((region) => regions.has(region)), `${source.id}: ${source.regions}`);
    assert.ok(source.roleFamilies.length > 0, source.id);
    assert.equal(typeof source.requiresSession, 'boolean', source.id);
    if (source.jobsUrl === null) {
      assert.ok(['direct-company-careers', 'recruiter-inbound', 'user-supplied-leads'].includes(source.id), source.id);
      continue;
    }
    const url = new URL(source.jobsUrl);
    assert.equal(url.protocol, 'https:', source.id);
    assert.equal(url.username + url.password + url.port + url.hash, '', source.id);
  }
});

test('company boards are public single-company boards on a supported job system', () => {
  assert.ok(companyBoards.length >= 15);
  for (const board of companyBoards) {
    assert.ok(BOARD_URLS.some((pattern) => pattern.test(board.jobsUrl)), `${board.id}: ${board.jobsUrl}`);
    assert.equal(new URL(board.jobsUrl).href, board.jobsUrl, board.id);
    assert.equal(board.kind, 'direct-employer', board.id);
    assert.deepEqual(board.regions, ['india'], board.id);
    assert.equal(board.requiresSession, false, board.id);
    assert.equal(board.access, 'public', board.id);
    assert.equal(board.coverageSourceId, 'direct-company-careers', board.id);
  }
});

test('the india filter returns every company board, and other regions do not', async () => {
  const ids = async (filter) => new Set((await sourcesList(filter)).sources.map((source) => source.id));
  const india = await ids({ regions: ['india'], kinds: ['direct-employer'] });
  const remote = await ids({ regions: ['remote'] });
  for (const board of companyBoards) {
    assert.ok(india.has(board.id), board.id);
    assert.equal(remote.has(board.id), false, board.id);
  }
});

test('a company board id is stored as the one existing direct-company source', () => {
  assert.ok(catalog.some((source) => source.id === 'direct-company-careers' && source.coverageSourceId == null));
  assert.equal(validateEvent({ event: 'source_checked', properties: { sourceId: 'direct-company-careers', status: 'searched', reviewedCount: 1, qualifiedCount: 1 } }).properties.sourceId, 'direct-company-careers');
  for (const board of companyBoards) assert.equal(knownDiscoverySourceId(board.id, 'sourceId'), 'direct-company-careers', board.id);
  assert.throws(() => knownDiscoverySourceId('no-such-board', 'sourceId'), (error) => !/razorpay-careers/.test(error.message));
});
