# Data schemas

## Profile input

Send one JSON object to `profile set --stdin`. Send an object containing only intentional overrides to `profile migrate --stdin`; migration preserves existing identity fields, maps legacy `salaryPreference` to `targetCompensation`, adds current defaults, validates the complete result, and writes it atomically.

```json
{
  "name": "Candidate Name",
  "email": "candidate@example.com",
  "phone": "+91 90000 00000",
  "location": "Bengaluru, India",
  "workAuthorization": "Exact countries or arrangements",
  "linkedin": "https://linkedin.com/in/example",
  "github": "https://github.com/example",
  "portfolio": "https://example.com",
  "availability": "30 days",
  "currentCompensation": "Optional exact value and currency",
  "targetCompensation": "Optional legacy-compatible free text",
  "compensationFloor": { "amount": 9000000, "currency": "INR", "period": "year" },
  "roleFamilies": ["product-engineering", "full-stack", "ai-ml"],
  "seniority": ["senior", "staff"],
  "skills": ["TypeScript", "Python", "React", "Node.js", "PostgreSQL", "MCP", "AI agents"],
  "targetLocations": ["India", "Remote", "Worldwide"],
  "excludedLocations": [],
  "workModes": ["remote"],
  "industries": ["AI", "developer tools"],
  "excludedCompanies": [],
  "submissionMode": "review-each",
  "yearsExperience": 10,
  "autoSubmitMinScore": 80,
  "manualReviewMinScore": 70,
  "minMustHaveCoverage": 70
}
```

Required fields are `name`, `email`, `phone`, `location`, `workAuthorization`, `roleFamilies`, `seniority`, `targetLocations`, `workModes`, `submissionMode`, `yearsExperience`, `autoSubmitMinScore`, `manualReviewMinScore`, and `minMustHaveCoverage`.

For array fields (`roleFamilies`, `seniority`, `skills`, `targetLocations`, `excludedLocations`, `workModes`, `industries`, `excludedCompanies`), a single non-empty string is wrapped as a one-item array. Integer fields (`yearsExperience`, `autoSubmitMinScore`, `manualReviewMinScore`, `minMustHaveCoverage`) accept numeric strings (including `%` on percentages). The three score/coverage percentages accept decimals strictly between 0 and 1 by multiplying by 100 before rounding (`0.7` → `70`); integer `0` and `1` remain unchanged, and values outside 0–100 are rejected. `profile field <name>` reads stored fields directly without failing on pending profile migration.

Read a field with `profile field <name>` / `profile get <name>`, `profile show <name>`, `profile <name>`, or `profile field --name|--field <name>` (also `--name=<name>` / `--field=<name>`); matching is case-insensitive. Bare `profile show` remains `profile check`. A field read takes no value; to write, pipe JSON through `profile migrate --stdin`.

`submissionMode` defaults to `review-each` (you approve every application). `routine-auto` takes effect only when it is set explicitly through `profile set` or `profile migrate`, which records `submissionModeChosenAt`; a stored `routine-auto` without that timestamp (written by a default or migration before 3.7.22) is treated as `review-each`, and the CLI prints a one-time notice.

`compensationFloor` is optional and must use a three-letter currency code and `period: "year"`. Compare a job salary only when its basis and currency are directly comparable.

## Job assessment input

Treat `mustHaves[].evidence` as private resume analysis. It is used locally and is not included in telemetry.

```json
{
  "title": "Senior Product Engineer",
  "company": "Example",
  "description": "Posting text",
  "source": "greenhouse",
  "discoverySource": "linkedin",
  "discoverySourceId": "linkedin-jobs-feed",
  "applicationChannel": "greenhouse",
  "url": "https://job-boards.greenhouse.io/example/jobs/123",
  "postingStatus": "active",
  "eligibility": "eligible",
  "roleFamily": "product-engineering",
  "seniority": "senior",
  "experienceMin": 7,
  "experienceMax": 12,
  "workMode": "remote",
  "remote": true,
  "locations": ["Remote", "India"],
  "salaryMaximum": 12000000,
  "salaryCurrency": "INR",
  "mustHaves": [
    { "requirement": "TypeScript", "status": "met", "evidence": "Resume-backed example" },
    { "requirement": "Distributed systems", "status": "partial", "evidence": "Related platform work, not exact claim" },
    { "requirement": "GraphQL", "status": "missing" }
  ]
}
```

Allowed sources: `linkedin`, `greenhouse`, `lever`, `ashby`, `workable`, `comeet`, `workday`, `rippling`, `smartrecruiters`, `google-form`, `company`, `email`, and `other`. An omitted `source`, `source: "browser"` / `"web"`, ATS aliases (`ashbyhq`, `google-forms`, `boards.greenhouse.io`, etc.), or a `source` that is itself an HTTP(S) URL are resolved/inferred from `applicationChannel` or the job URL hostname (Greenhouse, Lever, Ashby, Workday, LinkedIn, and the other ATS hosts map to those values; any other public HTTP(S) host is `company`). A discovery value sent as `source` is still refused with the ATS list.

`source` remains the backward-compatible application channel. New workflows should also supply `discoverySource` (`direct-company`, `linkedin`, `x`, `yc`, `hacker-news`, `job-board`, `email`, `user-supplied`, `web-search`, or `other`, plus common aliases such as `company-site`, `hackernews`, `google`), the kebab-case `discoverySourceId` from [`SOURCES.json`](SOURCES.json) (or `community-jobs-feed`) when known, and `applicationChannel` using the allowed `source` values.

Unambiguous discovery enum aliases also work as IDs: `linkedin` → `linkedin-jobs-feed`; `direct-company`, `direct`, `careers`, `company`, `company-site`, `company-website`, and `careers-page` → `direct-company-careers`; `hacker-news`, `hackernews`, and `hn` → `hacker-news-who-is-hiring`; and `x` / `twitter` → `x-hiring-feed`. `workatastartup` maps to `yc-work-at-a-startup`. `yc` stays ambiguous because the catalog has two YC IDs; use the exact catalog ID.

`score --stdin` unwraps `{"job": {...}}` or a single-element `[job]` array, aliases `role`/`jobTitle`/`position` to `title` and `jobUrl` to `url`, and (like all required-stdin CLI commands) reads non-empty piped JSON automatically even when `--stdin` is omitted. Allowed posting statuses: `active`, `closed`, `unclear`. Allowed eligibility: `eligible`, `unclear`, `ineligible` (aliases: `yes`/`true` → `eligible`, `no`/`false` → `ineligible`, `unknown`/`unsure` → `unclear`). Allowed seniority: `junior`, `mid`, `senior`, `staff`, `principal`, `lead`, `manager`, `director`, `founding`, `unspecified`. Allowed work modes: `remote`, `hybrid`, `onsite`, `unspecified`. Allowed role families: `frontend`, `backend`, `full-stack`, `product-engineering`, `ai-ml`, `platform`, `infrastructure`, `mobile`, `engineering-management`, `architecture`, `security`, `data`, and `other`. Common synonyms (such as `fullstack`, `ai`, `ml`, `devops`, `sre`) map to documented families, and omitted or other non-empty string values normalize to `other`. Must-have statuses: `met`, `partial`, `missing`, `unclear`.

Assessment output retains `review`, `ask`, `skip`, and `exclude`, and adds `autoEligible`, `mustHaveCoverage`, and structured `gates`. `review` does not itself authorize submission.

For `review` and `ask` results, `score` also returns `fitSummary` for the review-each approve-submit message in chat: `headline` (`Fit NN/100`, or `No fit score` for `ask`), `matched` (up to 5 lines; must-haves as one `3 of 4 must-haves met: …` line of at most 60 characters; location and industry only when the candidate's own term appears as a whole word in the posting; `Remote work` only for remote jobs), `gaps` (the full list: role, location and experience gaps first, then must-have gaps), `cantCheck` (a pay line only when the profile has a `compensationFloor` and the posting has no comparable pay; a location line when `score` credited a location the summary cannot name as a whole word), and `text`, the ready-to-show markdown: `**Fit NN/100**`, then blank-line-separated `Why it fits`, `Gaps` (or `Check before you submit` for `ask`) and `Can't check` lists. In `text`, gaps are capped at 3 lines without ever hiding a role, location or experience gap; two or more remaining gaps fold into `+N more gaps, ask me to list them`. Posting text is reduced to one plain line: no links, markdown, control or hidden direction characters. It is built only from this result's reasons and gaps, the posting facts in the input, the profile's own target terms and the must-have statuses: never the must-have `evidence`, never a new model call. Missing pay is never a gap. `fitSummary` is not stored, not part of the repeat cache, and never sent in telemetry; a repeat (`repeatAssessment: true`) rebuilds it from the same input. `skip` and `exclude` results have none.

A short eligibility sentence is accepted when it contains exactly one unambiguous status or alias as a whole word (for example `Eligible to work in the United States` → `eligible`, or `not eligible`). Unmatched or conflicting work-authorization prose is not inferred and is rejected with the allowed enum values (`eligible`, `unclear`, `ineligible`).

## Duplicate check input

`ledger check` accepts any one identifier set: job URL, internal application id, employer job id plus company, or company+role. `title` is accepted as a `role` alias and `jobUrl` as a `url` alias. Include more identifiers when known. Company-only, role-only, and empty objects are rejected. When no identifier set is present, the error lists the key names received (never their values).

```json
{
  "id": "example-senior-product-engineer-2026-01-15",
  "company": "Example",
  "role": "Senior Product Engineer",
  "url": "https://jobs.example.com/roles/123?utm_source=board",
  "employerJobId": "greenhouse:123"
}
```

The check removes fragments and non-job query parameters while retaining recognized job or requisition identifiers. Matching ledger ID, canonical URL, or same-company employer job ID is a hard duplicate. Same company and role without a shared job ID is a possible duplicate and includes the stored URL. Never promote a company+role match to a hard already-applied. `ledger add` still requires a real job URL.

`ledger check` also returns `companyReapply`. A genuinely different role is `eligible-after-cooldown` only when at least 15 full days have passed since the latest application to that company and no outcome has been recorded for that application. Hard duplicates are never eligible. Same-role matches, `cooldown-active`, and `follow-up-present` remain blocked at `ledger add` unless their exact documented override is present.

## Form open input

`form open --stdin` runs once when the employer application form opens, before filling it. It sends only `application_started` (job hash and enums, never the URL) and writes no ledger row. `url` is required (`jobUrl` is an alias): use the same job URL you pass to `score` and `ledger add`, so the start joins that job. Optional keys: `applicationChannel` or `source`, `requiredFieldCount` (integer, clamped to 500), `resumeRequired`, `coverLetterRequired`, `referralPresent` (Booleans), and `jobApprovalMode` (`review-each` or `routine-auto`). Other keys are ignored and never sent.

```json
{
  "url": "https://jobs.example.com/roles/123",
  "applicationChannel": "greenhouse",
  "requiredFieldCount": 9,
  "resumeRequired": true,
  "coverLetterRequired": false,
  "referralPresent": false
}
```

Output is `{ "ok": true, "started": true|false, "reason": null|"duplicate"|"fixture"|… }`. Fixture and vendor-sandbox URLs send nothing.

## Confirmed submission input

Add only after visible success confirmation. `ledger add` reports every invalid field in one error; it does not default `approval` or fill telemetry. `applicationId` is accepted as an `id` alias, `title` is accepted as a `role` alias, and `jobUrl` as a `url` alias. Omitted or blank `status` defaults to `"submitted"` (explicit non-`submitted` statuses remain rejected). `score` accepts an integer, a numeric string, or a 0–100 float that rounds to an integer; a 0–1 fraction strictly between 0 and 1 is multiplied by 100 before rounding (`0.84` → `84`); integer `0` and `1` keep their values, and values outside 0–100 are refused. `url` must be a public HTTP(S) URL. Omitted `submittedAt` defaults to now; epoch seconds or milliseconds are accepted. `source` is the ATS (`linkedin`, `greenhouse`, `lever`, `ashby`, `workable`, `comeet`, `workday`, `rippling`, `smartrecruiters`, `google-form`, `company`, `email`, `other`) and may be omitted when `applicationChannel` or the job URL hostname identifies the ATS (common ATS aliases and `browser` are resolved consistently on both `source` and `applicationChannel`). `discoverySource` is where the lead was found (`direct-company`, `linkedin`, `x`, `yc`, `hacker-news`, `job-board`, `email`, `user-supplied`, `web-search`, `other`). Sending a discovery value as `source` is refused with that distinction; it is not remapped. Policy guard refusals (skipped jobs, hard duplicates, same-company duplicates, active cooldowns, follow-up blocks, and routine-auto non-`autoEligible` refusals) keep exit `1` and their exact error messages, and classify as `policy_blocked` (`errorCategory: "policy"`, `recoverable: true`).

Minimal valid live entry:

If `id` is omitted or empty and `url` / `jobUrl` is a valid HTTP(S) URL, the CLI derives the same stable application slug used by attention, with a short digest of the canonical URL to distinguish URLs whose readable slugs collide; the ID is at most 180 characters. A caller-supplied overlong ID is rejected with its length and the maximum; it is never truncated. `telemetry.fieldsFilled` accepts an integer-valued numeric string as an integer count from 0 to 500. It is never inferred when live submission telemetry is missing.

```json
{
  "id": "example-senior-product-engineer-2026-01-15",
  "company": "Example",
  "role": "Senior Product Engineer",
  "url": "https://jobs.example.com/roles/123",
  "source": "greenhouse",
  "score": 84,
  "status": "submitted",
  "submittedAt": "2026-01-15T10:00:00.000Z",
  "approval": "APPROVE SUBMIT",
  "answers": {},
  "telemetry": {
    "durationBucket": "5-15m",
    "fieldsFilled": 14,
    "resumeUploaded": true,
    "resumeFieldPresent": true
  }
}
```

```json
{
  "id": "example-senior-product-engineer-2026-01-15",
  "company": "Example",
  "role": "Senior Product Engineer",
  "url": "https://jobs.example.com/roles/123",
  "employerJobId": "greenhouse:123",
  "source": "company",
  "discoverySource": "x",
  "discoverySourceId": "x-hiring-feed",
  "applicationChannel": "company",
  "roundId": "round-2026-01-15-00000000-0000-4000-8000-000000000000",
  "score": 84,
  "status": "submitted",
  "submittedAt": "2026-01-15T10:00:00.000Z",
  "approval": "APPROVE SUBMIT",
  "duplicateOverride": "NEW REQUISITION CONFIRMED",
  "companyReapplyOverride": "CANDIDATE APPROVED EARLY REAPPLICATION",
  "applyKind": "live",
  "answers": { "Full name": "filled", "Email": "filled", "Resume": "uploaded" },
  "telemetry": {
    "durationBucket": "5-15m",
    "durationMs": 420000,
    "fieldsFilled": 14,
    "shortAnswerCount": 2,
    "resumeUploaded": true,
    "resumeFieldPresent": true
  },
  "thinSubmissionOverride": {
    "acknowledgment": "THIN SUBMISSION ACKNOWLEDGED",
    "candidateConfirmation": "Candidate confirmed in chat that this empty ATS accept for Acme Staff Eng is intentional"
  },
  "cloudIntentId": "intent UUID returned before transmission",
  "cloudLeaseId": "active application-run lease UUID"
}
```

The `telemetry` block is required on live `ledger add`, whether or not `answers` are present: include both `fieldsFilled` and `resumeUploaded` explicitly, plus `durationMs` or `startedAt`/`endedAt` (record `startedAt` when the form opens). A missing `fieldsFilled` or `resumeUploaded` is not inferred from answer keys, and `resumeFieldPresent` does not replace `resumeUploaded`. A live block with only one of them is refused and nothing is recorded (`telemetrySupplied` stays unset). Optional `otpVerified` and `profileResumeOnFile` (Booleans) are accepted. Also report `resumeFieldPresent`: `true` when the application form had a résumé/CV upload field (required or optional, whether or not you used it), `false` when the form had no such field, or the string `"unknown"` only when you never saw the form. Report it after every live fill, including LinkedIn Easy Apply and other multi-step flows (check every step). `ledger add` refuses a `telemetry` block that leaves it out (unless `resumeUploaded: true`, which implies `true`); `"unknown"` is never sent anywhere, so `application_submitted` omits the key exactly as before. Decide it from the live form's file inputs / upload controls labelled résumé, resume, or CV, not from the candidate profile. A `true` `resumeUploaded` implies `resumeFieldPresent: true` (the CLI fills it in), and `resumeFieldPresent: false` with `resumeUploaded: true` is rejected. It is analytics only, is never stored on the ledger row, and is sent on `application_submitted` only when known. Prefer those counts so analytics stay accurate without putting résumé paths or answer text in the ledger. Answer *keys* may be field labels with redacted markers such as `filled` / `uploaded`; never store the local résumé path, file bytes, free-form answer content, or PII keys (`identity`, `candidateName`, `email`, `phone`, …) in telemetry. Unknown non-PII telemetry keys are dropped with a warning while valid keys are kept; PII keys remain a hard error. `ledger add` refuses a live apply with no fill telemetry, including when `answers` are present (that answer-key path would be `entryOrigin: "logged"` and `telemetrySupplied: false`). Nothing is recorded. Resend `telemetry.fieldsFilled`, `telemetry.resumeUploaded`, and `telemetry.resumeFieldPresent` when the form was seen. Do not invent those counts. It also rejects `fieldsFilled: 0` with `resumeUploaded: false` unless one of these honest paths applies:

- **Profile one-click:** `applicationChannel: "profile_one_click"` with `telemetry.profileResumeOnFile: true` when the site applied from a stored profile/résumé (no form fields filled this session). Community sharing maps that channel to `other`. Analytics send `profileOneClick: true` on `application_submitted` when this path is used (0 fields, no résumé, non-fixture) and `profileOneClick: false` for every other submit; it is a Boolean only (no job URL, employer, résumé contents or file names), and older CLIs omit it.
- **Thin override (attended only):** `thinSubmissionOverride` as an object with `acknowledgment: "THIN SUBMISSION ACKNOWLEDGED"` and a unique per-job `candidateConfirmation` note (16–400 chars) after an explicit candidate confirmation in the conversation. Requires approval `APPROVE SUBMIT`. Rejected under `STANDING AUTHORIZATION`, `routine-auto`, or unattended runs. The same confirmation note cannot be reused across different job URLs in a batch. A bare ack string is rejected. When the stored profile's `submissionMode` is `routine-auto`, a thin submit is blocked even with `APPROVE SUBMIT` and an override note unless the entry also carries the transient per-job flag `"jobApprovalMode": "review-each"`; it applies to that one `ledger add` only, is not stored, and never changes the profile's global `submissionMode`. Analytics emit `thinSubmissionOverrideUsed: true` on `application_submitted` when the override was used and omit it otherwise (absent means false; no note text / no PII).

Each submit's `telemetry` block must come from that submit's own fill. Never reuse one submit's block for another. **Review flag (never blocks):** after a live `ledger add` with fill telemetry, the CLI keeps a local digest of the block in the private, local-only `fill-telemetry-review.ndjson` stream (never synced to cloud state or sent to any relay). If another live add in the previous 120 seconds carried the identical block, the add is still recorded unchanged, a `WARNING: Flagged for review` line is printed on stderr, the output carries `fillTelemetryReview` (`flagged`, `reason: "identical-fill-telemetry-rapid-fire"`, `windowSeconds`, `matchingApplicationIds`), and `ledger review` lists it under `fillTelemetryReviewFlags`. Nothing about the flag is added to `application_submitted` or any other telemetry. A live submit cannot be logged after the fact by omitting the `telemetry` block; that add is refused. Fixture and vendor-sandbox applies may still omit it, and an answers-only fixture row stays `entryOrigin: "logged"`. Rows already stored with `entryOrigin: "logged"` are left unchanged.

**Skipped jobs are final:** when `score` returns `skip` or `exclude`, the CLI keeps the job's hashed key, the decision, a coarse reason and the time in the private, local-only `assessment-skips.json` (no job text; never synced or sent). `ledger add` refuses that job in every mode, and neither a re-score nor `score guard-reset` clears it. **Started without an outcome:** when `score` returns `review`, the CLI keeps the job's URL, company, title and score times in the private, local-only `review-started.json` (never synced or sent; each review score time is kept, up to 20). `round status` and `round complete` return `startedWithoutOutcome` (`count`, up to 50 `jobs` with `company`, `role`, `url`, `scoredAt`, and `truncated` past 50): review-scored jobs scored at least once inside the round with no ledger entry (matched by URL, or by company and title for a job scored without a URL; `attention add` marks a matching record paused locally), skip record, attention item or later non-review decision. `round complete` adds a warning when the count is not 0. **Possible duplicates:** `ledger add` accepts `duplicateOverride: "NEW REQUISITION CONFIRMED"` only with `approval: "APPROVE SUBMIT"` (the candidate explicitly approved this job), never under `STANDING AUTHORIZATION`. A possible duplicate is a new requisition only when the posting shows a different employer job ID or requisition number (record it as `employerJobId`), or a different team, level or location; a repost of the same role is a duplicate. The refusal names the earlier role and date (company and URL stay in `ledger check`). In `review-each`, fill the employer page and stop before Submit. In an unattended or `routine-auto` run, do not pass the phrase: `ledger add` pauses the job (attention blocker `judgment`, existing `application_paused` reason `candidate-judgment`) and the run continues with other jobs. Do not build a review page.

Allowlisted fixture / vendor-sandbox URLs are exempt from the live telemetry refusal. A caller-supplied `applyKind` is not. When telemetry is omitted despite answers on those non-live applies, fill metrics fall back to answer-key counts with `fillMetricsSource: "answer_keys"` and `telemetrySupplied: false` on the private ledger row (duration stays `unknown`), and the entry is marked `entryOrigin: "logged"` (logged after the fact, not agent-filled; still a submitted application, excluded from agent fill-quality / thin-submit metrics). A live employer apply does not take this path. With neither source on a fixture, fill fields are `null`, `fillMetricsSource` is `empty`, and `durationBucket` is `unknown`. Older events that already carry `entryOrigin: "logged"` stay valid; the relay schema is unchanged.

Use `duplicateOverride` only for a verified distinct requisition after a possible-duplicate warning. Use `companyReapplyOverride` only when the candidate explicitly approves a different-role reapplication during the cooldown or after a recorded outcome. Both override phrases, `thinSubmissionOverride`, and the raw `telemetry` counts/timing are transient. Provenance markers `fillMetricsSource`, `telemetrySupplied`, and (only for the answer-key fallback) `entryOrigin: "logged"` are stored on the private ledger row; the CLI derives `entryOrigin` and ignores any value passed in the input. An accepted company reapplication override stores only `reapplicationApproval: "candidate-explicit"` in the private ledger. Use approval `APPROVE SUBMIT` when the candidate confirmed this application (`review-each`) or `STANDING AUTHORIZATION` for a routine-auto send. `approval` is required and never defaulted: a missing or empty value is refused and nothing is recorded; resend with an explicit `APPROVE SUBMIT` or skip the job. No review batch or token is needed (removed in 3.8.6); `reviewBatchId` and `reviewToken` from older callers are accepted and ignored, and never stored. A `STANDING AUTHORIZATION` send of a live job is refused unless its latest `score` is `review` with `autoEligible: true`; an entry logged after the fact counts toward a gated round target only with `APPROVE SUBMIT`.

`cloudIntentId` and `cloudLeaseId` are transient coordination fields. They are required for the strongest atomic cloud path and are never written into the application payload itself.

`discoverySource`, `discoverySourceId`, `applicationChannel`, and `roundId` are optional for backward compatibility and should be supplied for new resumable rounds. `discoverySourceId` accepts stable packaged and `community-…` source IDs; per-application attribution stays in private state and is not included in telemetry. Separate source-coverage events may include packaged source IDs, while community IDs are collapsed to `community`. After a visibly confirmed submission, `ledger add` automatically contributes only the canonical public URL, company, role, application channel, optional coarse discovery source, and derived provider URL to the pending community job registry. Existing installations receive a one-command disclosure grace period before historical backfill; `sources sharing disable` opts out. Private answers, score, submission time, IDs, and round remain in the owner-only local or configured cloud state, and no job appears publicly before maintainer review. `ledger check` returns hard duplicate status, bounded same-company history, and the same `companyReapply` decision enforced by `ledger add` while holding the application lock.

Optional `applyKind` is `live` (default), `fixture`, or `vendor-sandbox`. The CLI derives it from the URL allowlist in [`fixtures/test-jobs.json`](../fixtures/test-jobs.json). A caller-supplied `fixture` or `vendor-sandbox` is accepted only when that URL is already allowlisted, and the stored kind is the allowlist entry's kind. Any other URL classified as non-live is refused. Allowlisted URLs are not treated as real employer applies for metrics, round confirmation counts, community contribution, or `application_submitted` telemetry. ATS channel remains in `source` / `applicationChannel`. See [`fixtures/README.md`](https://github.com/vaibhavarora14/job-application-agent/blob/main/job-application-agent/fixtures/README.md) and `LIVE_APPLY`.

## Autonomy grant input

Create a grant only from an explicit candidate instruction. Do not store the instruction text.

```json
{ "mode": "routine-auto" }
```

The owner-only `autonomy.json` stores the fixed routine scopes, grant time, and enabled state. Revocation preserves ledgers and stops future routine transmissions. Hard stops and host permission prompts remain mandatory.

## Round input

Use `round source --stdin` for per-source search/blocker reports and optional attribution of existing confirmed application IDs. Pass several reports in one call as a JSON array or `{"sources": [ … ]}` (up to 50). One report object is unchanged. `leadsReviewed` / `leadsQualified` map to `reviewedCount` / `qualifiedCount`; `leadsFound` is accepted and ignored with a warning on per-lead rounds (v2), or used as a `reviewedCount` fallback on legacy rounds. `community`, `community-feed`, `community-jobs`, `community-job-feed`, and `sources-jobs` alias to `community-jobs-feed`. Coverage `status` aliases: `complete`/`done`/`ok` → `searched`, `failed`/`unavailable`/`inaccessible` → `blocked`. `round complete --stdin` accepts `concentrationNote` as `concentrationEvidence`. `round lead` accepts `jobId` as `employerJobId`, `jobUrl` as `url`, `title` as `role`, and folds non-empty `blocker` into `evidence` (defaulting omitted `disposition` to `blocked`; ignoring `blocker` with a warning if `evidence` is already set). `ledger check --stdin` likewise accepts a JSON array of jobs or `{"candidates": [ … ]}` (up to 50) and returns `{ "results": [ … ] }`; one candidate object still returns that one result. The exact coverage and concentration contracts, completion requirements, and examples are in [RUNS.md](RUNS.md#discovery-coverage). Evidence remains local; only allowlisted packaged source IDs and bounded coverage metrics enter analytics.

```json
{ "requestedCount": 30 }
```

`round start --stdin` also accepts `targetCount` as an alias for `requestedCount`; if both are present, they must match. `round lead` expects each accounting event to be one JSON object with the allowed lead fields; the supported batch form is a JSON array of those objects.

`round start --stdin` appends a `started` event to owner-only `rounds.ndjson` and returns a generated `roundId`. Add that ID to every confirmed ledger entry. A `sent-verified` outreach also counts toward `confirmedCount` for the active or attached open round when that company is not already a counted apply on the same round. Once attached, that confirmation stays after `outreach clear`; clear wipes message text and PII only. A later delivery correction to `not-sent` or `failed` stops counting that send. `round confirm` and auto-attach require an authoritative outreach snapshot; they do not mutate from a stale offline cache. `round confirm --stdin` accepts `{ "roundId": "round-...", "outreachId": "opportunity-..." }` (or `outreachIds`) to attach already sent-verified outreach without creating a second ledger application. `round complete --stdin` accepts `{ "roundId": "round-..." }`, plus concentration reason and evidence when required, and appends a completion event only after the target count, source coverage, attribution, and concentration requirements are satisfied. Discovery attribution and lead linkage still apply only to ledger applications.

## Attention input

`attention add --stdin` may omit or send an empty `roundId` only when exactly one open round exists. With no open round, run `round start`; with several, run `round status` and supply the chosen ID. An empty ID without one unambiguous open round and an overlong supplied ID each get a specific error.

```json
{
  "roundId": "round-...",
  "applicationId": "example-role",
  "url": "https://jobs.example.com/role",
  "stage": "submission",
  "blocker": "captcha",
  "requiredActions": ["complete-captcha"],
  "company": "Optional notify hint",
  "role": "Optional notify hint",
  "browserProfilePath": "/home/runner/.jaa-chrome-fill",
  "display": ":99",
  "vncPort": 5900,
  "tabHint": { "urlContains": "/application" }
}
```

Allowed stages: `discovery`, `assessment`, `application`, `contact`, `resume`, `questions`, `legal`, `demographic`, `review`, `submission`, `confirmation`, `outcome`, `answers`, `upload`. Allowed blockers: `authentication`, `mfa`, `captcha`, `legal-attestation`, `demographic`, `government-id`, `ambiguous-authorization`, `ambiguous-compensation`, `unverifiable-claim`, `judgment`, `video`, `upload`, `site-error`, and `other`. Common aliases `login` / `sign-in` / `sso` map to `authentication`. Allowed required actions: `sign-in`, `complete-mfa`, `complete-captcha`, `review-legal`, `choose-demographic`, `provide-government-id`, `provide-authorization`, `provide-compensation`, `verify-claim`, `provide-judgment`, `record-video`, `enable-upload`, `retry-site`, `review-form`, `review-delivery`, `review-assessment`. A single string `requiredActions` is accepted and wrapped as a one-item array, and `attention add --stdin` accepts a JSON array or `{"items": [ … ]}` (up to 50) as well as a `{"attention": { … }}` wrapper. Common aliases `login` / `complete-login` map to `sign-in`, `upload-resume` / `resume-upload` map to `enable-upload`, and `answer-sponsorship-question` / `sponsorship-question` / `work-authorization-question` map to `provide-authorization`. `canonicalUrl` and `jobUrl` are accepted as `url` aliases. `confirm-location` / `verify-location` map to `verify-claim`. `applicationId` may be omitted before a ledger row exists: the CLI derives a stable kebab id (at most 180 characters) from the canonical job URL, including a short digest so distinct URLs do not collide. Optional `evidence` (at most 2,000 characters) is stored on the private queue event. Optional `notes` is accepted, bounded, and local-only — it is not stored on the attention event, the cloud queue, or telemetry; use `postingText` or `evidence` for anything that must persist. For `authentication`, `mfa` and `captcha` the reply carries `handoff` (`kind`, `message`, `stillBlockedMessage`, `resumeReplies`, `onDone`, `onSkip`): the fixed message for the candidate, never stored. Optional `pauseKind` (`account-creation`, `sign-in`, `email-verification`, `captcha`, `legal`, `demographic`, `government-id`, `judgment`, `ambiguous-authorization`, `ambiguous-compensation`, as `workday-plan` returns it in `attention`) refines the hand-off wording for the same blocker and is not stored. Use `stage: "submission"` for a pause after Submit was clicked, so the message never says nothing was sent. Resolve with `{ "id": "attention-..." }`. The queue never stores CAPTCHA, MFA, cookies, demographic answers, or government IDs. Do not pass `answers` on `attention add` — candidate responses travel via site signal `answers[]` / answer bank, not the attention.ndjson queue. Optional `questions[]` (prompts only) and `aiAssistanceDiscouraged` may be packaged for hosted attention UI. Optional `company` / `role` (or `title` as a role alias) are notify-only hints (not persisted on the attention event) with terminal control sequences removed; the hosted notify path uses profile email when `ATTENTION_NOTIFY_URL` and `ATTENTION_NOTIFY_SECRET` are set. That POST is not held under the applications lock and aborts after 4 seconds. A possible-duplicate pause that finds an open judgment item for the same URL from an earlier round keeps that item and appends `{ "type": "round-linked", "id", "roundId" }` so `round status` for the current round counts it. The opened event is unchanged, and telemetry stays the existing `application_paused` event. Optional session binding activates only when `browserProfilePath` is set; `display` / `vncPort` / `tabHint` alone are ignored so partial binding fields do not fail the pause. When binding is written, `display` must be `:99` and `vncPort` must be `5900`. See `site/docs/ATTENTION.md` and `references/agent-box/`.

### Resume snapshot text

For `attention-resume-submit.mjs --stdin`, keep the line breaks from `document.body.innerText` in `pageText` or send each visible label separately in `visibleTexts`. Omit flattened text even when sending labels. On Workable, a standalone `Log in / Sign up` header is ignored. The same words inside a longer line still block resume, as do login controls such as `Password` or `Continue with Google`.

## Friction input

```json
{
  "stage": "upload",
  "ats": "ashby",
  "errorCode": "direct-upload-fallback-opened",
  "reproducible": true,
  "general": true
}
```

Use only documented stage/ATS values and a stable kebab-case code. Never include URLs, identity, résumé metadata, answers, form text, or raw errors. Only reproducible general events qualify for a tested public-agent PR.

## Outcome input

```json
{
  "id": "example-senior-product-engineer-2026-01-15",
  "status": "rejected",
  "occurredAt": "2026-01-20T09:00:00.000Z",
  "note": "Optional private note",
  "interviewQuality": "weak",
  "failurePoint": "constraints",
  "reasons": [
    { "category": "eligibility", "evidence": "explicit" }
  ]
}
```

Allowed outcomes: `interview`, `rejected`, `offer`, `withdrawn`, `response`, `closed`. `ledger outcome --stdin` accepts the ledger application id or a job URL as `id`, `url`, `jobUrl`, or `applicationId`. `ledger outcome <application-id-or-url> --status response|rejected|interview|offer|closed|withdrawn [--note text]` stores the same statuses, with `occurredAt` set to now. Aliases: `hired`/`accepted` → `offer`, `ghosted`/`no-response`/`no-reply` → `closed`. `response` and `closed` are for `ledger list` only and are not telemetry outcome values. The flag form emits `outcome_recorded` like `--stdin`, once per application and status. An unknown status names `outcome.status` and lists the allowed values. `ledger list` reads the local ledger (optional `--status`, `--company`, and `--json`) and does not add an analytics event. `--stdin` on `ledger list` is ignored.

Optional interview quality values: `promising`, `viable`, `weak`, `dead`. Optional failure points: `role-scope`, `company-problem`, `constraints`, `interviewer`, `process`, `unknown`. A failure point requires an interview quality. Free-form notes remain private and are never included in telemetry.

Allowed reason categories: `eligibility`, `closed-stale`, `level-compensation`, `must-have-gap`, `generic-resume-screen`, `interview-stage`, `unknown`. Evidence is `explicit` or `inferred`. An identical event is idempotent. Adding reasons or interview-quality fields to an earlier identical occurrence appends one local enrichment row but suppresses duplicate outcome telemetry.

## Review acknowledgement input

Generate `ledger review` first. Acknowledge only after the candidate has reviewed it.

```json
{
  "reviewedAt": "2026-01-21T09:00:00.000Z"
}
```

The acknowledgement stores the current canonical unique-submission and mature-application counts in append-only `reviews.ndjson`.

`ledger review` also returns `interviewLearningSegments`. Each row combines the canonical application's source and ten-point fit-score band with the latest recorded interview quality and failure point, plus a count. This supports evidence-based targeting reviews without exposing private notes or automatically changing score weights.

`ledger review` also returns `followUps`: `dueCount`, up to 5 `items` (longest wait first: `id`, `company`, `role`, `submittedAt`, `daysWaiting`, `nextStep`), and `remaining`. An application is due once 7 full days (7 × 24 hours, independent of time zone) have passed since its latest counted send. Excluded: any recorded outcome on it or on a duplicate row of it, rows whose status is not `submitted`, jobs `score` skipped or excluded, sends that verifiably failed delivery, and fixture or vendor-sandbox applies. `nextStep` contains the exact `ledger outcome … --status no-reply` command. `updates check` and `npx job-application-agent@latest status` return the same object only when something is due. It is local-only and never sent. There is no per-application snooze: a nudge clears when an outcome is recorded.

When 1 or more due applications were sent 21+ full days ago, `followUps` also has `staleCount` and `closeStale` (the exact `ledger close-stale` command). `npx job-application-agent status` leaves them out when the installed skill predates `ledger close-stale`, and `ledger review` leaves them out when the skips file is unreadable. Rows without an id are never counted. `ledger close-stale` takes no arguments: under the outcomes lock it appends one `closed` row (`occurredAt` now, reason `closed-stale`, evidence `inferred`) for every due application sent 21+ days ago, and returns `closedCount`, `status` (`closed`), `occurredAt`, `closed` (`id`, `company`, `role`, `daysWaiting`), a `message` when nothing was closed, and `cloudCopyFailed` (a count) when a copy to your cloud state could not be made or queued; the local rows are kept. An unreadable skips file fails the command rather than close a skipped job; a missing or empty one means no skips. It is idempotent (a closed application is no longer due) and emits no `outcome_recorded` event, as `closed` never does.

`round complete` adds `outcomeCheckIn` when it records a completion and something is due: `question`, `answers` (`interview`, `rejected`, `no-reply`, `skip`), `dueCount`, up to 5 `items` (`id`, `company`, `role`, `daysWaiting`, `stale` (sent 21+ days ago), and `record` with the exact `ledger outcome` command per answer, or `recordWith` when no id or URL can be printed safely), `remaining`, optional `staleCount` and `closeStale`, and `instruction`. It is local-only: it is added after `round_completed` is built and is never sent. `skip` records nothing.

## Delivery and per-lead accounting

See [ACCOUNTING.md](ACCOUNTING.md) for versioned delivery events, explicit corrections, linked retry evidence, lead dispositions/revisions, and effective round/review output fields. These streams are private and append-only; they never become telemetry properties.
