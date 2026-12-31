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

## Review the backlog in batches (#451)

A bot checks up to 300 waiting jobs at a time and prepares a summary. A person approves each exact batch. Nothing in this section runs before that approval. The summary, the full numbered list, the rejected jobs and any unsafe link stay in the private repository. They never go into this public one.

Rules for every statement below:

- Run each statement on staging first, then the approved ones on production. Production job IDs match nothing on staging, so there every statement changes 0 rows: the staging run only proves that the statements run. Their behaviour was tried on made-up staging jobs.
- Run the publishing statements first, then the rejections.
- Use at most 50 jobs per changing statement, also for undo. The read-only "Check which jobs changed" and "Build the saved list" may list every job of the batch.
- Each job in the list carries the link, provider URL, company and role that were checked. A job whose link, provider URL, company, role or state changed after the check is skipped, never overwritten.
- The job text comes from anonymous reports and can contain `'`, `"`, `$` or backticks. In each value write every `'` twice (`Domino''s`). Save each statement in its own file and run it with `--json --command "$(cat batch-1-publish-1.sql)"`. Never paste a statement or a value straight into the quoted command: the shell would run what is inside `$(…)` or backticks on your machine.
- The publishing and rejecting statements end with `RETURNING`, so the `--json` output lists the jobs that each one changed. An approved job that was not returned was skipped. After each publishing statement, add the `job_id` and `reviewed_at` pairs it returned, copied exactly, to the batch's saved list. Undo and `Reject 42` use only the saved list, never the approved list.
- On production, run "Save the batch time" once, just before the batch's first publishing statement, and keep the `batch_time` value exactly as returned. This is the batch's start time. A time from the staging run does not count. `Continue batch N` keeps the start time of the first run: never save a new one.
- Keep the start time and the saved list with the batch in the private repository.
- Right after the batch's last publishing statement, run "Build the saved list". It must return exactly the saved list. A saved pair that it does not return means the start time is wrong: stop and report. An extra pair is a job published outside this batch's statements: leave it off the saved list and report it.
- Only run a batch, or `Continue batch N`, while the bot's check of the batch (the date in its summary) is at most 2 days old. Otherwise change nothing and report as in R10: "This check is 6 days old. Nothing was changed." The jobs still waiting are checked again for a new summary. Jobs the batch already published keep its saved list. Check the feed for them as described after the rejections, and report a refusal as in R11: no new batch starts until the feed serves them.
- If a publishing or rejecting statement fails or stops answering, stop the batch. Do not run the statement again or start the next one. While the batch waits for a reply, no other batch starts and nobody publishes its jobs by hand.
  - Wait a minute, then run "Build the saved list" at once. The stopped statement's output is lost, so add the extra pairs it returns for that statement's jobs to the saved list, and note that they came from the check. Report any other extra pair as above. For a rejecting statement, also run "Check which jobs changed" for its jobs to count the rejections.
  - Report how far the batch got, for example "Stopped after 100 of 180. The other 80 are unchanged. The 95 rejections did not start." or "Published 178 of 180. Rejected 40 of 95, then stopped." Then wait for the reply.
  - `Continue batch N`: run the stopped statement again only for its jobs that are still `pending`, then carry on with the remaining statements as above.
  - `Undo batch N`: run "Undo a batch" with the saved list. Rejections that have not started do not start.
- If an undo, `Reject 42` or recheck statement fails or stops answering, wait a minute, run "Check which jobs changed" for its jobs and run it again for the jobs it did not change. This is safe: a job it changed no longer matches, because it has a new `reviewed_at` or, for recheck, it is no longer `rejected`.
- When correcting the link of a published job, do not change its `reviewed_at`. Undo finds each job by its saved pair.
- Never backdate `published_at`. It must be the moment a job first became public, never earlier, because the new-jobs line at session start (#445) counts jobs by that day.
- Nothing is deleted. Every change can be reversed with the statements at the end.

### Save the batch time

```sql
SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS batch_time;
```

### Build the saved list

Run it right after the batch's last publishing statement, or right after a stop, never later. List every job approved for publishing in the batch, and use the start time in place of `1970-01-01T00:00:00.000Z`. It returns the approved jobs published since the start time: a job published before it belongs to an earlier batch.

```sql
SELECT job_id, reviewed_at
FROM community_jobs
WHERE publication_status = 'published'
  AND reviewed_at >= '1970-01-01T00:00:00.000Z'
  AND job_id IN ('community-job-0000000000000001', 'community-job-0000000000000002')
ORDER BY job_id;
```

### Publish the approved jobs

```sql
WITH checked(job_id, canonical_url, provider_url, company, role) AS (VALUES
  ('community-job-0000000000000001', 'https://jobs.ashbyhq.com/example/00000000-0000-4000-8000-000000000001', 'https://jobs.ashbyhq.com/example', 'Example Co', 'Software Engineer'),
  ('community-job-0000000000000002', 'https://job-boards.greenhouse.io/example/jobs/1000000002', 'https://job-boards.greenhouse.io/example', 'Example Co', 'Backend Engineer'))
UPDATE community_jobs
SET publication_status = 'published',
    review_status = 'maintainer-reviewed',
    published_at = COALESCE(published_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE publication_status = 'pending'
  AND EXISTS (
    SELECT 1 FROM checked
    WHERE checked.job_id = community_jobs.job_id
      AND checked.canonical_url = community_jobs.canonical_url
      AND checked.provider_url = community_jobs.provider_url
      AND checked.company = community_jobs.company
      AND checked.role = community_jobs.role
  )
RETURNING job_id, reviewed_at;
```

### Reject the jobs that failed a rule

Only waiting jobs change. A job published in the meantime stays published.

```sql
WITH checked(job_id, canonical_url, provider_url, company, role) AS (VALUES
  ('community-job-0000000000000003', 'https://jobs.lever.co/example/00000000-0000-4000-8000-000000000003', 'https://jobs.lever.co/example', 'Example Co', 'Data Engineer'))
UPDATE community_jobs
SET publication_status = 'rejected',
    review_status = 'maintainer-reviewed',
    rejected_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE publication_status = 'pending'
  AND EXISTS (
    SELECT 1 FROM checked
    WHERE checked.job_id = community_jobs.job_id
      AND checked.canonical_url = community_jobs.canonical_url
      AND checked.provider_url = community_jobs.provider_url
      AND checked.company = community_jobs.company
      AND checked.role = community_jobs.role
  )
RETURNING job_id;
```

Then confirm that the feed serves every job in the batch (see "Correct a job link during review" above). A job appears on the site job board only after the automatic open-check has confirmed it. The check takes 5 jobs every 5 minutes, and the board's list and caches add up to about an hour, so allow 5 to 6 hours for 300 jobs. If the feed refuses any published job, no further batch starts until the feed serves the whole batch again. Report it as in R11 and wait for the reply: `Reject 42` or `Undo batch N`. Correcting the job's link instead also needs the approver's reply. Then check the feed again.

### Check which jobs changed

Use this after a statement failed or stopped answering, and for saved jobs that an undo did not return. A job published again keeps its first `published_at`, so `reviewed_at` tells which jobs this batch changed: those at or after the start time.

```sql
SELECT job_id, publication_status, reviewed_at, published_at, rejected_at
FROM community_jobs
WHERE job_id IN ('community-job-0000000000000001', 'community-job-0000000000000002');
```

### Undo a batch

Put the batch's saved pairs in the list, at most 50 per statement, in place of the example pairs (whose time matches no job). Only jobs that are still published with exactly the saved `reviewed_at` change. A job that was taken back, published again by a later batch or changed since has a different `reviewed_at` and is not touched. The batch's rejected jobs stay rejected.

```sql
WITH saved(job_id, reviewed_at) AS (VALUES
  ('community-job-0000000000000001', '1970-01-01T00:00:00.000Z'),
  ('community-job-0000000000000002', '1970-01-01T00:00:00.000Z'))
UPDATE community_jobs
SET publication_status = 'rejected',
    review_status = 'maintainer-reviewed',
    rejected_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE publication_status = 'published'
  AND EXISTS (
    SELECT 1 FROM saved
    WHERE saved.job_id = community_jobs.job_id
      AND saved.reviewed_at = community_jobs.reviewed_at
  )
RETURNING job_id;
```

Compare the returned IDs with the saved list. For every saved job that was not returned, run "Check which jobs changed":

- `rejected`: it was already taken back. Nothing to do.
- `pending`: it was set back to waiting. Nothing to do.
- `published` with a newer `reviewed_at`: a later batch published it again, or someone edited it outside this guide. Leave it unless the person who approved the undo confirms it should go too. Then run this statement with its current pair.

To take back a single published job of a batch (`Reject 42`), run this statement with that job's one saved pair. It changes the job only while it is still published by that batch, so a job that is waiting is never rejected by mistake. An empty result means nothing changed: the job is still as it was, and a feed refusal is not resolved.

### Set a wrongly rejected job back to waiting

The job then waits for a later batch. Its open-check result is cleared, so if it is published again it is checked before it reappears on the job board. `published_at` and `rejected_at` are kept as history. A job published once before keeps its first publication day, so the new-jobs line does not count it a second time.

```sql
UPDATE community_jobs
SET publication_status = 'pending',
    review_status = 'unreviewed',
    liveness_status = 'unknown',
    last_checked_at = NULL,
    closed_at = NULL,
    reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE job_id = 'community-job-0000000000000003'
  AND publication_status = 'rejected'
RETURNING job_id;
```

The `--json` output lists the job when it changed. An empty list means the job was not rejected, and nothing changed.

The site job board's list is rebuilt every 30 minutes, so a change shows there within about an hour.
