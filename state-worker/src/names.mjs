const REPLACEABLE_FILES = Object.freeze([
  'resume.pdf',
  'resume.json',
  'autonomy.json',
  'postal-address.json',
  'review-policy.json',
  'source-sharing.json',
  'telemetry.json',
]);

const LEDGER_FILES = Object.freeze([
  'applications.ndjson',
  'attention.ndjson',
  'community-job-contribution-receipts.ndjson',
  'friction.ndjson',
  'outcomes.ndjson',
  'rounds.ndjson',
  'source-contribution-receipts.ndjson',
  'source-suggestions.ndjson',
]);

export const ALLOWED_FILES = Object.freeze([...REPLACEABLE_FILES, ...LEDGER_FILES]);
