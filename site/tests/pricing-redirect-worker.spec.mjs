import assert from "node:assert/strict";
import test from "node:test";

// The built Worker answers /pricing before the edge cache and SSR are entered.
test("built worker redirects /pricing to /#cloud without touching the edge cache", async () => {
  const previous = globalThis.caches;
  const cacheCalls = [];
  globalThis.caches = {
    default: {
      async match(request) { cacheCalls.push(`match ${request.url}`); return undefined; },
      async put(request) { cacheCalls.push(`put ${request.url}`); },
    },
  };
  try {
    const workerUrl = new URL("../dist/server/index.js", import.meta.url);
    workerUrl.searchParams.set("test", `pricing-${process.pid}-${Date.now()}`);
    const { default: worker } = await import(workerUrl.href);
    const ctx = { waitUntil() {}, passThroughOnException() {} };
    const env = { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) }, SENTRY_RELEASE: "pricing-test" };
    const get = (path, method = "GET") => worker.fetch(new Request(
      `https://job-application-agent-site.varora1406.workers.dev${path}`,
      { method, headers: { accept: "text/html", "x-forwarded-host": "jobappagent.com" } },
    ), env, ctx);

    for (const [path, location] of [
      ["/pricing", "/#cloud"],
      ["/pricing/", "/#cloud"],
      ["/pricing?utm_source=hn", "/?utm_source=hn#cloud"],
    ]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await get(path, method);
        assert.equal(response.status, 308, `${method} ${path}`);
        assert.equal(response.headers.get("location"), location, `${method} ${path}`);
        assert.equal(response.headers.get("vercel-cdn-cache-control"), "private, no-store");
        assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'self'/);
        assert.equal(response.headers.get("x-frame-options"), "DENY");
        assert.equal(await response.text(), "");
      }
    }
    assert.deepEqual(cacheCalls, []);

    // Neighbouring unknown paths still reach the app and 404.
    const unknown = await get("/pricing-old");
    assert.equal(unknown.status, 404);
    await unknown.arrayBuffer();
  } finally {
    if (previous === undefined) delete globalThis.caches; else globalThis.caches = previous;
  }
});
