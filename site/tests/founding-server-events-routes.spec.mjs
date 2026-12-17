// Local simulation of the two server-side founding events (hosted#56) through the built
// Worker: POST /api/checkout (reused-session branch, so no Dodo API call) and a signed
// Dodo `payment.succeeded` webhook built from a fixture. D1 is an in-memory SQLite
// database; every outbound fetch is intercepted, so nothing reaches PostHog or Dodo.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { setCloudflareTestEnv, setCloudflareTestWaitUntil } from "./support/cloudflare-test-env.mjs";
import { hashPurchaseId } from "../lib/posthog.mjs";

const PRODUCT_ID = "pdt_fixture_founding";
const PURCHASE_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_KEY = "phc_fixture_project_key";
// Standard Webhooks secret: "whsec_" + base64 bytes. Fixture only.
const WEBHOOK_SECRET = `whsec_${Buffer.from("fixture-webhook-secret-0123456789").toString("base64")}`;

/** Minimal D1 over node:sqlite: prepare/bind/run/first/all and batch. */
function createD1() {
  const db = new DatabaseSync(":memory:");
  const statement = (sql, params = []) => ({
    bind: (...values) => statement(sql, values.map((value) => (value === undefined ? null : value))),
    async run() {
      const result = db.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(result.changes) } };
    },
    async first() { return db.prepare(sql).get(...params) ?? null; },
    async all() { return { success: true, results: db.prepare(sql).all(...params) }; },
  });
  return {
    sqlite: db,
    prepare: (sql) => statement(sql),
    async batch(statements) { return Promise.all(statements.map((s) => s.run())); },
  };
}

function signWebhook(id, timestamp, body) {
  const key = Buffer.from(WEBHOOK_SECRET.slice("whsec_".length), "base64");
  const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  return { "webhook-id": id, "webhook-timestamp": String(timestamp), "webhook-signature": `v1,${signature}` };
}

async function loadWorker() {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  return (await import(workerUrl.href)).default;
}

// One database per file: the built stores cache "schema ready" at module level.
const db = createD1();

/**
 * Install env, waitUntil collector and fetch interceptors, then load the Worker (so any
 * fetch wrapper it installs wraps the interceptor). PostHog gets its own mock through
 * POSTHOG_FETCH; any other outbound request fails the test.
 */
async function installHarness() {
  const kept = [];
  const outbound = [];
  const realFetch = globalThis.fetch;
  const posthogFetch = async (url, init = {}) => {
    outbound.push({ url: String(url), body: typeof init.body === "string" ? init.body : null });
    return new Response("{}", { status: 200 });
  };
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    outbound.push({ url, body: null });
    throw new Error(`unexpected outbound fetch in test: ${url}`);
  };
  const restoreEnv = setCloudflareTestEnv({
    POSTHOG_FETCH: posthogFetch,
    DB: db,
    RATE_LIMIT_SALT: "fixture-rate-limit-salt",
    DODO_PAYMENTS_API_KEY: "fixture-dodo-api-key",
    DODO_PAYMENTS_WEBHOOK_KEY: WEBHOOK_SECRET,
    DODO_PRODUCT_ID: PRODUCT_ID,
    DODO_PAYMENTS_ENVIRONMENT: "test_mode",
    PUBLIC_SITE_URL: "https://jobappagent.com",
    POSTHOG_PROJECT_API_KEY: PROJECT_KEY,
    POSTHOG_HOST: "https://us.i.posthog.com",
  });
  const restoreWaitUntil = setCloudflareTestWaitUntil((promise) => kept.push(promise));
  const worker = await loadWorker();
  return {
    worker, db, kept, outbound,
    bindings: { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } },
    ctx: { waitUntil: (promise) => kept.push(promise), passThroughOnException() {} },
    restore() { restoreWaitUntil(); restoreEnv(); globalThis.fetch = realFetch; },
  };
}

/** The capture's own promise (it resolves to the capture result) must be among the waitUntil promises. */
async function assertCaptureKeptAlive(kept) {
  const settled = await Promise.all(kept);
  assert.ok(
    settled.some((value) => value && typeof value === "object" && value.ok === true && value.skipped === false),
    "the PostHog capture must be handed to waitUntil",
  );
}

function posthogEvents(outbound) {
  return outbound.filter((call) => call.url === "https://us.i.posthog.com/i/v0/e/").map((call) => JSON.parse(call.body));
}

test("POST /api/checkout (reused session) sends founding_checkout_created under waitUntil", async () => {
  const h = await installHarness();
  const { worker } = h;
  try {
    // Seed a reusable checkout row (same schema as lib/registration-store.ts; both use IF NOT EXISTS).
    h.db.sqlite.exec(`CREATE TABLE IF NOT EXISTS founding_purchases (id TEXT PRIMARY KEY NOT NULL, checkout_session_id TEXT UNIQUE,
      checkout_url TEXT, dodo_payment_id TEXT UNIQUE, dodo_customer_id TEXT, customer_email TEXT, product_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'created', amount INTEGER, currency TEXT, paid_at TEXT, activation_deadline_at TEXT,
      activated_at TEXT, access_expires_at TEXT, refund_id TEXT UNIQUE, refund_status TEXT, refund_requested_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    h.db.sqlite.prepare(`INSERT INTO founding_purchases (id,product_id,status,checkout_session_id,checkout_url)
      VALUES (?,?,'checkout_created','cks_fixture','https://test.checkout.dodopayments.com/session/cks_fixture')`).run(PURCHASE_ID, PRODUCT_ID);

    const response = await worker.fetch(new Request("https://jobappagent.com/api/checkout", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `founding_purchase=${PURCHASE_ID}`, "cf-connecting-ip": "203.0.113.7" },
      body: JSON.stringify({ utm_source: "fixture", email: "buyer@example.com" }),
    }), h.bindings, h.ctx);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).purchaseId, PURCHASE_ID);

    await assertCaptureKeptAlive(h.kept);
    const events = posthogEvents(h.outbound);
    assert.equal(events.length, 1);
    const [event] = events;
    assert.equal(event.event, "founding_checkout_created");
    assert.equal(event.distinct_id, await hashPurchaseId(PURCHASE_ID));
    assert.equal(event.properties.reused, true);
    assert.equal(event.properties.utm_source, "fixture");
    assert.equal(event.properties.$process_person_profile, false);
    const sent = JSON.stringify(event);
    assert.equal(sent.includes(PURCHASE_ID), false);
    assert.equal(sent.includes("buyer@example.com"), false);
  } finally {
    h.restore();
  }
});

test("signed Dodo payment.succeeded webhook sends founding_payment_confirmed under waitUntil", async () => {
  const h = await installHarness();
  const { worker } = h;
  try {
    const fixture = {
      business_id: "bus_fixture",
      type: "payment.succeeded",
      timestamp: "2026-12-17T00:00:00Z",
      data: {
        payload_type: "Payment",
        payment_id: "pay_fixture_1",
        total_amount: 4900,
        currency: "usd",
        customer: { customer_id: "cus_fixture", email: "buyer@example.com", name: "Fixture Buyer" },
        metadata: { purchase_id: PURCHASE_ID },
        product_cart: [{ product_id: PRODUCT_ID, quantity: 1 }],
      },
    };
    const body = JSON.stringify(fixture);
    const headers = { "content-type": "application/json", ...signWebhook("msg_fixture_1", Math.floor(Date.now() / 1000), body) };

    const response = await worker.fetch(new Request("https://jobappagent.com/api/webhooks/dodo", { method: "POST", headers, body }), h.bindings, h.ctx);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { received: true, activated: false });

    await assertCaptureKeptAlive(h.kept);
    const events = posthogEvents(h.outbound);
    assert.equal(events.length, 1);
    const [event] = events;
    assert.equal(event.event, "founding_payment_confirmed");
    assert.equal(event.distinct_id, await hashPurchaseId(PURCHASE_ID));
    assert.equal(event.properties.status, "succeeded");
    assert.equal(event.properties.amount, 4900);
    assert.equal(event.properties.currency, "USD");
    const sent = JSON.stringify(event);
    for (const value of [PURCHASE_ID, "buyer@example.com", "Fixture Buyer", "cus_fixture", "pay_fixture_1"]) {
      assert.equal(sent.includes(value), false, `event must not carry ${value}`);
    }
    // Only PostHog was called: no Dodo API, no Resend (no key configured).
    assert.deepEqual([...new Set(h.outbound.map((call) => new URL(call.url).host))], ["us.i.posthog.com"]);
  } finally {
    h.restore();
  }
});

test("an unsigned webhook is rejected and sends nothing", async () => {
  const h = await installHarness();
  const { worker } = h;
  try {
    const response = await worker.fetch(new Request("https://jobappagent.com/api/webhooks/dodo", {
      method: "POST",
      headers: { "content-type": "application/json", "webhook-id": "msg_x", "webhook-timestamp": String(Math.floor(Date.now() / 1000)), "webhook-signature": "v1,AAAA" },
      body: "{}",
    }), h.bindings, h.ctx);
    assert.equal(response.status, 401);
    await Promise.all(h.kept);
    assert.equal(posthogEvents(h.outbound).length, 0);
  } finally {
    h.restore();
  }
});
