import assert from "node:assert/strict";
import test from "node:test";

// Root `npm test` also discovers site tests without the site's --import, so register the loader here too.
// The module under test imports `cloudflare:workers`, so it is loaded dynamically, after the loader.
import "./support/cloudflare-workers-loader.mjs";
import { setCloudflareTestWaitUntil } from "./support/cloudflare-test-env.mjs";
import { FOUNDING_EVENTS, hashPurchaseId } from "../lib/posthog.mjs";

const {
  captureFoundingServerEvent,
  resetFoundingServerEventWarningsForTests,
  trackFoundingServerEvent,
} = await import("../lib/founding-server-events.mjs");

const purchaseId = "11111111-1111-4111-8111-111111111111";
const projectKey = "phc_unit_test_key";

function mockPostHog(status = 200) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response("{}", { status });
  };
  return { calls, fetch };
}

test("trackFoundingServerEvent hands the capture to waitUntil and does not block the caller", async () => {
  resetFoundingServerEventWarningsForTests();
  const posthog = mockPostHog();
  const kept = [];
  const pending = trackFoundingServerEvent(
    { POSTHOG_PROJECT_API_KEY: projectKey, POSTHOG_FETCH: posthog.fetch },
    { event: FOUNDING_EVENTS.CHECKOUT_CREATED, purchaseId, properties: { status: "checkout_created", reused: false } },
    { waitUntil: (promise) => kept.push(promise) },
  );
  assert.equal(kept.length, 1);
  assert.equal(kept[0], pending);
  // Nothing has been sent synchronously: the response can go out first.
  assert.equal(posthog.calls.length, 0);
  assert.deepEqual(await Promise.all(kept), [{ ok: true, skipped: false }]);
  assert.equal(posthog.calls.length, 1);
});

test("the default waitUntil comes from cloudflare:workers", async () => {
  resetFoundingServerEventWarningsForTests();
  const posthog = mockPostHog();
  const kept = [];
  const restore = setCloudflareTestWaitUntil((promise) => kept.push(promise));
  try {
    trackFoundingServerEvent(
      { POSTHOG_PROJECT_API_KEY: projectKey, POSTHOG_FETCH: posthog.fetch },
      { event: FOUNDING_EVENTS.PAYMENT_CONFIRMED, purchaseId, properties: { status: "succeeded" } },
    );
  } finally {
    restore();
  }
  assert.equal(kept.length, 1);
  await Promise.all(kept);
  assert.equal(posthog.calls[0].body.event, FOUNDING_EVENTS.PAYMENT_CONFIRMED);
});

test("captured events are personless, keyed by the purchase hash, and carry no raw id or PII", async () => {
  resetFoundingServerEventWarningsForTests();
  const posthog = mockPostHog();
  await captureFoundingServerEvent(
    { POSTHOG_PROJECT_API_KEY: projectKey, POSTHOG_FETCH: posthog.fetch },
    { event: FOUNDING_EVENTS.PAYMENT_CONFIRMED, purchaseId, properties: { status: "succeeded", amount: 4900, currency: "USD" } },
  );
  const [{ url, body }] = posthog.calls;
  const hash = await hashPurchaseId(purchaseId);
  assert.equal(url, "https://us.i.posthog.com/i/v0/e/");
  assert.equal(body.event, "founding_payment_confirmed");
  assert.equal(body.distinct_id, hash);
  assert.equal(body.properties.purchaseIdHash, hash);
  assert.equal(body.properties.offer, "founding_90_days");
  assert.equal(body.properties.$process_person_profile, false);
  assert.equal(body.properties.$geoip_disable, true);
  const sent = JSON.stringify(body);
  assert.equal(sent.includes(purchaseId), false);
  assert.equal(/@/.test(sent), false);
});

test("a missing project key is reported once per isolate, without secrets or ids", async () => {
  resetFoundingServerEventWarningsForTests();
  const logs = [];
  const log = (message) => logs.push(message);
  const input = { event: FOUNDING_EVENTS.CHECKOUT_CREATED, purchaseId };
  assert.deepEqual(await captureFoundingServerEvent({}, input, { log }), { ok: false, skipped: true });
  assert.deepEqual(await captureFoundingServerEvent({ POSTHOG_PROJECT_API_KEY: "  " }, input, { log }), { ok: false, skipped: true });
  assert.equal(logs.length, 1);
  assert.deepEqual(JSON.parse(logs[0]), {
    message: "posthog_server_capture_failed",
    event: "founding_checkout_created",
    reason: "missing_project_api_key",
  });
});

test("an upstream rejection is reported with its status only", async () => {
  resetFoundingServerEventWarningsForTests();
  const logs = [];
  const posthog = mockPostHog(401);
  const env = { POSTHOG_PROJECT_API_KEY: projectKey, POSTHOG_FETCH: posthog.fetch };
  const input = { event: FOUNDING_EVENTS.PAYMENT_CONFIRMED, purchaseId };
  await captureFoundingServerEvent(env, input, { log: (m) => logs.push(m) });
  await captureFoundingServerEvent(env, input, { log: (m) => logs.push(m) });
  assert.equal(logs.length, 1);
  assert.deepEqual(JSON.parse(logs[0]), {
    message: "posthog_server_capture_failed",
    event: "founding_payment_confirmed",
    reason: "http_status",
    status: 401,
  });
  assert.equal(logs[0].includes(projectKey), false);
  assert.equal(logs[0].includes(purchaseId), false);
});

test("never throws into the money path: network errors, throwing waitUntil, throwing logger", async () => {
  resetFoundingServerEventWarningsForTests();
  const env = {
    POSTHOG_PROJECT_API_KEY: projectKey,
    POSTHOG_FETCH: async () => { throw new Error("network down"); },
  };
  const pending = trackFoundingServerEvent(
    env,
    { event: FOUNDING_EVENTS.CHECKOUT_CREATED, purchaseId },
    { waitUntil: () => { throw new Error("no request context"); }, log: () => { throw new Error("log sink down"); } },
  );
  assert.deepEqual(await pending, { ok: false, skipped: false });
});
