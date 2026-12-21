# Job Application Agent cloud state

Use the installed `job-application-agent` CLI for all profile, résumé, ledger, outcome, round, and attention operations. When `cloud status` reports the v2 backend, commands reconcile authenticated record operations automatically; never use the retired whole-file push/pull flow.

Acquire the shared application-run lease before browser transmission, create an intent immediately before submission, and confirm it only after visible ATS success. Download the canonical résumé through `resume path` and upload by direct absolute path. Never send private state to the telemetry or community Workers.

The per-host bearer token is owner-only local configuration. Full protocol: `state-worker/AGENT.md`.

# Scripted test batches

Before the first CLI command of any scripted or repeated test run (batch form opens, prove/E2E loops, simulated applications), export these in the shell that starts every command. They mark the run and keep it out of the real state directory, private cloud ledger and saved profile:

```bash
export JAA_TEST=1 JOB_APPLICATION_AGENT_STATE_DIR="$(mktemp -d)"
export JOB_APPLICATION_AGENT_CLOUD_CONFIG="$JOB_APPLICATION_AGENT_STATE_DIR/no-cloud.json"
export JOB_APPLICATION_AGENT_KEYCHAIN_SERVICE="com.vaibhavarora.job-application-agent.test-$$"
```

Then store a made-up profile with `profile set --stdin` before anything reads the profile. Such a run sends no analytics. Do not set `JAA_TEST` for a real candidate's applications, including from a local checkout: that is real use and must count. Details: "Scripted test batches" in `CONTRIBUTING.md`.
