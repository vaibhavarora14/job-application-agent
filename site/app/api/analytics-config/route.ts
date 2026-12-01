import { env } from "cloudflare:workers";
import { analyticsConfigResponse } from "../../../lib/analytics-config.mjs";

/** Public PostHog config for the landing client. The Worker entry answers GETs before this. */
export async function GET() {
  return analyticsConfigResponse(env);
}
