import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { isEdgeCacheablePath } from "../lib/edge-cache.mjs";
import { isPricingPath, pricingRedirect } from "../lib/pricing-redirect.mjs";
import { publicSecurityHeaders } from "../lib/public-boundary.mjs";

const WORKER_ORIGIN = "https://job-application-agent-site.varora1406.workers.dev";

function pricingRequest(path, { host = "jobappagent.com", method = "GET" } = {}) {
  return new Request(`${WORKER_ORIGIN}${path}`, { method, headers: { "x-forwarded-host": host } });
}

test("/pricing and /pricing/ permanently redirect to the Cloud founding reservation", () => {
  for (const path of ["/pricing", "/pricing/"]) {
    for (const method of ["GET", "HEAD"]) {
      const response = pricingRedirect(pricingRequest(path, { method }));
      assert.equal(response?.status, 308, `${method} ${path}`);
      assert.equal(response.headers.get("location"), "/#cloud", `${method} ${path}`);
    }
  }
});

test("the redirect target is a section that exists on the homepage", async () => {
  const source = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  assert.match(source, /<section[^>]* id="cloud"/);
});

test("the query string is preserved ahead of the fragment", () => {
  const location = (path) => pricingRedirect(pricingRequest(path)).headers.get("location");
  assert.equal(location("/pricing?utm_source=hn&ref=a%20b"), "/?utm_source=hn&ref=a%20b#cloud");
  assert.equal(location("/pricing/?plan=cloud"), "/?plan=cloud#cloud");
  assert.equal(location("/pricing?"), "/#cloud");
});

test("the redirect stays on the public host, never the workers.dev origin", () => {
  for (const host of ["jobappagent.com", "www.jobappagent.com", "jobappagent.com:443"]) {
    const location = pricingRedirect(pricingRequest("/pricing?a=1", { host })).headers.get("location");
    assert.equal(new URL(location, "https://jobappagent.com/pricing").href, "https://jobappagent.com/?a=1#cloud");
    assert.doesNotMatch(location, /workers\.dev/);
  }
  // stats `/` is the community page and has no #cloud section.
  assert.equal(
    pricingRedirect(pricingRequest("/pricing?a=1", { host: "stats.jobappagent.com" })).headers.get("location"),
    "https://jobappagent.com/?a=1#cloud",
  );
  // A query that looks like a URL cannot move the redirect to another origin.
  assert.equal(
    new URL(pricingRedirect(pricingRequest("/pricing?//evil.example")).headers.get("location"), "https://jobappagent.com").origin,
    "https://jobappagent.com",
  );
});

test("the redirect carries the public security headers and is not edge cached", () => {
  const response = pricingRedirect(pricingRequest("/pricing"));
  for (const [name, value] of Object.entries(publicSecurityHeaders())) {
    assert.equal(response.headers.get(name), value, name);
  }
  assert.equal(response.headers.get("cache-control"), "public, max-age=3600");
  assert.equal(isEdgeCacheablePath("/pricing"), false);
  assert.equal(isEdgeCacheablePath("/pricing/"), false);
});

test("other paths and methods are left to the app", () => {
  for (const path of ["/", "/pricing-old", "/pricing/cloud", "/jobs/pricing", "/Pricing"]) {
    assert.equal(isPricingPath(path), false, path);
    assert.equal(pricingRedirect(pricingRequest(path)), null, path);
  }
  for (const method of ["POST", "PUT", "DELETE"]) {
    assert.equal(pricingRedirect(pricingRequest("/pricing", { method })), null, method);
  }
});
