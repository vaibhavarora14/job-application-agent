/**
 * Monthly reference rates for the /jobs salary filter only (cards always keep the
 * employer's currency). Units of each currency per 1 USD, ECB reference rates
 * published for the first business day of the month (via frankfurter.dev).
 * The FX rates refresh workflow opens a refresh PR on the 5th of each month; by hand, run
 * `npm --prefix site run fx:refresh` (a site test fails once FX_AS_OF is older than 45 days).
 * An unknown currency never matches a pay threshold.
 */
export const FX_AS_OF = '2026-12-01';

/** @type {Readonly<Record<string, number>>} */
export const UNITS_PER_USD = Object.freeze({
  USD: 1,
  AUD: 1.5039,
  BRL: 5.5566,
  CAD: 1.4257,
  CHF: 0.84285,
  CNY: 6.6646,
  CZK: 22.332,
  DKK: 6.8522,
  EUR: 0.91684,
  GBP: 0.76596,
  HKD: 7.8377,
  HUF: 337.9,
  IDR: 18361,
  ILS: 3.2435,
  INR: 92.5,
  ISK: 125.79,
  JPY: 159.87,
  KRW: 1327.45,
  MXN: 19.5819,
  MYR: 4.133,
  NOK: 9.7977,
  NZD: 1.8371,
  PHP: 63.764,
  PLN: 4.0731,
  RON: 4.8987,
  SEK: 10.265,
  SGD: 1.2914,
  THB: 33.835,
  TRY: 50.833,
  ZAR: 17.3409,
});

/** Convert an amount to USD; null when the currency has no rate. */
export function toUsd(amount, currency) {
  const rate = UNITS_PER_USD[String(currency ?? '').toUpperCase()];
  if (!rate || !Number.isFinite(amount)) return null;
  return amount / rate;
}
