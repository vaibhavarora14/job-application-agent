# Owned apply fixtures + LIVE_APPLY gate

Self-hosted ATS-shaped apply forms for prove / smoke / E2E. **Default CI and prove runners must never submit to real employer jobs.**

## Fixture URLs

| ATS | Local (package static server) | Hosted (after site deploy) |
|-----|-------------------------------|----------------------------|
| Greenhouse | `http://127.0.0.1:4173/fixtures/greenhouse/` | `https://jobappagent.com/fixtures/greenhouse/` |
| Lever | `http://127.0.0.1:4173/fixtures/lever/` | `https://jobappagent.com/fixtures/lever/` |
| Ashby | `http://127.0.0.1:4173/fixtures/ashby/` | `https://jobappagent.com/fixtures/ashby/` |
| SmartRecruiters (Next, then Submit) | `http://127.0.0.1:4173/fixtures/smartrecruiters/` | `https://jobappagent.com/fixtures/smartrecruiters/` |
| Workable | `http://127.0.0.1:4173/fixtures/workable/` | `https://jobappagent.com/fixtures/workable/` |
| Workday (stops on Review) | `http://127.0.0.1:4173/fixtures/workday/` | `https://jobappagent.com/fixtures/workday/` |

Confirmation pages (submit target):

- `/fixtures/greenhouse/confirmation.html`
- `/fixtures/lever/confirmation.html`
- `/fixtures/ashby/confirmation.html`
- `/fixtures/smartrecruiters/confirmation.html`
- `/fixtures/workable/confirmation.html`

Each confirmation page includes clear **Thank you for applying (fixture)** text so Playwright / `detectConfirmation` can treat it as success.

The SmartRecruiters and Workable fixtures (#407) copy the parts of public apply pages that trip a generic submit probe; the pages were looked at only (nothing filled or sent). SmartRecruiters is two steps: step 1 ends with **Next** (`oc-button[data-test="footer-next"]`) and also has a `type="submit"` phone country-code button and Apply With Indeed / LinkedIn buttons; step 2 (`questions.html`) ends with **Submit**. The live last step was not seen, so its markup here is assumed. Workable is one page whose header has a "Search for jobs" submit button and a "Log in / Sign up" link (Workable's own job-seeker account, not a sign-in the application needs), and whose form has a **Cancel** submit button before **Submit application** (`data-ui="apply-button"`). Confirmation wording on both is fixture-only. `allowSubmit` stays false, so `prove-apply` keeps its Greenhouse, Lever and Ashby set; unit tests cover the submit probe, blockers and confirmation on these pages.

The Workday fixture is built from the public page structure of a live Workday posting (looked at only: no account, no form submitted). It starts at the Start Your Application chooser and walks Create Account, Sign In, email verification, My Information, My Experience, Application Questions, Voluntary Disclosures, Review and a confirmation page. Nothing is sent: the pages only link to each other. `allowSubmit` stays false, so `prove-apply` never submits it. Account creation, sign-in, email codes, CAPTCHA, legal and voluntary-disclosure pages pause through the attention queue. Review stops before Submit until the candidate replies **submit**; unit tests cover that and the confirmation page. The public compare page stays "not yet submitted to or tested".

Allowlist source of truth: [`test-jobs.json`](./test-jobs.json) (`kind: "fixture"` | `"vendor-sandbox"`).

## Serve locally

```bash
node job-application-agent/scripts/serve-apply-fixtures.mjs
# → http://127.0.0.1:4173/fixtures/...
```

Hosted copies live under `site/public/fixtures/` and ship with the Cloudflare Worker asset bundle on deploy. Prefer these owned fixtures over vendor sandboxes for CI.

## LIVE_APPLY

`assertApplyUrlAllowed(url)` (see `scripts/ats/apply-url-gate.mjs`) refuses any URL that is not on the allowlist unless:

```bash
LIVE_APPLY=1
```

When `LIVE_APPLY=1`, the gate logs an explicit warning and allows a one-off real employer URL (ops / Mac-home proof only — never default CI).

Gate enforcement for resume→submit / prove scripts:

| Env | Effect |
|-----|--------|
| `APPLY_URL_GATE=1` or `CI=true` or `PROVE_APPLY=1` | Enforce allowlist (unless `LIVE_APPLY=1`) |
| `APPLY_URL_GATE=0` | Disable gate (Hosted interactive buyer path) |
| `LIVE_APPLY=1` | Allow non-allowlisted URLs; always logged |

## Ledger marking

Fixture / vendor-sandbox applies store `applyKind: "fixture"` or `"vendor-sandbox"` (equivalent to “source=fixture” for metrics). The kind is taken from this allowlist. A caller-supplied `fixture` or `vendor-sandbox` on any other URL is refused, and a mismatched label on an allowlisted URL is stored as the allowlist kind. Those entries:

- are skipped for community job contribution
- do not emit `application_submitted` usage telemetry
- are excluded from effective submission / round confirmation counts

`source` / `applicationChannel` remain the ATS channel (`greenhouse`, `lever`, `ashby`).

## Vendor sandboxes (kind=`vendor-sandbox`)

Optional non-employer demos on the allowlist (not default CI):

- `https://jobs.ashbyhq.com/ashby-embed-demo-org…`
- Ashby posts whose title contains `[ASHBY] - For Testing Use Only` (pass `pageTitle` into the gate)
- `https://jobs.lever.co/leverdemo…`

Real employer URLs (e.g. Confluent) are **not** allowlisted.
