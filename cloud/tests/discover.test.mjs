import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import test from 'node:test';

import { discoverBoards } from '../src/discover/index.mjs';
import { openDb } from '../src/db.mjs';
import { queuedCounts } from '../src/queue.mjs';
import { startRound } from '../src/round.mjs';
import { saveProfile } from '../src/skill.mjs';
import { isolatedEnv, sampleExtras, sampleProfile } from './helpers.mjs';

test('discover upserts jobs from mocked board APIs and enqueues assess once', async (t) => {
  const env = await isolatedEnv(t);
  await writeFile(env.CLOUD_BOARDS_PATH, JSON.stringify([
    { channel: 'greenhouse', slug: 'acme', company: 'Acme' },
    { channel: 'lever', slug: 'broken', company: 'Broken' },
  ]));
  const fetchImpl = async (url) => {
    if (String(url).includes('greenhouse')) {
      return {
        ok: true,
        json: async () => ({
          jobs: [{
            id: 99,
            title: 'Senior Product Engineer',
            content: '<p>TypeScript remote</p>',
            absolute_url: 'https://job-boards.greenhouse.io/acme/jobs/99',
            location: { name: 'Remote' },
            questions: [{ id: 'first_name', label: 'First Name' }],
          }],
        }),
      };
    }
    return { ok: false, status: 500 };
  };
  const first = await discoverBoards({ fetchImpl, env, roundId: 'round-1' });
  assert.equal(first.inserted, 1);
  assert.equal(first.found, 1);
  assert.equal(first.errors.length, 1);
  const second = await discoverBoards({ fetchImpl, env, roundId: 'round-1' });
  assert.equal(second.inserted, 0);
  const jobs = openDb(env).prepare('SELECT * FROM jobs').all();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].application_channel, 'greenhouse');
  assert.match(jobs[0].questions_json, /First Name/);
  const assessJobs = queuedCounts(env).filter((row) => row.type === 'assess');
  assert.equal(assessJobs.reduce((sum, row) => sum + row.n, 0), 1);
});

test('a round of N does not enqueue thousands of assess jobs', async (t) => {
  const env = await isolatedEnv(t);
  await writeFile(env.CLOUD_BOARDS_PATH, JSON.stringify([
    { channel: 'greenhouse', slug: 'acme', company: 'Acme' },
  ]));
  const jobs = Array.from({ length: 80 }, (_, i) => ({
    id: 2000 + i,
    title: `Senior Product Engineer ${i}`,
    content: '<p>TypeScript remote</p>',
    absolute_url: `https://job-boards.greenhouse.io/acme/jobs/${2000 + i}`,
    location: { name: 'Remote' },
  }));
  const fetchImpl = async () => ({ ok: true, json: async () => ({ jobs }) });
  const round = startRound(2, env);
  const result = await discoverBoards({
    fetchImpl,
    env,
    roundId: round.id,
    count: round.requestedCount,
  });
  const assessN = queuedCounts(env)
    .filter((row) => row.type === 'assess')
    .reduce((sum, row) => sum + row.n, 0);
  assert.equal(assessN, 10);
  assert.equal(result.inserted, 10);
  assert.equal(result.assessEnqueued, 10);
  assert.ok(result.found >= 80);
});

test('discover prefers engineering titles over Acquisition Manager when a senior backend profile exists', async (t) => {
  const env = await isolatedEnv(t);
  saveProfile({
    ...sampleProfile,
    roleFamilies: ['backend', 'full-stack'],
    seniority: ['senior', 'staff'],
    skills: ['TypeScript', 'Node.js', 'PostgreSQL'],
    targetLocations: ['Remote', 'India'],
    workModes: ['remote', 'hybrid'],
  }, sampleExtras, '/tmp/resume.pdf', env);
  await writeFile(env.CLOUD_BOARDS_PATH, JSON.stringify([
    { channel: 'greenhouse', slug: 'airbnb', company: 'Airbnb' },
    { channel: 'greenhouse', slug: 'gitlab', company: 'GitLab' },
  ]));
  const fetchImpl = async (url) => {
    const href = String(url);
    if (href.includes('/airbnb/')) {
      return {
        ok: true,
        json: async () => ({
          jobs: Array.from({ length: 12 }, (_, i) => ({
            id: 100 + i,
            title: i % 2 === 0 ? 'Acquisition Manager' : 'Acquisition Manager, New Markets',
            content: '<p>Own partner acquisition. Sales quota. Remote.</p>',
            absolute_url: `https://job-boards.greenhouse.io/airbnb/jobs/${100 + i}`,
            location: { name: 'Remote' },
          })),
        }),
      };
    }
    if (href.includes('/gitlab/')) {
      return {
        ok: true,
        json: async () => ({
          jobs: [
            {
              id: 88,
              title: 'Senior Backend Engineer',
              content: '<p>TypeScript Node.js PostgreSQL remote full-stack platform.</p>',
              absolute_url: 'https://job-boards.greenhouse.io/gitlab/jobs/88',
              location: { name: 'Remote' },
            },
            {
              id: 89,
              title: 'Staff Software Engineer, Full-Stack',
              content: '<p>TypeScript React Node.js remote India.</p>',
              absolute_url: 'https://job-boards.greenhouse.io/gitlab/jobs/89',
              location: { name: 'Remote, India' },
            },
          ],
        }),
      };
    }
    return { ok: false, status: 500 };
  };
  const round = startRound(2, env);
  const result = await discoverBoards({
    fetchImpl,
    env,
    roundId: round.id,
    count: round.requestedCount,
  });
  assert.equal(result.found, 14);
  assert.equal(result.assessEnqueued, 10);
  const titles = openDb(env).prepare('SELECT title FROM jobs').all().map((row) => row.title);
  assert.ok(titles.includes('Senior Backend Engineer'));
  assert.ok(titles.includes('Staff Software Engineer, Full-Stack'));
  assert.ok(!titles.every((title) => /acquisition manager/i.test(title)));
  assert.ok(titles.some((title) => /backend|full-stack|software engineer/i.test(title)));
});
