import assert from "node:assert/strict";
import test from "node:test";

import worker, { sha256Hex } from "../src/worker.mjs";
import { createMemoryR2 } from "./r2-mock.mjs";

const TOKEN = "test-state-token-with-sufficient-length";

function env(token = TOKEN) {
  return {
    STATE_TOKEN: token,
    STATE: createMemoryR2(),
  };
}

function request(path, { method = "GET", token = TOKEN, body, headers = {} } = {}) {
  const nextHeaders = { ...headers };
  if (token !== null) nextHeaders.authorization = `Bearer ${token}`;
  if (body !== undefined && !nextHeaders["content-type"]) {
    nextHeaders["content-type"] = "application/json";
  }
  return new Request(`https://state.example.com${path}`, {
    method,
    headers: nextHeaders,
    body,
  });
}

test("401 without token", async () => {
  const bindings = env();
  for (const path of [
    "/v1/manifest",
    "/v1/files/resume.json",
    "/v1/profile",
    "/v1/ledgers/applications.ndjson",
  ]) {
    const response = await worker.fetch(request(path, { token: null }), bindings);
    assert.equal(response.status, 401);
  }
});

test("v1 writes return 410", async () => {
  const bindings = env();
  const file = await worker.fetch(
    request("/v1/files/resume.json", { method: "PUT", body: JSON.stringify({ source: "local" }) }),
    bindings,
  );
  const ledger = await worker.fetch(
    request("/v1/ledgers/applications.ndjson", {
      method: "POST",
      body: JSON.stringify({ lines: ['{"id":"a1"}'] }),
    }),
    bindings,
  );
  const profile = await worker.fetch(
    request("/v1/profile", { method: "PUT", body: JSON.stringify({ name: "Ada Lovelace" }) }),
    bindings,
  );
  assert.equal(file.status, 410);
  assert.equal(ledger.status, 410);
  assert.equal(profile.status, 410);
});

test("GET file from seeded storage", async () => {
  const bindings = env();
  const body = JSON.stringify({ source: "local" });
  const hash = sha256Hex(Buffer.from(body));
  await bindings.STATE.put("files/resume.json", body, { customMetadata: { sha256: hash } });
  const get = await worker.fetch(request("/v1/files/resume.json"), bindings);
  assert.equal(get.status, 200);
  assert.equal(await get.text(), body);
  assert.equal(get.headers.get("x-sha256"), hash);
});

test("GET profile from seeded storage", async () => {
  const bindings = env();
  const profile = { name: "Ada Lovelace", email: "ada@example.com" };
  await bindings.STATE.put("profile.json", JSON.stringify(profile));
  const get = await worker.fetch(request("/v1/profile"), bindings);
  assert.deepEqual(await get.json(), profile);
});

test("GET /healthz returns ok", async () => {
  const bindings = env();
  const response = await worker.fetch(request("/healthz"), bindings);
  assert.deepEqual(await response.json(), { ok: true });
});

test("manifest lists stored files", async () => {
  const bindings = env();
  const body = '{"ok":true}';
  await bindings.STATE.put("files/telemetry.json", body, {
    customMetadata: { sha256: sha256Hex(Buffer.from(body)) },
  });
  const manifest = await worker.fetch(request("/v1/manifest"), bindings);
  const entries = await manifest.json();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, "telemetry.json");
  assert.equal(entries[0].sha256, sha256Hex(Buffer.from(body)));
});
