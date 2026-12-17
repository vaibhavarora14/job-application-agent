import assert from "node:assert/strict";
import test from "node:test";

import { currentPeriodStart, deriveCommunityStats, publicOutcomeEntries, validateCommunityStats } from "../lib/community-stats.mjs";

const validStats = {
  generatedAt: "2026-08-18T21:09:13.709Z",
  window: { retentionMonths: 24, activityDays: 30 },
  metrics: {
    installations: 195,
    activeInstallations30d: 106,
    jobsAssessed: 1174,
    applicationsSubmitted: 498,
    interviews: 4,
    offers: 0,
  },
  timeline: [
    { day: "2026-08-17", assessed: 9, submitted: 3 },
    { day: "2026-08-18", assessed: 1018, submitted: 350 },
  ],
  breakdowns: {
    ats: [{ label: "ashby", count: 167 }],
    seniority: [{ label: "senior", count: 37 }],
    outcomes: [{ label: "interview", count: 4 }],
  },
  privacy: { aggregateOnly: true, minimumSegmentCount: 3, identityCollected: false },
};

test("accepts and strips a valid aggregate telemetry response", () => {
  const result = validateCommunityStats({ ...validStats, unexpected: "discarded" });
  assert.equal(result.ok, true);
  assert.equal(result.data.metrics.activeInstallations30d, 106);
  assert.equal("unexpected" in result.data, false);
  assert.deepEqual(result.data.disclosure, { includesHistoricalBackfill: true });
});

test("rejects malformed, negative, and identity-bearing telemetry data", () => {
  assert.equal(validateCommunityStats({ ...validStats, metrics: { ...validStats.metrics, jobsAssessed: -1 } }).ok, false);
  assert.equal(validateCommunityStats({ ...validStats, installationId: "private" }).ok, false);
  assert.equal(validateCommunityStats({ ...validStats, timeline: [{ day: "not-a-day", assessed: 1, submitted: 1 }] }).ok, false);
});

test("derives honest community proof without treating installations as people", () => {
  const result = deriveCommunityStats(validStats);
  assert.deepEqual(result, {
    activeInstallations30d: 106,
    applicationsSubmitted: 498,
    jobsAssessed: 1174,
    totalInstallations: 195,
    outcomesReported: 4,
    outcomeCoverage: 0.8,
  });
});

test("public outcome entries never surface the interviews count", () => {
  const outcomes = [
    { label: "rejected", count: 332 },
    { label: "withdrawn", count: 26 },
    { label: "interview", count: 20 },
    { label: " Interviews ", count: 1 },
  ];
  assert.deepEqual(publicOutcomeEntries(outcomes), [
    { label: "rejected", count: 332 },
    { label: "withdrawn", count: 26 },
  ]);
  assert.deepEqual(publicOutcomeEntries(), []);
  // The interviews count is never returned publicly, whether or not the relay still sends it.
  const result = validateCommunityStats({ ...validStats, breakdowns: { ...validStats.breakdowns, outcomes } });
  assert.equal(result.ok, true);
  assert.equal("interviews" in result.data.metrics, false);
  assert.deepEqual(result.data.breakdowns.outcomes, [
    { label: "rejected", count: 332 },
    { label: "withdrawn", count: 26 },
  ]);
  assert.doesNotMatch(JSON.stringify(result.data), /interview/i);
  const metricsWithoutInterviews = { ...validStats.metrics };
  delete metricsWithoutInterviews.interviews;
  const newer = validateCommunityStats({ ...validStats, metrics: metricsWithoutInterviews });
  assert.equal(newer.ok, true, "a relay that no longer sends interviews is accepted");
  assert.equal(newer.data.metrics.installations, 195);
});

test("stats dashboard renders no outcomes and homepage proof never shows interviews", async () => {
  const { readFile } = await import("node:fs/promises");
  const dashboard = await readFile(new URL("../app/components/CommunityDashboard.tsx", import.meta.url), "utf8");
  const proof = await readFile(new URL("../app/components/CommunityProof.tsx", import.meta.url), "utf8");
  // Outcome coverage was removed from the stats page (17 Dec 2026); the dashboard reads no outcomes.
  assert.doesNotMatch(dashboard, /breakdowns\.outcomes/);
  for (const source of [dashboard, proof]) assert.doesNotMatch(source, /metrics\.interviews|"interviews"|Interview/);
});

test("stats page has no outcome coverage card and keeps one waiting line", async () => {
  const { readFile } = await import("node:fs/promises");
  const dashboard = await readFile(new URL("../app/components/CommunityDashboard.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(dashboard, /Outcome coverage|outcome-panel|outcomeCoverage|reported outcome|placement/i);
  assert.equal((dashboard.match(/>Waiting for verified activity\.</g) ?? []).length, 1);
  assert.doesNotMatch(dashboard, /Waiting for enough privacy-safe data/);
  // The relay API keeps its outcome aggregates; the derived rate stays correct for any other reader.
  assert.equal(deriveCommunityStats({ ...validStats, metrics: { ...validStats.metrics, applicationsSubmitted: 4377 }, breakdowns: { ...validStats.breakdowns, outcomes: [
    { label: "rejected", count: 332 }, { label: "withdrawn", count: 26 }, { label: "interview", count: 20 },
  ] } }).outcomeCoverage, 8.6);
});

test("accepts optional weekly and monthly totals and rejects malformed ones", () => {
  const legacy = validateCommunityStats(validStats);
  assert.equal(legacy.ok, true);
  assert.deepEqual(legacy.data.periods, { weekly: [], monthly: [] });
  const periods = {
    weekly: [{ start: "2026-08-10", assessed: 30, submitted: 12 }],
    monthly: [{ start: "2026-08-01", assessed: 300, submitted: 120, extra: "dropped" }],
  };
  const withPeriods = validateCommunityStats({ ...validStats, periods });
  assert.equal(withPeriods.ok, true);
  assert.deepEqual(withPeriods.data.periods.monthly, [{ start: "2026-08-01", assessed: 300, submitted: 120 }]);
  assert.equal(validateCommunityStats({ ...validStats, periods: { weekly: [{ start: "Aug", assessed: 1, submitted: 1 }] } }).ok, false);
  assert.equal(validateCommunityStats({ ...validStats, periods: { monthly: [{ start: "2026-08-01", assessed: -1, submitted: 1 }] } }).ok, false);
  assert.equal(validateCommunityStats({ ...validStats, periods: { weekly: Array(14).fill({ start: "2026-08-10", assessed: 1, submitted: 1 }) } }).ok, false);
  assert.equal(validateCommunityStats({ ...validStats, periods: "weekly" }).ok, false);
  assert.equal(validateCommunityStats({ ...validStats, periods: { weekly: [{ start: "2026-13-45", assessed: 1, submitted: 1 }] } }).ok, false);
  assert.equal(validateCommunityStats({ ...validStats, periods: { monthly: [{ start: "2026-02-30", assessed: 1, submitted: 1 }] } }).ok, false);
});

test("the current period comes from the reader's clock on the relay's UTC boundaries", () => {
  // Sunday 23:59 UTC is still the week that began Monday; one minute later a new week starts.
  assert.equal(currentPeriodStart("week", new Date("2026-12-20T23:59:00Z")), "2026-12-14");
  assert.equal(currentPeriodStart("week", new Date("2026-12-21T00:00:00Z")), "2026-12-21");
  assert.equal(currentPeriodStart("week", new Date("2027-01-01T12:00:00Z")), "2026-12-28");
  assert.equal(currentPeriodStart("month", new Date("2026-12-31T23:59:59Z")), "2026-12-01");
  assert.equal(currentPeriodStart("month", new Date("2027-01-01T00:00:00Z")), "2027-01-01");
});

test("stats chart marks 'so far' by period boundary and gives screen readers every count", async () => {
  const { readFile } = await import("node:fs/promises");
  const dashboard = await readFile(new URL("../app/components/CommunityDashboard.tsx", import.meta.url), "utf8");
  // A cached payload from before a rollover must not put "so far" on the last bar by position.
  assert.doesNotMatch(dashboard, /index === (weekly|monthly)\.length - 1/);
  assert.match(dashboard, /currentPeriodStart\("week", now\)/);
  assert.match(dashboard, /currentPeriodStart\("month", now\)/);
  // The drawn chart is not an opaque image; a hidden table lists each period and its count.
  assert.doesNotMatch(dashboard, /role="img"/);
  assert.match(dashboard, /className="activity-chart" aria-hidden="true"/);
  // The hidden box is a block wrapper: a table ignores width: 1px and would still take up space.
  assert.match(dashboard, /<div className="visually-hidden"><table>/);
  assert.match(dashboard, /<th scope="row">\{bar\.name\}<\/th><td>\{fullNumber\.format\(bar\.submitted\)\}<\/td>/);
  // Breakdown card titles sit under the section h2.
  assert.match(dashboard, /<h3>\{title\}<\/h3>/);
  assert.doesNotMatch(dashboard, /<h2>\{title\}<\/h2>/);
  // Honest copy: the chart window is shorter than the all-time headline totals.
  assert.match(dashboard, /Bars count verified submissions per period, including historical backfill\./);
  assert.match(dashboard, /headline totals cover all time; the chart shows only the last 12 weeks or months/);
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(css, /\.visually-hidden \{[^}]*clip-path: inset\(50%\)/);
  assert.match(css, /\.activity-bar \{ width: min\(70%, max\(2\.25rem, 40%\), 4rem\);/);
  assert.match(css, /\.dashboard-section-heading h2 \{[^}]*text-wrap: balance;/);
});
