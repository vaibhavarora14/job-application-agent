# Community source and job moderation

Community source moderation is owner-only and uses D1 directly. There is no public administration endpoint. Every accepted source remains `pending` regardless of how many systems contribute it; only an explicit owner decision can publish it. Run every command against staging first, then repeat it against production only after checking the affected `community-…` source ID.

## Inspect pending sources

This query intentionally omits contributor hashes:

```sql
SELECT sources.source_id, sources.name, sources.base_url, sources.kind,
       sources.regions_json, sources.role_families_json, sources.requires_session,
       COUNT(contributions.contributor_hash) AS unique_contributing_systems,
       sources.first_contributed_at, sources.last_contributed_at
FROM community_sources AS sources
JOIN community_source_contributions AS contributions
  ON contributions.source_id = sources.source_id
WHERE sources.publication_status = 'pending'
GROUP BY sources.source_id
ORDER BY unique_contributing_systems DESC, sources.last_contributed_at DESC;
```

Execute a reviewed statement with the pinned Wrangler version:

```text
npx --yes wrangler@4.171.0 d1 execute job-application-agent-public-stats-staging --remote --config telemetry-worker/wrangler.jsonc --env staging --command "<SQL>"
npx --yes wrangler@4.171.0 d1 execute job-application-agent-public-stats --remote --config telemetry-worker/wrangler.jsonc --command "<SQL>"
```

## Publish a pending source

Replace the example source ID only after inspecting its canonical URL and metadata:

```sql
UPDATE community_sources
SET publication_status = 'published',
    review_status = 'maintainer-reviewed',
    published_at = COALESCE(published_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE source_id = 'community-0000000000000000'
  AND publication_status = 'pending';
```

Manually approved public entries are returned as `community-reviewed`.

## Reject a source

```sql
UPDATE community_sources
SET publication_status = 'rejected',
    review_status = 'maintainer-reviewed',
    rejected_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE source_id = 'community-0000000000000000'
  AND publication_status <> 'rejected';
```

Later contributions remain deduplicated, but a rejected source never republishes automatically.

## Correct canonical metadata during review

First-contributor metadata is immutable through the public contribution API. A maintainer may correct it directly while reviewing the source:

```sql
UPDATE community_sources
SET name = 'Corrected source name',
    kind = 'job-board',
    regions_json = '["global"]',
    role_families_json = '["engineering"]',
    requires_session = 0,
    review_status = 'maintainer-reviewed',
    reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE source_id = 'community-0000000000000000';
```

Do not query, export, or publish `contributor_hash`. It exists only to deduplicate systems for a single canonical source and to prioritize manual review; it must never be interpreted as a person count, identity, trust signal, or publication authority.

## Review automatically logged jobs

Confirmed application links are collected automatically, but no anonymous installation can publish one. Inspect pending jobs without selecting contributor hashes:

```sql
SELECT jobs.job_id, jobs.canonical_url, jobs.company, jobs.role,
       jobs.application_channel, jobs.discovery_source, jobs.provider_url,
       COUNT(contributions.contributor_hash) AS agent_reports,
       jobs.first_seen_at, jobs.last_seen_at
FROM community_jobs AS jobs
JOIN community_job_contributions AS contributions ON contributions.job_id = jobs.job_id
WHERE jobs.publication_status = 'pending'
GROUP BY jobs.job_id
ORDER BY agent_reports DESC, jobs.last_seen_at DESC;
```

Verify that the destination is a genuine employer or ATS job page and that the company and role match. Then publish the exact reviewed ID:

```sql
UPDATE community_jobs
SET publication_status = 'published',
    review_status = 'maintainer-reviewed',
    published_at = COALESCE(published_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE job_id = 'community-job-0000000000000000'
  AND publication_status = 'pending';
```

Reject a misleading, expired, private, or unsafe destination so later anonymous reports cannot republish it:

```sql
UPDATE community_jobs
SET publication_status = 'rejected',
    review_status = 'maintainer-reviewed',
    rejected_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE job_id = 'community-job-0000000000000000'
  AND publication_status <> 'rejected';
```

## Publication order for new matches (#445)

Release the client first. Only the session check sends `X-Job-Order: publication` on every page of `GET /v1/jobs`. Older relays ignore it. The updated relay echoes the header, adds the public `publishedAt` UTC day when available and orders by the later of first sighting and publication, then job ID, both descending. Missing or invalid publication timestamps fall back to first sighting. Repeated contributions never renew a job. The client reads at most three pages of 100 and reports a lower bound if capped.

Keep the default response and its cursors compatible with strict installed clients. Publication cursors are separate. Sorting by availability cannot use an index, so the relay pages this order from the cron-built KV job snapshot (`live-jobs:v2`, which carries the publication day computed by the same SQL as the database query) when the snapshot is under 45 minutes old and from the current UTC day; the `x-jobs-source` header says `snapshot` or `d1`. A job missing from such a snapshot became public after it was built, so its day is today and the client's same-day rule still counts it on the next run. Otherwise the relay reads D1; a failed publication query returns 503 and never uses an older snapshot or the default cache. The live board and moderation process are unchanged; after deploying, the first cron tick writes the v2 snapshot, and the v1 key is left in place unused.

## Correct a job link during review, and what the client feed serves

A maintainer may correct `canonical_url` (for example from a job board page to the employer's own posting) while reviewing a job. Then also set `provider_url`, to the `providerUrl` that `GET /v1/jobs` serves for that job after the correction (it is derived from the corrected link). The client feed does not depend on the stored value: `GET /v1/jobs` always sends the provider URL derived from `canonical_url`, never the stored column. But `GET /v1/jobs/live` (the site job board) still serves the stored column, and the site publishes it in the job page's structured data. Before this (#449), 29 published jobs whose link had been corrected kept the old provider URL, and every installed client dropped each feed page that contained one.

Every installed client checks each feed row and, up to 3.8.25, drops the whole page when one row fails. So `GET /v1/jobs` runs the same check (`validateCommunityJobList`) on each published row and leaves out a row that fails it:

- The row is not changed or deleted. It stays `published` in D1 and stays on `GET /v1/jobs/live` (the site job board).
- The response carries `x-jobs-withheld: <count>` for that page, and paging continues past the row.
- A page of rows that all fail comes back empty, with a `nextCursor` when more rows follow. The new-jobs check at session start stops reading at an empty page, so correct such rows soon.
- The check is the one in this repo; installed clients keep the one they shipped with. While clients up to 3.8.25 are supported, do not loosen a rule in `validateCommunityJobList` to serve a withheld row, and do not change the provider URL that is derived for an existing kind of link: the feed would then serve rows that those clients reject, and they would drop each whole page again.

After publishing, or after correcting a link, check that the feed serves every published job:

```text
curl -sD - -o /dev/null "https://job-application-agent-telemetry.varora1406.workers.dev/v1/jobs?limit=100" | grep -i x-jobs-withheld
```

For a later page, add `&cursor=<nextCursor>` with the `nextCursor` value from the body of the page before it. The command above discards the body; to see it, run the same `curl` without `-o /dev/null` and without the `| grep` part.

No output means the page has no withheld row. To serve a withheld job to clients, correct its `canonical_url` to a link that passes the check: HTTPS, a public hostname, and no personal data in the address. One rule to know: a path part with 8 or more digits in total and 2 or more separators (hyphens, dots, brackets or spaces) is read as a phone number, which a numeric job ID followed by a slug with more digits can match.
