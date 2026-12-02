// Bundle-size budget for the built site (dist/client). Gzipped sizes, so numbers match what
// a browser downloads. Run after `npm run build`. Prints a table (and a GitHub step summary
// when GITHUB_STEP_SUMMARY is set) and exits 1 when a budget in bundle-budget.json is exceeded.
import { readFile, readdir, stat, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const client = fileURLToPath(new URL('../../site/dist/client/', import.meta.url));
const budgets = JSON.parse(await readFile(new URL('./bundle-budget.json', import.meta.url), 'utf8'));

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else yield full;
  }
}

const files = [];
for await (const file of walk(client)) {
  const ext = path.extname(file);
  if (ext !== '.js' && ext !== '.css') continue;
  const raw = await readFile(file);
  files.push({ file: path.relative(client, file), ext, raw: (await stat(file)).size, gzip: gzipSync(raw, { level: 9 }).length });
}
if (!files.length) throw new Error('dist/client has no JS/CSS; run `npm run build` first');

const sum = (list, key) => list.reduce((total, f) => total + f[key], 0);
const js = files.filter((f) => f.ext === '.js').sort((a, b) => b.gzip - a.gzip);
const css = files.filter((f) => f.ext === '.css');
const measured = {
  totalJsGzipKb: sum(js, 'gzip') / 1024,
  largestJsChunkGzipKb: (js[0]?.gzip ?? 0) / 1024,
  totalCssGzipKb: sum(css, 'gzip') / 1024,
  jsFileCount: js.length,
};

const kb = (n) => n.toFixed(1);
const rows = Object.entries(budgets.limits).map(([key, limit]) => {
  const value = measured[key];
  return { key, value, limit, ok: value <= limit };
});
const lines = [
  '| Metric | Measured | Budget | |',
  '|---|---:|---:|---|',
  ...rows.map((r) => `| ${r.key} | ${Number.isInteger(r.value) ? r.value : kb(r.value)} | ${r.limit} | ${r.ok ? 'ok' : 'OVER'} |`),
  '',
  'Largest JS chunks (gzip KB):',
  '',
  ...js.slice(0, 8).map((f) => `- ${f.file}: ${kb(f.gzip / 1024)} (raw ${kb(f.raw / 1024)})`),
];
console.log(lines.join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `### Site bundle budget\n\n${lines.join('\n')}\n`);
const over = rows.filter((r) => !r.ok);
if (over.length) {
  console.error(`Over budget: ${over.map((r) => r.key).join(', ')}. If the growth is intended, raise the limit in e2e/site/bundle-budget.json in the same PR and say why.`);
  process.exit(1);
}
