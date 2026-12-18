/**
 * Page the public live-jobs feed in Node (the digest runner). The site Worker
 * stays out of this loop: board matching is over the Workers Free CPU budget.
 */
import { validateLiveJobs } from "./live-jobs.mjs";

const DEFAULT_UPSTREAM = "https://job-application-agent-telemetry.varora1406.workers.dev/v1/jobs/live";

/**
 * The relay answered from a degraded fallback (D1 failing and no fresh KV snapshot):
 * `x-live-jobs-source: snapshot-stale` is a KV board of any age, and `x-last-good: 1`
 * is an isolate's last good page of unknown age. Either may list jobs that have since
 * closed, so the digest must not email it (#436). Deferring is safe: digests advance
 * by watermark, so the next healthy run still delivers every new match.
 */
export class StaleLiveJobsError extends Error {
  constructor() {
    super("Live jobs feed is a stale fallback");
    this.name = "StaleLiveJobsError";
  }
}

/** @param {Response} response */
function isStaleFallback(response) {
  return response.headers.get("x-live-jobs-source") === "snapshot-stale"
    || response.headers.get("x-last-good") === "1";
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} [base]
 */
export async function collectLiveJobs(fetchImpl, base = DEFAULT_UPSTREAM) {
  const jobs = new Map();
  const cursors = new Set();
  let cursor = null;
  for (let page = 0; page < 200; page += 1) {
    const target = new URL(base);
    target.searchParams.set("limit", "100");
    target.searchParams.set("status", "open");
    if (cursor) target.searchParams.set("cursor", cursor);
    const response = await fetchImpl(target);
    if (!response.ok) throw new Error(`Live jobs unavailable (${response.status})`);
    if (isStaleFallback(response)) throw new StaleLiveJobsError();
    const validated = validateLiveJobs(await response.json());
    if (!validated.ok) throw new Error("Invalid live jobs response");
    for (const job of validated.data.jobs) jobs.set(job.jobId, job);
    cursor = validated.data.nextCursor;
    if (!cursor) return [...jobs.values()];
    if (cursors.has(cursor)) throw new Error("Repeated live jobs cursor");
    cursors.add(cursor);
  }
  throw new Error("Live jobs page limit exceeded");
}
