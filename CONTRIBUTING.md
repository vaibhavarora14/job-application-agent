# Contributing

Thanks for improving Job Application Agent. Changes should be focused, reproducible, and safe for people who keep private job-search data on their machines.

## Before opening a pull request

1. Start from the current `main` branch and keep one logical change per pull request.
2. Keep non-test changes near 300 lines or fewer. Split larger work unless a maintainer agrees that the change is mechanically reviewable.
3. Run:

   ```sh
   npm ci
   npm run check
   npm test
   npm run privacy-audit
   npm run smoke:package
   npm run check:native-artifacts
   ```

4. Add a regression test for every bug fix. The test must fail without the fix and assert observable behavior rather than mocked call order.
5. Complete the pull request template. Security or privacy vulnerabilities must use the private process in [`SECURITY.md`](SECURITY.md), not a public pull request.

## High-risk changes

Installer, persistence, local-state, release-workflow, package-metadata, and security-policy changes receive additional operating-system and Node.js compatibility checks. Their tests must cover:

- failure after each filesystem or scheduler side effect;
- rollback and the state reported after failure;
- ownership boundaries for recursive deletion or replacement;
- malformed, missing, symlinked, and non-regular filesystem entries where relevant;
- concurrent access and stale ownership where relevant.

Claims such as **atomic**, **safe**, **exact**, **verified**, or **never** need a direct test or a precise explanation of what remains outside the guarantee.

## External PR checklist (ledger / installer)

For ledger-lock, installer, or persistence changes (see [#14](https://github.com/vaibhavarora14/job-application-agent/pull/14) and [#15](https://github.com/vaibhavarora14/job-application-agent/pull/15)):

1. Synchronize with current `main` before requesting re-review.
2. Add the adversarial regressions already required on those PRs—do not invent weaker substitutes:
   - **Lock reclaim (#14):** a live lock cannot be reclaimed solely because of age; a replacement lock cannot be deleted after ownership changes; a failed metadata write closes and removes the newly created lock.
   - **Installer persistence (#15):** malformed/truncated status recovery; symlink and other non-regular package entries; runner/scheduler command consistency; rollback after every post-activation failure; configuration truthfulness; package-version consistency; uninstall preserving unrelated shared logs/state.
3. Expect the full Ubuntu/macOS/Windows × Node 20/24 matrix and the required `quality-gate` to pass.
4. Resolve every review conversation and request re-review. Owner bypass is not used for external contributions.

Security and privacy vulnerabilities still follow [`SECURITY.md`](SECURITY.md).

## Ops monitors

Four scheduled workflows open or update `ops-alert` issues when a threshold is crossed:

- **Ops health** probes the public health, founding-intent, webhook, payment-webhook and homepage contracts every 30 minutes. It alerts after two consecutive scheduled failures and closes the alert after recovery.
- **Ops submit quality** checks the previous 24 hours of `application_submitted` telemetry on weekdays at 04:00 UTC. It flags missing telemetry and unknown or under-one-second duration buckets.
- **Ops pending work** checks public and hosted open work at 04:15 and 14:15 UTC on weekdays for external work, failing CI, stale green Dependabot PRs, P0 issues and Sentry-linked issues.
- **Ops funnel report** runs on Mondays at 04:30 UTC. It writes aggregate counts to the run summary: the first-run funnel for installs that started in the last 30 days (ran a command, set up a profile or résumé, scored a job, submitted), and per-site submit success (distinct jobs submitted ÷ distinct jobs whose employer form was opened, per install) for CLI 3.8.19+ over the last 28 days, with installs, pauses and errors per site. It alerts when a site with 10 or more jobs opened from at least 3 installs is below 50% success; a low site with fewer installs is listed but does not alert. An install with a test marker on any of its events is excluded, and fixture/test domains never count as submits. It prints no install ids or job details. Offline: `node scripts/ops/funnel-report.mjs --dry-run --rows-file path/to/rows.json` with `{ "firstRun": [...], "sites": [...] }`.

Configure `POSTHOG_PERSONAL_API_KEY` with `query:read` on PostHog project 556627. Configure `OPS_GH_TOKEN` as a fine-grained, read-only token for the private `jobappagent-hosted` repository. `GITHUB_TOKEN` is used for public-repository reads and issue alerts. Missing optional secrets produce a skip message.

The monitors create the `ops-alert` label when needed. To inspect behavior without issue changes, use **Actions → workflow → Run workflow** and leave `dry_run` enabled; scheduled runs always operate normally. Health dry runs still make the HTTP probes, submit-quality dry runs still query PostHog, and pending-work dry runs inventory repositories. Submit-quality logic can also run offline with `node scripts/ops/submit-quality.mjs --dry-run --events-file path/to/events.json`.

### Scripted test batches

An unmarked batch looks like real use and can raise a false site alert, so mark it before its first command. Nothing guesses later: neither a large volume nor a local checkout counts as a test.

```bash
export JAA_TEST=1 JOB_APPLICATION_AGENT_STATE_DIR="$(mktemp -d)"
export JOB_APPLICATION_AGENT_CLOUD_CONFIG="$JOB_APPLICATION_AGENT_STATE_DIR/no-cloud.json"
export JOB_APPLICATION_AGENT_KEYCHAIN_SERVICE="com.vaibhavarora.job-application-agent.test-$$"
```

- Export all four. The state directory alone does not isolate a configured private cloud ledger or the saved profile. Then run `profile set --stdin` with made-up details: on a Mac that still holds the old Codex-era Keychain profile, the first profile read would otherwise copy it into the test entry. Afterwards, remove that entry with `security delete-generic-password -s "$JOB_APPLICATION_AGENT_KEYCHAIN_SERVICE"`.
- `JAA_TEST=1` sends no analytics to production. Events stay in the local queue, and a later normal command drops them unsent.
- To check the live relay on purpose, add `JAA_TEST_LIVE_TELEMETRY=1`. The CLI then reports its version as `X.Y.Z-test` from the first event, under a separate test identity in `telemetry-test/`, and never sends the saved name or email. The ops reports exclude that identity. The public totals on the website do not exclude it: its install, scored jobs, submits and outcomes are added for good. It can also share confirmed public jobs, because community sharing is separate from this marker. Keep these runs rare, never use one for simulated submits, and run `sources sharing disable` after the exports above and before anything else.
- Normal use of a local checkout needs no setting and counts as real use.
- The marker covers new events only. A batch run without it, or on a CLI older than this rule in live mode, is not marked afterwards.

## Review and merge

All required checks and review conversations must be complete. New commits dismiss stale approvals. Do not ask a maintainer to bypass quality gates for an external contribution.
