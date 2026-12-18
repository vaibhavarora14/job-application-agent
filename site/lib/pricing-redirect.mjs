/**
 * `/pricing` has no page of its own: planned Cloud pricing, the free waitlist and
 * the optional $49 founding offer live on the homepage (`/#cloud`). Answered in the
 * Worker entry, before edge cache and SSR.
 */

import { publicSecurityHeaders } from "./public-boundary.mjs";
import { SITE_ORIGIN, STATS_ORIGIN } from "./structured-data.mjs";

const STATS_HOST = new URL(STATS_ORIGIN).hostname;

/** @param {string} pathname */
export function isPricingPath(pathname) {
  return pathname === "/pricing" || pathname === "/pricing/";
}

/**
 * @param {Request} request
 * @returns {Response | null} null when the request is not a GET/HEAD for /pricing
 */
export function pricingRedirect(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const url = new URL(request.url);
  if (!isPricingPath(url.pathname)) return null;
  // Relative on purpose: behind the Vercel rewrite request.url is the workers.dev origin,
  // so an absolute URL built from it would send visitors off jobappagent.com.
  // The stats host has no #cloud section (its `/` is the community page): go to the apex.
  const forwarded = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? url.host;
  const hostname = forwarded.split(",")[0].trim().split(":")[0].toLowerCase();
  const origin = hostname === STATS_HOST ? SITE_ORIGIN : "";
  return new Response(null, {
    status: 308,
    headers: {
      ...publicSecurityHeaders(),
      location: `${origin}/${url.search}#cloud`,
      // Bounded, so a future /pricing page is not hidden by permanently cached redirects.
      "cache-control": "public, max-age=3600",
    },
  });
}
