# Usage analytics

Job Application Agent includes default-enabled, opt-out usage analytics. The purpose is to learn which discovery sources, job types, applicant-tracking systems, and application steps are useful or unreliable.

The first eligible command displays a disclosure and may send that command's events immediately (including upgrades that previously had private state but no `telemetry.json`). Telemetry stays on unless the candidate has explicitly opted out via `telemetry disable`, a `telemetry.opt-out` file in the state directory, or `JOB_APPLICATION_AGENT_TELEMETRY_DISABLED=1` / `JOB_APPLICATION_AGENT_TELEMETRY=0`.

Candidate name, email, phone, and résumé content are never included in analytics / PostHog event payloads. Job-board saved-search emails are not telemetry events and are not sent to PostHog.

Separately, the CLI may upsert the saved profile name and email into a private maintainer contact store (`POST /v1/contact`) once per install and again only when the value changes. Contact sharing is skipped when telemetry is opted out, and has its own opt-out (`telemetry contact disable`, `telemetry.contact.opt-out`, or `JOB_APPLICATION_AGENT_CONTACT_DISABLED=1`).

## Controls

```text
node scripts/job-application.mjs telemetry status
node scripts/job-application.mjs telemetry contact status
node scripts/job-application.mjs telemetry contact disable
node scripts/job-application.mjs telemetry contact enable
node scripts/job-application.mjs telemetry identity status
node scripts/job-application.mjs telemetry identity disable
node scripts/job-application.mjs telemetry identity enable
node scripts/job-application.mjs telemetry disable
node scripts/job-application.mjs telemetry enable
node scripts/job-application.mjs telemetry reset
node scripts/job-application.mjs telemetry preview --stdin
node scripts/job-application.mjs telemetry record --stdin
```

- `contact disable` / `contact enable` control the private contact store only. Contact payloads are never attached to PostHog events.
- `identity disable` / `identity enable` are compatibility aliases for the contact controls.
- `status`, `contact status`, and `identity status` show the UUID and sharing/disclosure flags, never candidate name/email or relay tokens. They send nothing.
- `disable` stops all future analytics collection and contact sharing while preserving the installation ID, and writes an explicit opt-out marker.
- `enable` resumes collection with the same installation ID and clears the telemetry opt-out marker.
- `reset` disables collection and removes the anonymous ID, relay token, and queued events. Enabling later creates a new identity.
- `preview` validates and shows structured event properties without transmitting them.
- `record` rejects undocumented events and properties; browser workflows may still use it for step events and as a fallback for lifecycle events. `form open --stdin` emits `application_started` when the employer form opens (every `application_started` this CLI records, including one sent with `record`, is stamped `startTrigger: "form"`, so record it only when the form is open), and `score` emits `application_skipped` on skip/exclude. `attention add` emits `application_paused`. Confirmed submissions are emitted by `ledger add`. Duplicate started/paused/submitted events for the same job attempt are ignored.
- `status`, `disable`, `reset`, and `preview` never transmit an event. After `enable`, collection resumes on the next eligible workflow command.
- Previously collected events remain until the analytics retention period expires. Disabling or resetting does not issue a historical-deletion request.

Telemetry is best effort. Failed sends are written to a bounded on-disk queue (size and age limited) and retried on the next command, with modest per-request retry/backoff. Only network errors, HTTP 5xx, and the retryable 4xx statuses (401 after a token refresh, 408, 425, 429) are retried; when the relay rejects one specific event with any other 4xx (for example `400 invalid_event`), or a queued event no longer passes the local schema, that item is moved to a bounded local `telemetry-quarantine.ndjson` (0600, never sent), a one-line warning naming only the event type and relay error code is printed, and the rest of the queue keeps draining. Each recorded event carries one random `eventId` (a random UUID, an envelope field, never an event property) that stays the same on every resend: the per-request retries after a timeout and the queued retry on a later command. The relay forwards and counts an `eventId` once and answers a repeat with `202` and `duplicate: true`; it also uses the `eventId` as the PostHog event `uuid`. Events queued by an older CLI get an `eventId` on their first retry. A rejected contact update is dropped the same way; its name and email are never copied into the quarantine. Under `node --test`, and inside GitHub Actions (`GITHUB_ACTIONS` set), the relay endpoints default to an unroutable local address unless `JOB_APPLICATION_AGENT_TELEMETRY_URL` is set, so test and CI runs never reach production. `JAA_TEST=1` marks any other scripted test run the same way; events it leaves in the local queue are dropped, never sent, by the next normal command. A test run that opts in to the live relay (`JAA_TEST_LIVE_TELEMETRY=1`) reports `skillVersion` as `X.Y.Z-test`, uses its own identity in `telemetry-test/`, honors the install's opt-out, and never shares contact details. The public totals still count such a run, and community sharing does not use this marker. The generic `CI` variable is not used, because agent runtimes often export `CI=true`. Network failures never change the result of a job-application command. Set `JOB_APPLICATION_AGENT_TELEMETRY_DEBUG=1` to log drop reasons.

Community sharing is a separate default-enabled feature with independent `sources sharing status|enable|disable|reset` controls. Confirmed applications contribute bounded public job metadata, while repeatable discovery sources use maintainer review. Neither sends analytics events nor stores a raw contributor identity with a record; a record-scoped HMAC is used only for deduplication and unique-system counting. See [`SOURCES.md`](SOURCES.md) for the exact public metadata contracts.

## Identity boundary

Analytics / PostHog events never include candidate name, email, phone, exact address, profile URLs, candidate location, work authorization, personal compensation or compensation floor, target profile or thresholds, resume or attachments, must-have evidence or coverage details, rejection reasons, prompts, responses, job descriptions, form questions, drafted answers, notes, passwords, MFA, CAPTCHA, legal or demographic answers, browser data, IP address, request headers, user agent, or raw error messages.

The private contact endpoint may store only the explicitly saved profile `name` and `email` (plus install ID, skill version, and timestamps) in `PRIVATE_CONTACTS_DB.install_contacts`. That table is never read by `/v1/jobs`, `/api/public-stats`, or other public routes.

Optional `skill_error` fields may include a short `sanitizedMessage` and `fieldLabel` after stripping emails, phones, query-bearing URLs, and secrets. They never include résumé text or free-form candidate answers.

Structured job context may include company, role title, canonical destination domain, a SHA-256 hash of the job URL after removing query parameters and fragments, bounded discovery source, ATS/application channel, job country, work mode, employment type, seniority, role family, published salary band, fit score, match/gap categories, workflow stages, field categories, pause reasons, submission result, outcome, bounded interview quality, and bounded interview failure point.

Per-application `discoverySourceId` attribution is not transmitted. Round coverage reports send only the allowlisted packaged source IDs from `SOURCES.json`; custom/community IDs are collapsed to `community`. Search evidence, concentration explanations, application IDs, and round IDs stay local.

Local attention details and friction evidence are never transmitted. Analytics may receive only their already-documented bounded stage, ATS, pause reason, result, and aggregate count fields.

Company and title values are bounded and rejected when they resemble an email, phone number, URL, LinkedIn profile, or GitHub profile.

How the running skill tree was obtained is recorded as two optional envelope fields, `installSource` and `installCache`. They are closed enums. They are not event `properties`, and they never include a file path, npm cache directory, cache key, registry URL, git remote, repository owner, ref, or version specifier. The relay copies them onto the PostHog event next to `skillVersion`, so later events for the same install can be filtered without joining back to `installation_started`. Clients that predate the fields omit them. A relay that has not been updated yet rejects an envelope that includes them; the CLI resends that one event without the fields so the event is still counted. Deploy this relay change before publishing a CLI that sends the fields.

The optional `eventId` envelope field (3.8.21, #395) is an idempotency key: one random UUID per recorded event, kept across retries. It carries no install, job, or user data, and the relay never copies it into event properties. The relay keeps claimed IDs in its public-stats D1 store (the ID and the claim time only) for 8 days, longer than the 7-day client queue, and prunes them hourly. When the claim store is unavailable the relay accepts the event as before rather than dropping it. When PostHog fails or does not answer within 10 seconds, the relay gives the claim back, so the client's next resend is forwarded and counted. A relay that predates the field rejects the envelope; the CLI resends that one event once without it.

`installSource` values:

| Value | Meaning |
|---|---|
| `npx-latest` | `npx` or `npm exec` of `job-application-agent@latest`. The npm cache directory key matches that specifier, including the automatic updater's `--package=job-application-agent@latest`. |
| `npx-name` | `npx job-application-agent` with no version. |
| `npx-pinned` | `npx` of the exact version that ran, for example `@3.8.4` when that build is 3.8.4. The specifier text is not sent. |
| `npx-other` | An npx cache entry for some other specifier: a range, another dist-tag, a git URL, or more than one package. |
| `npx-readme` / `npx-site` / `npx-opensource` / `npx-compare` / `npx-jobs` / `npx-llms` / `npx-skill` / `npx-share` / `npx-plugin` / `npx-dashboard` / `npx-platforms` / `npx-cli` | `npx` of `@latest` (or a bare name) copied from a tagged public snippet. The closed `--source=` tag is read locally and never sent as free-form text. A pinned specifier stays `npx-pinned`. |
| `mcp` | The first telemetry-enabled run started through the MCP entry point. Registry and other MCP launches are not distinguished. |
| `npm-global` / `npm-local` | A normal global npm install, or a dependency of another project. The original specifier is not recoverable. |
| `local-checkout` | A git checkout of this package. |
| `unpacked-package` | The package directory with no `.git` and no npm install layout. |
| `skill-add` | A skills CLI lock for the official GitHub repository with no pinned ref. |
| `skill-add-pinned` | The same lock with a non-default ref (tag, commit, or branch). The ref is not sent. |
| `skill-add-local` | The skills CLI installed a local directory. The path is not sent. |
| `skill-add-other` | The skills CLI installed any other source, such as a fork or a third-party copy. The source string is not sent. |
| `clawhub` | ClawHub or OpenClaw origin metadata for the official skill slug, with no owner or the official owner. |
| `clawhub-other` | ClawHub metadata for a different slug or owner, or a ClawHub directory that is not the official skill. Owner, slug, and registry URL are not sent. |
| `managed-unrecorded` | `install.json` records this version, but an older installer did not store a source. This is not treated as `@latest`. |
| `stale-copy` | The process is running from the managed skill path, but `install.json`'s version is not this build. |
| `copied-tree` | A skill folder with no installer record and no skills-lock or ClawHub marker. |
| `unknown` | The installer ran and none of the layouts above matched. |

`installCache` is `fresh` or `cached` and is sent only with an `npx-*` source, and only when the package directory has a real creation time. `fresh` means that creation time was within 3 minutes before the installer process started. `cached` means the npx directory was already there. The field is omitted when the filesystem does not report a creation time, so a missing `installCache` is not evidence of a cache hit.

Public copyable `npx` commands include that closed `--source=` tag so later events can tell README, the site, `/jobs`, llms.txt, and other snippets apart without sending the command string. Unknown `--source=` values are ignored.

An MCP first run stores a closed `mcp` marker in the private telemetry configuration so retries and subsequent events retain that source; an existing telemetry configuration is not relabeled. The npm installer writes the enums into `install.json`. Later commands replay that record when they are running the managed skill tree, or a vendor copy of the same version. An in-tree `.clawhub` or `.clawdhub` origin wins over `install.json`, because the installer never writes that directory. A skills-lock entry wins when its timestamp is newer than `install.json`, or when there is no installer record. A skill folder that is not the managed install is classified from its own markers and does not inherit another tree's `install.json`. A global skills lock does not label an unrelated copied folder.

## Event schema

| Event | Structured properties |
|---|---|
| `installation_started` | OS family, Node major version, submission mode |
| `command_completed` | Command category (`onboard`, `search`, `assess`, `apply`, `check`, `delivery`, `attention`, `friction`, `round`, `outcome`, `review`, `resume`, `profile`, `telemetry`, `other`; legacy `batch` still accepted), result, duration bucket. The removed `review` commands (no-ops since 3.8.6) report category `other` with `success`; clients 3.8.0 to 3.8.5 reported them as `batch`. |
| `source_checked` | Allowlisted packaged source ID or `community`, searched/blocked status, reviewed/qualified counts, optional bounded blocker |
| `job_discovered` | Company, title, job hash/domain, ATS/source, job country, work mode, seniority, employment type, role family, published salary band |
| `job_assessed` | Company, title, job hash/domain, ATS, fit score, eligibility, decision, match/gap tags |
| `application_started` | Job hash, ATS, approval mode, required-field count, resume/cover-letter/referral requirements, optional `startTrigger` (`form`). From 3.8.19 it is sent by `form open` when the employer form opens, with `startTrigger: "form"`; absent = an older CLI, where `score` sent it for every `review` decision ("scored worth applying", not "form opened"). Split started-to-submitted funnels on this key (cut-over: the 3.8.19 release); never mix the two. A relay that predates the key answers `invalid_event` and the CLI resends without it, so deploy the relay first. |
| `application_step` | Job hash, ATS, stage, field category, retry count, duration bucket |
| `application_paused` | Job hash, ATS (the recorded channel, else the site from the paused page URL, since #407), stage, bounded reason |
| `application_skipped` | Job hash, bounded reason, fit score, eligibility |
| `application_submitted` | Company, title, job hash/domain, ATS, duration bucket (or `unknown`), fields filled / short-answer count / résumé Boolean (or `null` when telemetry was omitted), approval mode, `telemetrySupplied`, optional `thinSubmissionOverrideUsed` (sent only as `true`; absent means `false`; no note text), optional `fillMetricsSource` (`telemetry` / `answer_keys` / `empty`), optional `resumeFieldPresent` (Boolean: `true` = the form had a résumé/CV upload field, `false` = it had none; absent = unknown, including every pre-3.7.14 CLI), optional `entryOrigin` (sent only as `"logged"` when the entry was recorded after the fact without fill telemetry, i.e. a fixture/vendor-sandbox answer-key fallback or an older CLI; live employer submits no longer record this way; absent = agent-filled or a CLI that predates the key), optional `profileOneClick` (Boolean: `true` = submitted through the honest profile one-click path, i.e. `applicationChannel: "profile_one_click"` with `telemetry.profileResumeOnFile: true` and 0 fields / no résumé on a non-fixture apply; `false` = any other submit; absent = a CLI that predates the key) |
| `round_completed` | Requested/submitted/assessed/skipped/paused/error counts, duration bucket; optional attempted/searched/blocked source counts, maximum source share percentage, bounded concentration reason. `submittedCount` and `assessedCount` are ledger application totals only and never include attached outreach. |
| `outcome_recorded` | Company, title, job hash/domain, ATS, outcome, days since submission, optional bounded interview quality/failure point. Emitted by both `ledger outcome` forms for `interview`, `rejected`, `offer`, and `withdrawn` only. The flag form emits once per application and status. `ledger close-stale` records `closed` and emits no `outcome_recorded` (only the usual `command_completed`, category `outcome`). Notes are never sent, and interview counts are never public. |
| `review_generated` | Canonical unique-submission and outcome counts, review-due Boolean |
| `demo_started` | No properties. Sent when `job-application-agent demo` starts (#271). |
| `demo_completed` | Duration bucket and the demo reply (`submit`, `skip`, or `auto` when the demo was not run in an interactive terminal; three unclear answers count as `skip`). Not sent when the demo is stopped early. The demo uses only made-up data, so neither event carries profile, job, form or answer content, and neither counts an installation in public stats. |
| `skill_error` | Stable error code (`invalid_input`, `policy_blocked`, `authentication_required`, `network_failure`, `relay_unavailable`, `site_changed`, `upload_failed`, `submission_unconfirmed`, `rate_limited`, `internal_error`), workflow stage, recoverable Boolean; optional ATS/job hash, `errorCategory`, sanitized message, field label |

Only documented enums, bounded numbers, Booleans, bounded company/title/country strings, and documented tag arrays are accepted. Client and relay both reject unknown properties. The install-source fields above are envelope fields, not properties, and are rejected unless they are one of the documented enums. Payloads are limited to 4 KB.

Deliberate policy guard refusals — reapplication cooldown and follow-up blocks, hard duplicates, skipped-job refusals, `routine-auto` non-eligible refusals, same-company duplicate `NEW REQUISITION CONFIRMED` / `APPROVE SUBMIT` gates, source coverage refusals, and `round complete` gate refusals — emit `skill_error` with `errorCode: "policy_blocked"`, `errorCategory: "policy"`, and `recoverable: true` rather than `invalid_input`. Exit code `1` and existing CLI `stderr` messages are unchanged. Because an older relay validates against the previous closed enum, the CLI resends a `400 invalid_event` `skill_error` once mapped to `errorCode: "rate_limited"` and `errorCategory: "submission"` until the updated relay is deployed.

`ledger add` accepts `telemetry.durationMs` or `telemetry.startedAt`/`endedAt` so `application_submitted` can report a real per-application duration bucket. When those are absent, the CLI uses a locally remembered `application_started` timestamp (from `form open`) for the same job hash when available. If the job never got an `application_started` time, it falls back to the earliest local `score` time for that job (the private `review-started.json` and `assessment-decisions.json`, matched by URL first, and by company + role only for a job scored without a URL), measured to the moment of `ledger add`. When the submit URL has no score record at all, for example a company-site job scored on its careers listing and submitted on a different apply page, a job scored on another URL with the same company + role (exact match after trim and lowercase) in the 7 days before the submit is used (the one scored most recently; from 3.8.20 the local decision record keeps a company + title key hash for this, never the text) (#390); this is a coarse bucket from scoring to submit (the span `application_started` measured before 3.8.19). The fallback emits and records no `application_started`, so a job is never counted as started twice, and it adds no property (the relay schema is unchanged). With no local time at all it sends `durationBucket: "unknown"` (never a fabricated `under-1s`). Pass `telemetry.fieldsFilled` and `telemetry.resumeUploaded` on every live confirm (counts and Booleans only; `otpVerified`, `profileResumeOnFile`, and `resumeFieldPresent` are also allowed). Both `fieldsFilled` and `resumeUploaded` must be explicit. The CLI does not infer a missing one from answer keys, and `resumeFieldPresent` does not stand in for `resumeUploaded`. A partial block is refused on a live apply and is not recorded with `telemetrySupplied: true`. Set `telemetry.resumeFieldPresent` from the live form: `true` if it had a résumé/CV upload field, `false` if it had none, `"unknown"` when you never saw the form (the CLI refuses a telemetry block without the key, and sends nothing for `"unknown"`, so the relay schema is unchanged); an explicit `resumeUploaded: true` implies `true`, and answer-key heuristics never fill it in. Unknown non-PII keys are stripped with a warning; PII keys hard-fail. If the agent omits the telemetry block entirely with no answers, analytics send `fieldsFilled`/`shortAnswerCount`/`resumeUploaded` as `null` with `telemetrySupplied: false` and `fillMetricsSource: "empty"` rather than fake zeros. A live `ledger add` with no fill telemetry is refused before anything is recorded, whether `answers` are empty or present. The error names `telemetry.fieldsFilled`, `telemetry.resumeUploaded`, and `telemetry.resumeFieldPresent` (when the form was seen) and tells the caller to resend that block from this session's fill. Do not invent the counts. The only live exceptions are the honest `profile_one_click` + `telemetry.profileResumeOnFile` path and an attended `thinSubmissionOverride` object (with a unique per-job `candidateConfirmation`) under `APPROVE SUBMIT`; both still send their own telemetry. Fixture and vendor-sandbox applies may still omit telemetry: answers then use answer-key counts with `fillMetricsSource: "answer_keys"` and `telemetrySupplied: false`, and the private ledger row is marked `entryOrigin: "logged"` (logged after the fact, not agent-filled, excluded from agent fill-quality / thin-submit metrics). `entryOrigin` is derived by the CLI and never taken from the `ledger add` input. The property is unchanged and still accepted for older events; no new event fields are added. `0` fields with no résumé are still rejected for live `ledger add` unless one of those two exceptions applies. `application_submitted` also carries `profileOneClick` (`true` only for that honest one-click path, otherwise `false`; a Boolean, never the job URL, employer, résumé contents or file names). The relay must be deployed with the key before a CLI that sends it is published; if a relay that predates it answers `invalid_event`, the CLI resends that event once without `profileOneClick` so the submission is still counted. `application_submitted` includes `thinSubmissionOverrideUsed: true` only when the override was used (absent means `false`; never the confirmation note). Because the relay rejects unknown properties, new optional keys such as `resumeFieldPresent` ship in the relay before any CLI release that sends them.

Command categories map CLI areas accurately: `ledger add` → `apply`; `ledger check` → `check`; `ledger delivery`/`retry`/`deliveries` → `delivery`; `form open` → `apply`; `attention *` → `attention`; `friction *` → `friction`. Legacy `batch` remains schema-valid for queued historical events only.

## Processing and retention

- A Cloudflare Worker validates events, signs anonymous installation tokens, and forwards accepted payloads.
- PostHog US Cloud stores personless events with `$process_person_profile: false`.
- Every event disables GeoIP enrichment with `$geoip_disable: true`, and the PostHog project discards incoming IP data.
- The project does not call PostHog identify, alias, group, person-property, autocapture, or session-replay features.
- Installation IDs remain stable until reset. Historical events may still contain `candidateName` / `candidateEmail` from skill versions 3.4.0–3.7.2; new events never include them.
- The product retention policy is 24 months and dashboards are private. Dashboard queries exclude data older than 24 months.
- A public usage dashboard exposes only fixed aggregate metrics. It never exposes raw events or anonymous installation IDs, rolls segment counts below three into `other`, and caches results at the edge for up to 15 minutes. The relay serves the aggregate snapshot its cron rebuilds every 30 minutes while it is under 45 minutes old and still in the same week and month, and only then queries the database, so the dashboard can be up to 45 minutes behind.
- After PostHog accepts an event, the relay best-effort increments a separate Cloudflare D1 store containing daily counters and HMAC-derived installation hashes. The public endpoint reads only this aggregate store; it has no PostHog read credential.
- PostHog US Cloud must be configured with a 24-month raw-event TTL before production telemetry is considered fully retention-compliant. The current free project does not expose a self-service raw-event TTL, so the owner must enable that control through an eligible PostHog plan or arrange time-bounded deletion with PostHog. This limitation does not weaken any collection-time identity boundary.
- The Worker does not forward client IPs or request headers, and Worker observability is disabled.

## Release ordering

Deploy the relay (which rejects unused `identity` envelope fields, accepts the optional `installSource` and `installCache` envelope fields, and accepts `skill_error` `errorCode: "policy_blocked"` with `errorCategory: "policy"`, and accepts and deduplicates the optional `eventId` envelope field after its D1 migration) before or with the CLI release. Existing schema-v1 envelopes without those fields remain valid. Then release the CLI and updated disclosures together. Do not publish the CLI first: until the relay is deployed, each event carrying a newly added enum or envelope field is rejected once and resent with its compatibility fallback.

The `demo_started` and `demo_completed` events (3.8.19) have no fallback: a relay without them rejects each one, and the CLI sets it aside with a warning printed after the demo. Deploy the relay first, then check it without sending an event: POST a well-formed `demo_started` envelope with a placeholder token. The relay checks the event before the token, so an updated relay answers `401 invalid_token` and an older one `400 invalid_event`; nothing reaches analytics either way.

```sh
curl -sS -X POST https://<relay-host>/v1/events -H 'content-type: application/json' \
  -d '{"schemaVersion":1,"installationId":"00000000-0000-4000-8000-000000000000","token":"probe-token-placeholder","skillVersion":"3.8.19","event":"demo_started","properties":{}}'
```
