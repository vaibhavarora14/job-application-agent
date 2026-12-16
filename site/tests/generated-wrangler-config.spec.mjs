import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// `npm test` builds first. A plain `wrangler dev` from site/ follows the redirect to
// dist/server/wrangler.json, so that file must be valid on its own (#337).
const generated = JSON.parse(readFileSync(new URL('../dist/server/wrangler.json', import.meta.url), 'utf8'));

test('generated wrangler config binds each D1 and R2 name once, to the real database', () => {
  for (const key of ['d1_databases', 'r2_buckets']) {
    const names = (generated[key] ?? []).map((entry) => entry.binding);
    assert.deepEqual(names, [...new Set(names)], `${key} has a duplicate binding: ${names.join(', ')}`);
  }
  const db = generated.d1_databases.find((entry) => entry.binding === 'DB');
  assert.equal(db?.database_name, 'job-application-agent-public-stats');
  assert.notEqual(db?.database_id, '00000000-0000-4000-8000-000000000000');
});
