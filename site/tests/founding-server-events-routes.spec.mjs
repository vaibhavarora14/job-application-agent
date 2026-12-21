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
  workerUrl.searchParams.set("test", `${process.pid}-${crypto.randomUUID()}`);
  return (await import(workerUrl.href)).default;
}

// One database per file: the built stores cache "schema ready" at module level.
const db = createD1();

/**
 * Install env, waitUntil collector and fetch interceptors, then load the Worker (so any
 * fetch wrapper it installs wraps the interceptor). PostHog gets its own mock through
 * POSTHOG_FETCH; any other outbound request fails the test.
 */
async function installHarness(statuses = [], database = db) {
  const kept = [];
  const outbound = [];
  const realFetch = globalThis.fetch;
  const posthogFetch = async (url, init = {}) => {
    outbound.push({ url: String(url), body: typeof init.body === "string" ? init.body : null });
    return new Response("{}", { status: await (statuses.shift() ?? 200) });
  };
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    outbound.push({ url, body: null });
    throw new Error(`unexpected outbound fetch in test: ${url}`);
  };
  const restoreEnv = setCloudflareTestEnv({
    POSTHOG_FETCH: posthogFetch,
    DB: database,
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

async function sendSuccess(h, purchaseId, paymentId, messageId) {
  const fixture = {
    business_id: "bus_fixture",
    type: "payment.succeeded",
    timestamp: "2026-12-17T00:00:00Z",
    data: {
      payload_type: "Payment",
      payment_id: paymentId,
      total_amount: 4900,
      currency: "usd",
      customer: { customer_id: "cus_fixture", email: "buyer@example.com", name: "Fixture Buyer" },
      metadata: { purchase_id: purchaseId },
      product_cart: [{ product_id: PRODUCT_ID, quantity: 1 }],
    },
  };
  const body = JSON.stringify(fixture);
  const headers = { "content-type": "application/json", ...signWebhook(messageId, Math.floor(Date.now() / 1000), body) };

  const response = await h.worker.fetch(new Request("https://jobappagent.com/api/webhooks/dodo", { method: "POST", headers, body }), h.bindings, h.ctx);
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), { received: true, activated: false });
}

test("signed Dodo payment.succeeded webhook sends founding_payment_confirmed under waitUntil", async () => {
  const h = await installHarness();
  try {
    await sendSuccess(h, PURCHASE_ID, "pay_fixture_1", "msg_fixture_1");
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
    // Repeat delivery and a second notification for the same purchase.
    for (const id of ["msg_fixture_1", "msg_fixture_2"]) {
      await sendSuccess(h, PURCHASE_ID, "pay_fixture_1", id);
      await Promise.all(h.kept);
      assert.equal(posthogEvents(h.outbound).length, 1);
    }
    // Only PostHog was called: no Dodo API, no Resend (no key configured).
    assert.deepEqual([...new Set(h.outbound.map((call) => new URL(call.url).host))], ["us.i.posthog.com"]);
  } finally {
    h.restore();
  }
});

test("distinct purchases by the same buyer keep separate confirmations", async () => {
  const h = await installHarness();
  try {
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    for (const [i, id] of ids.entries()) {
      await sendSuccess(h, id, `pay_distinct_${i}`, `msg_distinct_${i}`);
      await Promise.all(h.kept);
    }
    const events = posthogEvents(h.outbound);
    assert.deepEqual(events.map(e => e.distinct_id), await Promise.all(ids.map(hashPurchaseId)));
    assert.notEqual(events[0].uuid, events[1].uuid);
  } finally {
    h.restore();
  }
});

test("transient failure retries in waitUntil, then a replay cannot send again", async () => {
  const h = await installHarness([503, 200]);
  const id = crypto.randomUUID();
  try {
    await sendSuccess(h, id, "pay_retry", "msg_retry");
    await assertCaptureKeptAlive(h.kept);
    const events = posthogEvents(h.outbound);
    assert.equal(events.length, 2);
    assert.match(events[0].uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.deepEqual(events[0], events[1]);
    await sendSuccess(h, id, "pay_retry", "msg_retry");
    await Promise.all(h.kept);
    assert.equal(posthogEvents(h.outbound).length, 2);
  } finally {
    h.restore();
  }
});

test("a rejected capture stays eligible on replay despite the webhook already being recorded", async () => {
  const h = await installHarness([401, 200]);
  const id = crypto.randomUUID();
  try {
    await sendSuccess(h, id, "pay_rejected", "msg_rejected");
    await Promise.all(h.kept);
    assert.equal(posthogEvents(h.outbound).length, 1);
    await sendSuccess(h, id, "pay_rejected", "msg_rejected");
    await assertCaptureKeptAlive(h.kept);
    const events = posthogEvents(h.outbound);
    assert.equal(events.length, 2);
    assert.deepEqual(events[0], events[1]);
  } finally {
    h.restore();
  }
});

test("overlapping webhook deliveries share one event key before acknowledgement", async () => {
  const pending = Promise.withResolvers();
  const h = await installHarness([pending.promise, 200]);
  const id = crypto.randomUUID();
  try {
    const other = await loadWorker();
    assert.notEqual(other, h.worker);
    await sendSuccess(h, id, "pay_overlap", "msg_overlap");
    const first = h.kept.length;
    await sendSuccess({ ...h, worker: other }, id, "pay_overlap", "msg_overlap");
    await assertCaptureKeptAlive(h.kept.slice(first));
    pending.resolve(200);
    await Promise.all(h.kept);
    const events = posthogEvents(h.outbound);
    assert.equal(events.length, 2);
    assert.deepEqual(events[0], events[1]);
  } finally {
    pending.resolve(200);
    h.restore();
  }
});

for (const operation of ["INSERT", "UPDATE"]) {
  test(`analytics receipt ${operation} failure preserves webhook success and permits recovery after UTC midnight`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-19T23:59:59Z") });
    let offline = true;
    const database = {
      ...db,
      prepare(sql) {
        if (offline && sql.startsWith(operation) && sql.includes("founding_confirmation_delivery")) {
          throw new Error("fixture receipt outage");
        }
        return db.prepare(sql);
      },
    };
    const h = await installHarness([], database);
    const id = crypto.randomUUID();
    try {
      await sendSuccess(h, id, "pay_" + operation, "msg_" + operation);
      const results = await Promise.all(h.kept);
      assert.ok(results.some(value => value?.ok === false));
      const before = posthogEvents(h.outbound);
      assert.equal(before.length, operation === "UPDATE" ? 1 : 0);
      offline = false;
      t.mock.timers.tick(2000);
      await sendSuccess(h, id, "pay_" + operation, "msg_" + operation);
      await assertCaptureKeptAlive(h.kept);
      const events = posthogEvents(h.outbound);
      assert.equal(events.length, before.length + 1);
      if (operation === "UPDATE") {
        // The receiver accepted the first send but the Worker lost its acknowledgement.
        assert.equal(events[0].timestamp, "2026-12-19T23:59:59.000Z");
        assert.deepEqual(events[0], events[1]);
      }
      await sendSuccess(h, id, "pay_" + operation, "msg_" + operation);
      await Promise.all(h.kept);
      assert.equal(posthogEvents(h.outbound).length, events.length);
    } finally {
      h.restore();
    }
  });
}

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
