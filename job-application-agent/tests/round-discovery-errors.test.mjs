import assert from 'node:assert/strict';
import test from 'node:test';

import { validateLead } from '../scripts/application-accounting.mjs';
import {
  knownDiscoverySourceId,
  normalizeRoundStartInput,
  normalizeSourceCoverage,
  skillErrorProperties,
  suggestDiscoverySourceIds,
} from '../scripts/job-application.mjs';

test('unknown lead source IDs suggest close catalog IDs and point at sources list (#296)', () => {
  assert.throws(
    () => knownDiscoverySourceId('linkdin', 'lead.sourceId'),
    (error) => {
      assert.match(error.message, /^lead\.sourceId must match a packaged or community source ID\./);
      assert.match(error.message, /Did you mean linkedin-jobs-feed/);
      assert.match(error.message, /Run `sources list` for all ids\./);
      const props = skillErrorProperties(error, 'round');
      assert.equal(props.errorCode, 'invalid_input');
      assert.equal(props.fieldLabel, 'lead.sourceId');
      return true;
    },
  );
  assert.ok(suggestDiscoverySourceIds('linkdin').includes('linkedin-jobs-feed'));
  assert.equal(knownDiscoverySourceId('linkedin', 'lead.sourceId'), 'linkedin-jobs-feed');
  assert.equal(knownDiscoverySourceId('linkedin-jobs-feed', 'lead.sourceId'), 'linkedin-jobs-feed');
  assert.equal(knownDiscoverySourceId('community-jobs-feed', 'coverage.sourceId'), 'community-jobs-feed');
  assert.equal(knownDiscoverySourceId('community-0123456789abcdef', 'lead.sourceId'), 'community-0123456789abcdef');
});

test('round source folds query and notes into evidence and lists allowed keys (#296)', () => {
  const fromQuery = normalizeSourceCoverage({
    roundId: 'round-1',
    sourceId: 'indeed',
    status: 'searched',
    query: 'senior product engineer remote',
  });
  assert.equal(fromQuery.evidence, 'senior product engineer remote');

  const combined = normalizeSourceCoverage({
    roundId: 'round-1',
    sourceId: 'indeed',
    status: 'searched',
    evidence: 'Reviewed current listings.',
    query: 'staff engineer india remote',
    notes: 'No visa-sponsored roles.',
  });
  assert.equal(combined.evidence, 'Reviewed current listings.\nstaff engineer india remote\nNo visa-sponsored roles.');

  assert.throws(
    () => normalizeSourceCoverage({
      roundId: 'round-1',
      sourceId: 'indeed',
      status: 'searched',
      evidence: 'e'.repeat(1990),
      query: 'q'.repeat(20),
    }),
    (error) => {
      assert.match(error.message, /coverage\.evidence, query, and notes together must be no longer than 2000 characters/);
      assert.match(error.message, /nothing was recorded/);
      assert.doesNotMatch(error.message, /e{10,}/);
      const props = skillErrorProperties(error, 'round');
      assert.equal(props.errorCode, 'invalid_input');
      return true;
    },
  );

  assert.throws(
    () => normalizeSourceCoverage({
      roundId: 'round-1',
      sourceId: 'indeed',
      status: 'searched',
      evidence: 'Reviewed current listings.',
      discoverySource: 'linkedin',
    }),
    (error) => {
      assert.match(error.message, /^Unknown source coverage property: discoverySource\. Allowed: /);
      for (const key of ['roundId', 'sourceId', 'status', 'evidence', 'query', 'notes', 'applicationIds', 'blocker']) {
        assert.match(error.message, new RegExp(`\\b${key}\\b`));
      }
      return true;
    },
  );
});

test('round start with roundId or id explains how to resume (#296)', () => {
  const started = normalizeRoundStartInput({ requestedCount: 8, startedAt: '2026-11-19T12:00:00Z' });
  assert.equal(started.requestedCount, 8);
  assert.equal(started.startedAt, '2026-11-19T12:00:00Z');

  assert.throws(
    () => normalizeRoundStartInput({ requestedCount: 8, roundId: 'round-already-started' }),
    /round start creates a new round and returns its id; to continue an existing round use `round status <round-id>`\. Allowed: requestedCount, startedAt\./,
  );
  assert.throws(
    () => normalizeRoundStartInput({ requestedCount: 8, id: 'round-already-started' }),
    /round start creates a new round and returns its id/,
  );
  assert.throws(
    () => normalizeRoundStartInput({ requestedCount: 8, discoverySource: 'linkedin' }),
    /Unknown round property: discoverySource\. Allowed: requestedCount, startedAt\./,
  );
  assert.equal(normalizeRoundStartInput({ targetCount: 7 }).requestedCount, 7);
  assert.equal(normalizeRoundStartInput({ requestedCount: 7, targetCount: 7 }).requestedCount, 7);
  assert.throws(
    () => normalizeRoundStartInput({ requestedCount: 7, targetCount: 8 }),
    /round\.requestedCount and round\.targetCount must match when both are present/,
  );
});

test('discovery enum aliases map to catalog IDs only when a single source matches', () => {
  assert.equal(knownDiscoverySourceId('linkedin', 'job.discoverySourceId'), 'linkedin-jobs-feed');
  assert.equal(knownDiscoverySourceId('direct-company', 'job.discoverySourceId'), 'direct-company-careers');
  assert.equal(knownDiscoverySourceId('hacker-news', 'job.discoverySourceId'), 'hacker-news-who-is-hiring');
  assert.equal(knownDiscoverySourceId('hn', 'job.discoverySourceId'), 'hacker-news-who-is-hiring');
  assert.equal(knownDiscoverySourceId('twitter', 'job.discoverySourceId'), 'x-hiring-feed');
  assert.throws(
    () => knownDiscoverySourceId('yc', 'job.discoverySourceId'),
    /Did you mean yc-company-directory, yc-work-at-a-startup/,
  );
});

test('unknown lead fields list the allowed accounting keys (#296)', () => {
  assert.throws(
    () => validateLead({
      roundId: 'round-1',
      sourceId: 'indeed',
      url: 'https://example.com/jobs/123',
      company: 'Example',
      disposition: 'qualified',
      evidence: 'Active posting.',
      notes: 'put this on evidence',
    }),
    /Unknown accounting field: notes\. Allowed: version, type, id, roundId, sourceId, url, company, role, employerJobId, disposition, observedAt, evidence, applicationId, supersedes\./,
  );
  assert.throws(
    () => validateLead(42),
    (error) => {
      assert.match(error.message, /Accounting event must be a single JSON object with allowed fields:/);
      assert.match(error.message, /roundId, sourceId, url, company, role, employerJobId, disposition, observedAt, evidence/);
      assert.match(error.message, /Supported batch commands accept a JSON array of these objects/);
      return true;
    },
  );
});
