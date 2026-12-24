// #221: sources list names its real filters and says it has no text query.
import assert from 'node:assert/strict';
import test from 'node:test';

import { sourcesList } from '../scripts/job-application.mjs';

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

test('the US sample is public, region-scoped and requires employer verification', async () => {
  const filters = { regions: ['north-america'], kinds: ['job-board'], roleFamilies: ['engineering'], requiresSession: false };
  const { sources } = await sourcesList(filters);
  const sample = sources.find(source => source.id === 'thejobsapi-sample');
  assert.equal(sample.jobsUrl, 'https://api.thejobsapi.com/v1/demo/jobs');
  assert.equal(sample.verification, 'direct-employer-or-ats');
  assert.equal(sample.access, 'public');
  const india = await sourcesList({ ...filters, regions: ['india'] });
  assert.ok(!india.sources.some(source => source.id === sample.id));
});
