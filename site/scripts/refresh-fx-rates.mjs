// Refresh site/lib/fx-rates.mjs (the /jobs minimum-pay filter table) from ECB reference
// rates for the first business day of the month, via frankfurter.dev (#196).
// Usage: node site/scripts/refresh-fx-rates.mjs [--month=YYYY-MM] [--check] [--file=PATH] [--fixture=PATH]
//   --check    exit 1 when FX_AS_OF is older than FX_MAX_AGE_DAYS (no network, no write).
//   --file     rewrite another copy of fx-rates.mjs instead of site/lib/fx-rates.mjs.
//   --fixture  answer from recorded frankfurter.dev bodies keyed by date (tests; no network).
// Runs monthly in .github/workflows/fx-rates-refresh.yml, which opens a PR with the diff (#425).
// Cards keep the employer's currency; only the pay filter converts.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  FX_MAX_AGE_DAYS,
  currentMonth,
  fixtureFetch,
  fxTableAgeDays,
  refreshFxRatesSource,
} from '../lib/fx-rates-refresh.mjs';

const arg = (name) => process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const file = arg('file') ? pathToFileURL(resolve(arg('file'))) : new URL('../lib/fx-rates.mjs', import.meta.url);

if (process.argv.includes('--check')) {
  const source = await readFile(file, 'utf8');
  const FX_AS_OF = source.match(/export const FX_AS_OF = '([^']*)';/)?.[1];
  const ageDays = fxTableAgeDays(FX_AS_OF);
  console.log(JSON.stringify({ FX_AS_OF, ageDays, maxDays: FX_MAX_AGE_DAYS }));
  if (ageDays === null || ageDays > FX_MAX_AGE_DAYS) {
    console.error(`FAIL: FX_AS_OF=${FX_AS_OF} is older than ${FX_MAX_AGE_DAYS} days. Run: node site/scripts/refresh-fx-rates.mjs`);
    process.exit(1);
  }
  process.exit(0);
}

const month = arg('month') || currentMonth();
const options = arg('fixture') ? { fetchImpl: fixtureFetch(JSON.parse(await readFile(resolve(arg('fixture')), 'utf8'))) } : {};
const source = await readFile(file, 'utf8');
const { date, next, changed } = await refreshFxRatesSource(source, month, options);
if (!changed) {
  console.log(`fx-rates.mjs already at ${date}; no change.`);
} else {
  await writeFile(file, next);
  console.log(`fx-rates.mjs refreshed to ECB reference rates of ${date}.`);
}
