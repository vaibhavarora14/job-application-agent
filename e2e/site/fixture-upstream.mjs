// Local stand-in for the telemetry relay's public read endpoints, so the E2E run never
// calls production. Serves a fixed live-jobs feed built from real location records
// (data/job-locations.json) plus one hostile role whose text tries to break out of
// the JobPosting <script> block.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const locations = JSON.parse(await readFile(new URL('../../site/data/job-locations.json', import.meta.url), 'utf8'));
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const CHANNELS = [[/ashbyhq/, 'ashby'], [/greenhouse/, 'greenhouse'], [/lever\.co/, 'lever'], [/workable/, 'workable']];

export const HOSTILE_ROLE = 'Engineer \u2028</script><script>window.__e2ePwned=1</script> & "Ops" <!-- x';

function wire(record, overrides = {}) {
  return {
    jobId: record.jobId,
    url: record.url,
    company: record.company,
    role: record.role,
    applicationChannel: CHANNELS.find(([host]) => host.test(record.url))?.[1] ?? 'company',
    providerUrl: record.url,
    firstSeenAt: iso(now - 20 * 86400000),
    lastSeenAt: iso(now - 2 * 86400000),
    contributionCount: 3,
    livenessStatus: 'open',
    lastCheckedAt: iso(now - 5 * 3600000),
    closedAt: null,
    ...overrides,
  };
}

const pick = (predicate) => locations.records.find(predicate);
const remote = pick((r) => r.workplace === 'remote' && r.countryCodes?.length);
const onsite = pick((r) => r.workplace === 'onsite' && r.places?.length);
const hybrid = pick((r) => r.workplace === 'hybrid' && r.places?.length && r.jobId !== onsite?.jobId);
const hostileBase = pick((r) => r.workplace === 'remote' && r.countryCodes?.length && r.jobId !== remote?.jobId);
if (!remote || !onsite || !hybrid || !hostileBase) throw new Error('job-locations.json no longer has the fixture shapes the E2E run needs');

export const FIXTURE_JOBS = {
  remote: wire(remote),
  onsite: wire(onsite),
  hybrid: wire(hybrid),
  hostile: wire(hostileBase, { company: 'R&D <Co>', role: HOSTILE_ROLE }),
  // No location record at all: must render a page but no JobPosting.
  noLocation: wire({ jobId: 'community-job-00000000000000e2', url: 'https://careers.example.com/e2e', company: 'Nowhere Co', role: 'Location Unknown Engineer' }),
};
const feed = Object.values(FIXTURE_JOBS);

export function startFixtureUpstream(port = 0) {
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    requests.push(`${req.method} ${url.pathname}`);
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    if (url.pathname === '/v1/jobs/live' || url.pathname === '/v1/jobs') {
      const start = Number(url.searchParams.get('cursor') ?? 0);
      const body = { version: 1, jobs: feed.slice(start, start + 100), nextCursor: start + 100 < feed.length ? String(start + 100) : null, meta: { newestLastCheckedAt: iso(now - 5 * 3600000) } };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      return;
    }
    // Community stats are optional for rendering; answer like an unavailable upstream.
    res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"fixture"}');
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, port: server.address().port, requests })));
}

if (process.argv[1] && new URL(import.meta.url).pathname === new URL(`file://${process.argv[1]}`).pathname) {
  const { port } = await startFixtureUpstream(Number(process.env.FIXTURE_PORT ?? 8788));
  process.stdout.write(`fixture upstream on http://127.0.0.1:${port}\n`);
}
