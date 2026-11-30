// CPU of the first request on a cold isolate, in workerd (issue #288: Workers Free = 10 ms).
//
//   npm run build && npm run bench:cold -- [--samples=5] [--json] [--check[=10]] [path ...]
//
// Every sample starts a fresh workerd (through Miniflare, installed with wrangler), sends
// exactly one request to the built Worker and reads the CPU time workerd used for it from
// /proc (Linux only). That includes Miniflare's simulated Cache API and bindings, which run
// in the same process and which Cloudflare does not bill to the Worker, so `io` is the same
// measurement for a stub Worker that only does the request's I/O, and `net` = cpu - io.
//
//   prerender   the Worker finds the build-time documents (scripts/prerender-pages.mjs)
//   ssr         it does not (a role added after the build; every page before #288)
//   warm-colo   the open-job index is already in the Cache API, as after any earlier job page
//   cold-colo   empty Cache API: the index is built from the relay
//
// Local CPU is not billed CPU, but it is the same engine running the same bundle: compare
// rows, and use --check to fail when a prerendered document's median net exceeds the limit.
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jobSlug, validateLiveJobs } from '../lib/live-jobs.mjs';
import { renderPrerenderedFiles } from './prerender-pages.mjs';

const DIST = new URL('../dist/', import.meta.url);
const SERVER_DIR = fileURLToPath(new URL('server/', DIST));
const BOARD_SIZE = 640;
const PAGE_SIZE = 100;
const ORIGIN = 'https://job-application-agent-site.example.workers.dev';
const UPSTREAM = 'https://relay.example.com/v1/jobs/live';
const CHANNEL_BY_HOST = [[/ashbyhq/, 'ashby'], [/greenhouse/, 'greenhouse'], [/lever\.co/, 'lever'], [/workable/, 'workable']];

/** `size` live-feed wire records: the directory records, repeated under other ids if needed. */
export function benchJobs(now = Date.now(), size = BOARD_SIZE) {
  const { records } = JSON.parse(readFileSync(new URL('../data/job-locations.json', import.meta.url), 'utf8'));
  const seen = new Date(now - 10 * 86400000).toISOString();
  const padded = Array.from({ length: size }, (_, index) => (index < records.length
    ? records[index]
    : { ...records[index % records.length], jobId: `community-job-${(0xbe9c000 + index).toString(16).padStart(16, '0')}` }));
  return padded.map((record, index) => ({
    jobId: record.jobId,
    url: record.url,
    company: record.company,
    role: record.role,
    applicationChannel: CHANNEL_BY_HOST.find(([host]) => host.test(record.url))?.[1] ?? 'company',
    discoverySource: 'job-board',
    providerUrl: record.url,
    firstSeenAt: seen,
    lastSeenAt: seen,
    contributionCount: 1,
    livenessStatus: 'open',
    lastCheckedAt: new Date(now - (index % 24) * 3600000).toISOString(),
    closedAt: null,
  }));
}

/** Relay pages, serialised once so the stub's own cost stays out of the numbers. */
function relayPages(jobs) {
  const pages = [];
  for (let start = 0; start < jobs.length; start += PAGE_SIZE) {
    const next = start + PAGE_SIZE < jobs.length ? String(start + PAGE_SIZE) : null;
    pages.push(JSON.stringify({ version: 1, jobs: jobs.slice(start, start + PAGE_SIZE), nextCursor: next, meta: { newestLastCheckedAt: null } }));
  }
  return pages;
}

function workerdPid() {
  for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      if (/^Name:\s+workerd/m.test(status) && new RegExp(`^PPid:\\s+${process.pid}$`, 'm').test(status)) return pid;
    } catch { /* process ended */ }
  }
  throw new Error('workerd process not found (the benchmark needs Linux /proc)');
}

/** On-CPU milliseconds of every thread of a process so far. */
function cpuMs(pid) {
  let ns = 0;
  for (const tid of readdirSync(`/proc/${pid}/task`)) ns += Number(readFileSync(`/proc/${pid}/task/${tid}/schedstat`, 'utf8').split(' ')[0]);
  return ns / 1e6;
}

const builtModules = () => ['index.js', ...readdirSync(SERVER_DIR, { recursive: true }).filter((file) => file.endsWith('.js') && file !== 'index.js')]
  .map((file) => ({ type: 'ESModule', path: join(SERVER_DIR, file) }));

/**
 * A Worker that does a page's I/O and nothing else: the index read from the Cache API, or
 * (empty colo) the relay pages and the index write; then the asset read.
 */
function ioModules({ asset, job, warm, pageCount, indexBytes }) {
  const relay = `let text = '';
    for (let page = 0; page < ${pageCount}; page++) text += await (await env.TELEMETRY.fetch(new Request('${UPSTREAM}?cursor=' + page * ${PAGE_SIZE}))).text();
    await caches.default.match(board);
    await caches.default.put(index, new Response('x'.repeat(${indexBytes}), { headers: { 'cache-control': 'public, max-age=60, s-maxage=300' } }));`;
  const contents = `export default { async fetch(request, env) {
    if (new URL(request.url).pathname === '/seed' || ${job}) {
      const index = new Request('https://jobappagent.com/io-index');
      const board = new Request('https://jobappagent.com/io-board');
      const hit = await caches.default.match(index);
      if (hit) await hit.text(); else { ${relay} }
    }
    if (new URL(request.url).pathname === '/seed') return new Response('ok');
    ${asset ? `await (await env.ASSETS.fetch(new Request('${ORIGIN}${asset}'))).text();` : ''}
    return new Response('ok');
  } };`;
  return { modules: [{ type: 'ESModule', path: join(SERVER_DIR, 'io-stub.js'), contents }], seed: warm ? '/seed' : null };
}

/** Run `visit(dispatch, pid)` against a fresh workerd running the built Worker (or `modules`). */
async function withWorker({ files, pages, persist, modules = builtModules() }, visit) {
  const { Miniflare, Response, convertV4MiniflareOptions } = await import('miniflare');
  const mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: SERVER_DIR,
    modules,
    compatibilityDate: '2026-05-15',
    compatibilityFlags: ['nodejs_compat'],
    bindings: { SENTRY_RELEASE: 'bench', COMMUNITY_JOBS_LIVE_UPSTREAM: UPSTREAM },
    ...(persist ? { resourcePersistencePath: persist } : {}),
    serviceBindings: {
      TELEMETRY: (request) => new Response(
        pages[Number(new URL(request.url).searchParams.get('cursor') ?? 0) / PAGE_SIZE],
        { headers: { 'content-type': 'application/json' } },
      ),
      ASSETS: async (request) => {
        const { pathname } = new URL(request.url);
        const file = files.get(pathname);
        if (file !== undefined) return new Response(file, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
        if (extname(pathname) && !pathname.startsWith('/__prerendered/')) {
          try {
            return new Response(await readFile(new URL(`client${pathname}`, DIST)));
          } catch { /* not an asset */ }
        }
        return new Response('Not found', { status: 404 });
      },
    },
  }));
  try {
    await mf.ready;
    const dispatch = (path, init = {}) => mf.dispatchFetch(`${ORIGIN}${path}`, {
      ...init,
      headers: { accept: 'text/html', 'x-forwarded-host': 'jobappagent.com', 'user-agent': 'bench', ...init.headers },
    });
    return await visit(dispatch, workerdPid());
  } finally {
    await mf.dispose();
  }
}

/** CPU of one first request on a cold isolate. */
async function sample(setup, path, init) {
  let persist;
  try {
    if (setup.warm) {
      // Another isolate of the same colo served another job page first.
      persist = await mkdtemp(join(tmpdir(), 'jaa-bench-'));
      await withWorker({ ...setup, persist }, async (dispatch) => { await (await dispatch(setup.warm)).text(); });
    }
    return await withWorker({ ...setup, persist }, async (dispatch, pid) => {
      const before = cpuMs(pid);
      const response = await dispatch(path, init);
      const body = await response.text();
      return { cpu: cpuMs(pid) - before, status: response.status, cache: response.headers.get('x-cache') ?? '-', bytes: body.length };
    });
  } finally {
    if (persist) await rm(persist, { recursive: true, force: true });
  }
}

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
};
const round = (value) => Number(value.toFixed(1));

async function main() {
  const args = process.argv.slice(2);
  const flag = (name) => args.find((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
  const samples = Number(flag('samples')?.split('=')[1] ?? 5);
  const limit = Number(flag('check')?.split('=')[1] ?? 10);
  const jobs = validateLiveJobsPages(benchJobs());
  const pages = relayPages(jobs.map((job) => { const wire = { ...job }; delete wire.slug; return wire; }));
  const { default: worker } = await import(new URL('server/index.js', DIST).href);
  const catalog = JSON.parse(await readFile(new URL('../../job-application-agent/platforms.json', import.meta.url), 'utf8'));
  const files = await renderPrerenderedFiles({ worker, jobs: jobs.slice(30, 45), platformIds: catalog.platforms.map((platform) => platform.id) });
  const slug = (index) => jobSlug(jobs[index]);

  const paths = args.filter((arg) => !arg.startsWith('--'));
  const targets = (paths.length ? paths : ['/jobs/:slug', '/jobs/:missing', '/privacy', '/open-source', '/', '/api/analytics-config'])
    .map((path) => ({ label: path, path: path.replace(':slug', slug(37)).replace(':missing', 'closed-role-0123456789abcdef') }));

  const repeat = async (setup, path) => {
    const runs = [];
    for (let i = 0; i < samples; i += 1) runs.push(await sample(setup, path));
    return runs;
  };
  const indexBytes = pages.reduce((sum, page) => sum + page.length, 0);

  const rows = [];
  for (const { label, path } of targets) {
    const job = path.startsWith('/jobs/');
    const api = path.startsWith('/api/');
    for (const colo of job ? ['warm-colo', 'cold-colo'] : ['cold-colo']) {
      const warm = colo === 'warm-colo';
      // Any document file will do: the stub only has to read one of a realistic size.
      const io = ioModules({ asset: api ? null : [...files.keys()].at(-1), job, warm, pageCount: pages.length, indexBytes });
      const ioCpu = percentile((await repeat({ files, pages, warm: io.seed, modules: io.modules }, path)).map((run) => run.cpu), 0.5);
      for (const mode of api ? ['worker'] : ['prerender', 'ssr']) {
        const runs = await repeat({ files: mode === 'ssr' ? new Map() : files, pages, warm: warm ? `/jobs/${slug(38)}` : null }, path);
        const cpu = runs.map((run) => run.cpu);
        rows.push({
          path: label,
          mode,
          colo,
          status: runs[0].status,
          cache: runs[0].cache,
          bytes: runs[0].bytes,
          cpuMedian: round(percentile(cpu, 0.5)),
          ioMedian: round(ioCpu),
          netMedian: round(percentile(cpu, 0.5) - ioCpu),
          netMax: round(Math.max(...cpu) - ioCpu),
        });
      }
    }
  }
  if (flag('json')) console.log(JSON.stringify(rows, null, 2));
  else {
    console.log(`CPU ms of the first request on a cold isolate; ${samples} samples per row, ${jobs.length} open roles`);
    console.table(rows);
  }
  if (flag('check')) {
    const over = rows.filter((row) => row.mode !== 'ssr' && row.netMedian > limit);
    for (const row of over) console.error(`FAIL: ${row.path} (${row.mode}, ${row.colo}) uses ${row.netMedian} ms net, limit ${limit} ms`);
    if (over.length) process.exitCode = 1;
  }
}

/** Same validation the site applies, page by page (adds the derived slug). */
function validateLiveJobsPages(records) {
  const jobs = [];
  for (let start = 0; start < records.length; start += PAGE_SIZE) {
    const page = validateLiveJobs({ version: 1, jobs: records.slice(start, start + PAGE_SIZE), nextCursor: null });
    if (!page.ok) throw new Error('bench feed is invalid');
    jobs.push(...page.data.jobs);
  }
  return jobs;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
