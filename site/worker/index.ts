import * as Sentry from "@sentry/cloudflare";
import handler from "vinext/server/app-router-entry";
import {
  attentionPageSecurityHeaders,
  isAttentionLiveSessionEmbedPath,
  isAttentionPagePath,
  liveSessionEmbedSecurityHeaders,
  publicSecurityHeaders,
} from "../lib/public-boundary.mjs";
import {
  liveSessionConnectSrcOrigins,
  liveSessionFrameSrcOrigins,
} from "../lib/attention-live-session.mjs";
import { isPostHogIngestPath, proxyPostHogIngest } from "../lib/posthog-ingest-proxy.mjs";
import { pricingRedirect } from "../lib/pricing-redirect.mjs";
import { captureApiServerError, siteSentryOptions } from "../lib/sentry.mjs";
import { serveFreshEdgeCacheHit, serveWithEdgeCache, withSharedProxyNoStore } from "../lib/edge-cache.mjs";
import { ANALYTICS_CONFIG_PATH, analyticsConfigResponse } from "../lib/analytics-config.mjs";
import { lookupOpenJob } from "../lib/fetch-live-jobs.mjs";
import { isPrerenderFilePath, servePrerendered } from "../lib/prerendered-pages.mjs";
import { workersDefaultCache } from "../lib/workers-cache";

interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  PUBLIC_POSTHOG_KEY?: string;
  PUBLIC_POSTHOG_HOST?: string;
  USE_JOBS_BOARD_FIXTURES?: string;
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  SENTRY_RELEASE?: string;
  PUBLIC_SITE_URL?: string;
  ATTENTION_LIVE_SESSION_BASE_URL?: string;
  POSTHOG_HOST?: string;
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

const worker = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (isPostHogIngestPath(new URL(request.url).pathname)) {
      return withSharedProxyNoStore(await proxyPostHogIngest(request, { env }));
    }
    // Public documents (/, /jobs, /jobs/<slug>, ...) use Cache API + SWR so crawler
    // traffic is served from cache (HIT/STALE) instead of re-running SSR each time.
    // Vercel's external-rewrite cache keys on the workers.dev destination, not the
    // public host, so it must never store a Worker response (stats `/` vs apex `/`):
    // every response leaves with Vercel-CDN-Cache-Control: private, no-store.
    return withSharedProxyNoStore(await serveWithEdgeCache(request, {
      cache: workersDefaultCache(),
      release: env.SENTRY_RELEASE,
      waitUntil: (promise) => ctx.waitUntil(promise),
      render: async (renderRequest = request) => {
        const secured = withPublicSecurityHeaders(
          await handler.fetch(renderRequest, env, ctx),
          renderRequest,
          env,
        );
        captureApiServerError(renderRequest, secured);
        return secured;
      },
    }));
  },
};

function withPublicSecurityHeaders(response: Response, request: Request, env: Env) {
  const url = new URL(request.url);
  const headers = new Headers(response.headers);
  const liveBase = env.ATTENTION_LIVE_SESSION_BASE_URL ?? "";
  const frameSrc = liveSessionFrameSrcOrigins(liveBase);
  const connectSrc = liveSessionConnectSrcOrigins(liveBase);
  let security: Record<string, string>;
  if (isAttentionLiveSessionEmbedPath(url.pathname, url.searchParams)) {
    // Embed shell: may be framed by attention page; may frame noVNC.
    security = liveSessionEmbedSecurityHeaders(frameSrc, connectSrc);
  } else if (isAttentionPagePath(url.pathname)) {
    // Attention document: iframe embed shell (and optionally noVNC after 302).
    security = attentionPageSecurityHeaders(frameSrc, connectSrc);
  } else {
    security = publicSecurityHeaders();
  }
  for (const [name, value] of Object.entries(security)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const sentryWorker = Sentry.withSentry((env: Env) => siteSentryOptions(env), worker);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    // Same-origin PostHog ingest (ad-blocker bypass). Never cache; never enter SSR.
    if (isPostHogIngestPath(pathname)) {
      return withSharedProxyNoStore(await proxyPostHogIngest(request, { env }));
    }
    // /pricing -> /#cloud. Never enters the edge cache or SSR; carries its own security headers.
    const pricing = pricingRedirect(request);
    if (pricing) return withSharedProxyNoStore(pricing);
    // Every page view asks for this; answering it here keeps vinext out of cold isolates.
    if (request.method === "GET" && pathname === ANALYTICS_CONFIG_PATH) {
      return withSharedProxyNoStore(withPublicSecurityHeaders(analyticsConfigResponse(env), request, env));
    }
    // Build-time documents are files for the Worker, not public URLs (wrangler.jsonc routes
    // them here with run_worker_first).
    if (isPrerenderFilePath(pathname)) {
      return withSharedProxyNoStore(withPublicSecurityHeaders(
        new Response("Not found", { status: 404, headers: { "cache-control": "no-store", "x-robots-tag": "noindex" } }),
        request,
        env,
      ));
    }
    // Documents rendered at build time: no Sentry, no vinext, no React. Null → SSR below.
    // Fixture mode (demos, screenshots) shows fixture roles, so it always renders.
    if (env.USE_JOBS_BOARD_FIXTURES !== "1") {
      const prerendered = await servePrerendered(request, { assets: env.ASSETS, lookupOpenJob });
      if (prerendered) return withSharedProxyNoStore(prerendered);
    }
    // Fresh edge-cache hits skip Sentry's per-request setup and the app wrapper (CPU on
    // Workers Free). Same response as the HIT branch of serveWithEdgeCache; anything else
    // (stale, miss, bypass, errors) takes the full Sentry-wrapped path below.
    const hit = await serveFreshEdgeCacheHit(request, { cache: workersDefaultCache(), release: env.SENTRY_RELEASE });
    if (hit) return withSharedProxyNoStore(hit);
    return sentryWorker.fetch!(request, env, ctx);
  },
};
