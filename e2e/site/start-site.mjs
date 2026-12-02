// Starts the BUILT site Worker locally with `wrangler dev --local` (never a deploy) against
// the fixture upstream. The Worker config is generated from site/wrangler.jsonc so it can't
// drift, minus the TELEMETRY service binding (so fetches go to the fixture URL) and with
// every upstream var pointed at the fixture. Production bindings/ids are never used remotely.
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { startFixtureUpstream } from './fixture-upstream.mjs';

const siteDir = fileURLToPath(new URL('../../site/', import.meta.url));
// The site's own TypeScript parses wrangler.jsonc (comments + trailing commas) exactly.
const ts = createRequire(path.join(siteDir, 'package.json'))('typescript');

export async function startSite({ port = 8787 } = {}) {
  const fixture = await startFixtureUpstream();
  const upstream = `http://127.0.0.1:${fixture.port}`;
  const { config, error } = ts.parseConfigFileTextToJson('wrangler.jsonc', await readFile(path.join(siteDir, 'wrangler.jsonc'), 'utf8'));
  if (error) throw new Error(`wrangler.jsonc: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`);
  delete config.services;
  delete config.observability;
  delete config.account_id;
  config.main = path.join(siteDir, config.main);
  config.assets = { ...config.assets, directory: path.join(siteDir, config.assets.directory) };
  config.d1_databases = (config.d1_databases ?? []).map((db) => ({ ...db, migrations_dir: path.join(siteDir, db.migrations_dir) }));
  config.vars = {
    ...config.vars,
    COMMUNITY_STATS_UPSTREAM: `${upstream}/api/public-stats`,
    COMMUNITY_JOBS_UPSTREAM: `${upstream}/v1/jobs`,
    COMMUNITY_JOBS_LIVE_UPSTREAM: `${upstream}/v1/jobs/live`,
    POSTHOG_HOST: `${upstream}/posthog`,
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'site-e2e-'));
  const configPath = path.join(dir, 'wrangler.e2e.json');
  await writeFile(configPath, JSON.stringify(config, null, 2));
  const wrangler = path.join(siteDir, 'node_modules', '.bin', process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler');
  const child = spawn(wrangler, ['dev', '--config', configPath, '--local', '--ip', '127.0.0.1', '--port', String(port), '--persist-to', path.join(dir, 'state'), '--show-interactive-dev-session=false', '--log-level', 'warn'], {
    cwd: siteDir,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: path.join(dir, 'wrangler.log'), CI: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`wrangler dev exited ${child.exitCode}\n${log}`);
    try {
      const res = await fetch(`${origin}/api/health`);
      if (res.status < 500) break;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) { child.kill(); throw new Error(`wrangler dev did not become ready\n${log}`); }
    await new Promise((r) => setTimeout(r, 500));
  }
  return {
    origin,
    fixtureRequests: fixture.requests,
    log: () => log,
    async stop() {
      child.kill('SIGTERM');
      fixture.server.close();
      await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
    },
  };
}

// `node e2e/start-site.mjs [port]` keeps the local site up (Lighthouse step in site-e2e.yml).
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const site = await startSite({ port: Number(process.argv[2] ?? 8787) });
  process.stdout.write(`site ready at ${site.origin}\n`);
  const stop = async () => { await site.stop(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
