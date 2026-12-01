import { resolveBrowserPostHogHost } from './posthog.mjs';

export const ANALYTICS_CONFIG_PATH = '/api/analytics-config';

/**
 * Public PostHog config for the browser clients. Empty → 204 (analytics off).
 * Shared by the route and the Worker entry, which answers GETs itself: every page view
 * asks for it, and entering vinext for it costs ~16 ms CPU on a cold isolate (Workers
 * Free: 10 ms).
 * @param {{ PUBLIC_POSTHOG_KEY?: string, PUBLIC_POSTHOG_HOST?: string }} env
 */
export function analyticsConfigResponse(env) {
  const apiKey = env.PUBLIC_POSTHOG_KEY?.trim() ?? '';
  if (!apiKey) return new Response(null, { status: 204 });
  return Response.json({
    apiKey,
    host: resolveBrowserPostHogHost(env.PUBLIC_POSTHOG_HOST),
  }, {
    headers: {
      'cache-control': 'public, max-age=300',
    },
  });
}
