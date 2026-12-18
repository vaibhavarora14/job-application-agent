import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { FX_AS_OF, UNITS_PER_USD } from '../lib/fx-rates.mjs';
import {
  FX_MAX_AGE_DAYS,
  FX_MAX_MONTHLY_RATIO,
  assertPlausibleRates,
  fetchFirstBusinessDayRates,
  fixtureFetch,
  fxTableAgeDays,
  refreshFxRatesSource,
  renderFxRatesSource,
  selectRates,
  tableCurrencies,
  tableRates,
} from '../lib/fx-rates-refresh.mjs';

const fixturePath = fileURLToPath(new URL('./fixtures/frankfurter-2027-01.json', import.meta.url));
const scriptPath = fileURLToPath(new URL('../scripts/refresh-fx-rates.mjs', import.meta.url));
const runScript = promisify(execFile);

// Normalise CRLF so the line-level assertions below hold on Windows checkouts (autocrlf);
// the CRLF test at the end covers the refresher on a CRLF file directly.
const source = (await readFile(new URL('../lib/fx-rates.mjs', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');

test(`/jobs pay-filter FX table is no older than ${FX_MAX_AGE_DAYS} days (refresh: node site/scripts/refresh-fx-rates.mjs)`, () => {
  const ageDays = fxTableAgeDays(FX_AS_OF);
  assert.notEqual(ageDays, null, 'FX_AS_OF must be YYYY-MM-DD');
  assert.ok(ageDays >= 0, 'FX_AS_OF must not be in the future');
  assert.ok(ageDays <= FX_MAX_AGE_DAYS, `FX_AS_OF=${FX_AS_OF} is ${ageDays} days old; run node site/scripts/refresh-fx-rates.mjs`);
});

test('fxTableAgeDays counts whole UTC days and rejects non-dates', () => {
  assert.equal(fxTableAgeDays('2026-10-01', new Date('2026-10-01T23:59:00Z')), 0);
  assert.equal(fxTableAgeDays('2026-10-01', new Date('2026-11-15T00:00:00Z')), 45);
  assert.equal(fxTableAgeDays('2026-10-01', new Date('2026-11-16T00:00:00Z')), 46);
  assert.equal(fxTableAgeDays('Oct 1', new Date()), null);
  assert.equal(fxTableAgeDays('2026-02-31', new Date('2026-03-10T00:00:00Z')), null, 'impossible dates must not roll over');
  assert.equal(fxTableAgeDays('2026-13-01', new Date()), null);
  assert.equal(fxTableAgeDays('2028-02-29', new Date('2028-03-01T00:00:00Z')), 1, 'leap day is real');
  assert.equal(fxTableAgeDays(undefined, new Date()), null);
});

test('first business day lookup skips weekend answers that fall back to the previous month', async () => {
  const asked = [];
  // 2026-11-01 is a Sunday: frankfurter answers with Friday 2026-10-30; Monday 2026-11-02 is the business day.
  const fetchImpl = async (url) => {
    asked.push(String(url));
    const date = String(url).match(/(\d{4}-\d{2}-\d{2})/)[1];
    const answered = date === '2026-11-01' ? '2026-10-30' : date;
    return new Response(JSON.stringify({ amount: 1, base: 'USD', date: answered, rates: { EUR: 0.9, INR: 95.5 } }));
  };
  const result = await fetchFirstBusinessDayRates('2026-11', { fetchImpl });
  assert.equal(result.date, '2026-11-02');
  assert.deepEqual(result.rates, { EUR: 0.9, INR: 95.5 });
  assert.deepEqual(asked, ['https://api.frankfurter.dev/v1/2026-11-01?base=USD', 'https://api.frankfurter.dev/v1/2026-11-02?base=USD']);
  await assert.rejects(fetchFirstBusinessDayRates('2026-11', { fetchImpl: async () => new Response('', { status: 500 }) }), /HTTP 500/);
  await assert.rejects(fetchFirstBusinessDayRates('Nov', { fetchImpl }), /YYYY-MM/);
});

test('refresh keeps the same currencies in order and fails if the source drops one', () => {
  const currencies = tableCurrencies(source);
  assert.deepEqual(currencies, Object.keys(UNITS_PER_USD));
  assert.equal(currencies[0], 'USD');
  const rates = Object.fromEntries(currencies.filter((code) => code !== 'USD').map((code) => [code, UNITS_PER_USD[code] * 1.01]));
  assert.deepEqual(Object.keys(selectRates(currencies, rates)), currencies);
  const missingInr = Object.fromEntries(Object.entries(rates).filter(([code]) => code !== 'INR'));
  assert.throws(() => selectRates(currencies, missingInr), /INR/);
  assert.throws(() => selectRates(currencies, { ...rates, EUR: 0 }), /EUR/);
});

test('rendering the current table back is byte-identical, and a refresh only changes FX_AS_OF and values', async () => {
  const currencies = tableCurrencies(source);
  assert.equal(renderFxRatesSource(source, FX_AS_OF, selectRates(currencies, UNITS_PER_USD)), source);

  const refreshedRates = selectRates(currencies, { ...UNITS_PER_USD, EUR: 0.89823, INR: 95.22 });
  // A day after the committed table, so a monthly refresh cannot collide with this sample.
  const refreshedAsOf = new Date(Date.parse(`${FX_AS_OF}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const next = renderFxRatesSource(source, refreshedAsOf, refreshedRates);
  assert.match(next, new RegExp(`export const FX_AS_OF = '${refreshedAsOf}';`));
  assert.ok(next.includes('\n  EUR: 0.89823,\n'));
  assert.ok(next.includes('\n  INR: 95.22,\n'));
  assert.match(next, /export function toUsd\(amount, currency\)/);
  assert.throws(() => renderFxRatesSource(source, '2026-02-31', refreshedRates), /real YYYY-MM-DD/);
  const changed = next.split('\n').filter((line, index) => line !== source.split('\n')[index]);
  assert.deepEqual(changed, [`export const FX_AS_OF = '${refreshedAsOf}';`, '  EUR: 0.89823,', '  INR: 95.22,']);
  const refreshed = await import(`data:text/javascript,${encodeURIComponent(next)}`);
  assert.equal(refreshed.FX_AS_OF, refreshedAsOf);
  assert.equal(refreshed.toUsd(95.22, 'INR'), 1);
});

test('the refresher reads and rewrites a CRLF checkout of fx-rates.mjs, keeping CRLF', () => {
  const crlf = source.replace(/\n/g, '\r\n');
  const currencies = tableCurrencies(crlf);
  assert.deepEqual(currencies, Object.keys(UNITS_PER_USD));
  assert.equal(renderFxRatesSource(crlf, FX_AS_OF, selectRates(currencies, UNITS_PER_USD)), crlf);
  const next = renderFxRatesSource(crlf, '2026-11-02', selectRates(currencies, { ...UNITS_PER_USD, EUR: 0.89823 }));
  assert.ok(next.includes('\r\n  EUR: 0.89823,\r\n'));
  assert.equal(next.replace(/\r\n/g, '').includes('\n'), false);
});

test('tableRates reads the committed values back in table order', () => {
  assert.deepEqual(tableRates(source), { ...UNITS_PER_USD });
  assert.deepEqual(Object.keys(tableRates(source)), Object.keys(UNITS_PER_USD));
});

test('assertPlausibleRates refuses a jump beyond the monthly ratio either way', () => {
  assert.doesNotThrow(() => assertPlausibleRates(UNITS_PER_USD, { ...UNITS_PER_USD, TRY: UNITS_PER_USD.TRY * 1.1, GBP: UNITS_PER_USD.GBP * 0.9 }));
  assert.throws(() => assertPlausibleRates(UNITS_PER_USD, { ...UNITS_PER_USD, EUR: UNITS_PER_USD.EUR * (FX_MAX_MONTHLY_RATIO + 0.1) }), /EUR moved/);
  assert.throws(() => assertPlausibleRates(UNITS_PER_USD, { ...UNITS_PER_USD, JPY: UNITS_PER_USD.JPY / 100 }), /JPY moved/);
  assert.doesNotThrow(() => assertPlausibleRates({ USD: 1 }, { USD: 1, NEW: 3 }), 'a currency with no committed rate is not compared');
});

// The fixture tests start from a table built from the fixture's own 2026-12-31 rates, not the
// committed table, so real monthly moves can never trip the x1.5 guard here.
const fixtureResponses = JSON.parse(await readFile(fixturePath, 'utf8'));
const fixtureBase = renderFxRatesSource(source, '2026-12-31', selectRates(tableCurrencies(source), fixtureResponses['2027-01-01'].rates));

test('monthly refresh from a recorded fixture skips the holiday and weekend and ignores extra currencies (no network)', async () => {
  const responses = fixtureResponses;
  const { date, next, changed } = await refreshFxRatesSource(fixtureBase, '2027-01', { fetchImpl: fixtureFetch(responses) });
  assert.equal(date, '2027-01-04');
  assert.equal(changed, true);
  assert.deepEqual(tableCurrencies(next), Object.keys(UNITS_PER_USD), 'same currencies, same order; ARS not added');
  assert.equal(tableRates(next).GBP, responses['2027-01-04'].rates.GBP);
  assert.equal(tableRates(next).USD, 1);
  const again = await refreshFxRatesSource(next, '2027-01', { fetchImpl: fixtureFetch(responses) });
  assert.equal(again.changed, false, 'a second run on the refreshed table is a no-op');
  await assert.rejects(refreshFxRatesSource(fixtureBase, '2027-02', { fetchImpl: fixtureFetch(responses) }), /HTTP 404/);
  const later = renderFxRatesSource(next, '2027-02-01', tableRates(next));
  await assert.rejects(refreshFxRatesSource(later, '2027-01', { fetchImpl: fixtureFetch(responses) }), /backwards from 2027-02-01 to 2027-01-04/);
  const jumped = fixtureBase.replace(/\n {2}TRY: [0-9.]+,/, '\n  TRY: 99.9,');
  await assert.rejects(refreshFxRatesSource(jumped, '2027-01', { fetchImpl: fixtureFetch(responses) }), /TRY moved/);
  const unreadable = fixtureBase.replace(/\n {2}EUR: [0-9.]+,/, '\n  EUR: Number(0.9),');
  await assert.rejects(refreshFxRatesSource(unreadable, '2027-01', { fetchImpl: fixtureFetch(responses) }), /cannot read/);
});

test('the refresh CLI rewrites a copy from a fixture, is a no-op on rerun, and --check fails a stale table', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fx-refresh-'));
  try {
    const copy = join(dir, 'fx-rates.mjs');
    await writeFile(copy, fixtureBase);
    const first = await runScript(process.execPath, [scriptPath, '--month=2027-01', `--file=${copy}`, `--fixture=${fixturePath}`]);
    assert.match(first.stdout, /refreshed to ECB reference rates of 2027-01-04/);
    const refreshed = await readFile(copy, 'utf8');
    assert.match(refreshed, /export const FX_AS_OF = '2027-01-04';/);
    const second = await runScript(process.execPath, [scriptPath, '--month=2027-01', `--file=${copy}`, `--fixture=${fixturePath}`]);
    assert.match(second.stdout, /already at 2027-01-04; no change/);
    assert.equal(await readFile(copy, 'utf8'), refreshed);

    await assert.rejects(runScript(process.execPath, [scriptPath, '--month=2027-02', `--file=${copy}`, `--fixture=${fixturePath}`]), /HTTP 404/);
    assert.equal(await readFile(copy, 'utf8'), refreshed, 'a failed refresh leaves the file untouched');

    await writeFile(copy, source.replace(/FX_AS_OF = '[^']*'/, "FX_AS_OF = '2020-01-01'"));
    await assert.rejects(runScript(process.execPath, [scriptPath, '--check', `--file=${copy}`]), (error) => error.code === 1 && /older than 45 days/.test(error.stderr));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
