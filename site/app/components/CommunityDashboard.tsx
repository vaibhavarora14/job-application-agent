"use client";

import { useState } from "react";
import { currentPeriodStart } from "../../lib/community-stats.mjs";
import { compactNumber, fullNumber, hasLifetimeCounters, useCommunityStats } from "./useCommunityStats";

function Leaderboard({ title, subtitle, entries }: { title: string; subtitle: string; entries: Array<{ label: string; count: number }> }) {
  const maximum = Math.max(1, ...entries.map((entry) => entry.count));
  return <article className="dashboard-panel">
    <div className="panel-heading"><div><h3>{title}</h3><p>{subtitle}</p></div><span className="tag">Aggregate</span></div>
    <div className="leaderboard">{entries.slice(0, 7).map((entry) => <div className="leaderboard-row" key={entry.label}>
      <span className="leaderboard-label">{entry.label.replaceAll("-", " ")}</span>
      <progress className="leaderboard-track" max={maximum} value={entry.count} aria-label={`${entry.label}: ${entry.count}`} />
      <strong>{fullNumber.format(entry.count)}</strong>
    </div>)}</div>
  </article>;
}

type ActivityView = "week" | "month";
/** `name` is the full period name; `title` adds the count for the hover tooltip. */
type ActivityBar = { key: string; label: string; name: string; title: string; submitted: number; current: boolean };

const shortDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" });
const shortMonth = new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" });
const longMonth = new Intl.DateTimeFormat("en", { month: "long", year: "numeric", timeZone: "UTC" });
const fullDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const utcDate = (value: string) => new Date(`${value}T00:00:00Z`);
const applications = (count: number) => `${fullNumber.format(count)} verified application${count === 1 ? "" : "s"}`;

/**
 * Bars for the chosen view. Falls back to recent days while the relay has no period totals yet.
 * A bar is "so far" only when its start is the period that contains `now` (reader's clock, UTC):
 * a cached payload from before a week or month rollover then marks no bar instead of the wrong one.
 */
function activityBars(data: ReturnType<typeof useCommunityStats>["data"], view: ActivityView, now: Date): { bars: ActivityBar[]; unit: "week" | "month" | "day" } {
  const weekly = data?.periods?.weekly ?? [];
  const monthly = data?.periods?.monthly ?? [];
  // Prefer the chosen view, then the other period view, and only then recent days.
  if (monthly.length && (view === "month" || !weekly.length)) {
    const years = new Set(monthly.map((entry) => entry.start.slice(0, 4)));
    return { unit: "month", bars: monthly.map((entry, index) => {
      const date = utcDate(entry.start);
      const month = shortMonth.format(date);
      const showYear = years.size > 1 && (index === 0 || date.getUTCMonth() === 0);
      const current = entry.start === currentPeriodStart("month", now);
      const name = `${longMonth.format(date)}${current ? " (so far)" : ""}`;
      return { key: entry.start, label: showYear ? `${month} ’${entry.start.slice(2, 4)}` : month, submitted: entry.submitted, current,
        name, title: `${name}: ${applications(entry.submitted)}` };
    }) };
  }
  if (weekly.length) {
    return { unit: "week", bars: weekly.map((entry) => {
      const label = shortDate.format(utcDate(entry.start));
      const current = entry.start === currentPeriodStart("week", now);
      const name = `Week of ${fullDate.format(utcDate(entry.start))}${current ? " (so far)" : ""}`;
      return { key: entry.start, label, submitted: entry.submitted, current,
        name, title: `${name}: ${applications(entry.submitted)}` };
    }) };
  }
  return { unit: "day", bars: (data?.timeline.slice(-7) ?? []).map((day) => {
    const label = shortDate.format(utcDate(day.day));
    const name = fullDate.format(utcDate(day.day));
    return { key: day.day, label, name, submitted: day.submitted, current: false, title: `${name}: ${applications(day.submitted)}` };
  }) };
}

export function CommunityDashboard() {
  const [view, setView] = useState<ActivityView>("week");
  const { data, error, loading } = useCommunityStats();
  const counted = hasLifetimeCounters(data);
  // Stats load client-side only (no bars in the server render), so reading the clock here is hydration-safe.
  const { bars, unit } = activityBars(data, view, new Date());
  const maximum = Math.max(1, ...bars.map((bar) => bar.submitted));
  const hasMonthly = (data?.periods?.monthly.length ?? 0) > 0;
  const hasWeekly = (data?.periods?.weekly.length ?? 0) > 0;
  const ats = data?.breakdowns.ats ?? [];
  const seniority = data?.breakdowns.seniority ?? [];
  // Need-only: every section and card renders only when it has real data. With nothing to
  // show, the page carries a single waiting line (after loading), never empty headings or cards.
  const showActivity = bars.length > 0;
  const showCoverage = ats.length > 0 || seniority.length > 0;
  const nothingToShow = !counted && !showActivity && !showCoverage;

  return <main id="main" className="dashboard page-width">
    <section className="dashboard-hero">
      <div><p className="eyebrow">Aggregate product evidence</p><h1>See the work the agent is doing.</h1><p>Verified, anonymous activity from Job Application Agent installations. This page shows adoption and execution, not job listings or individual profiles.</p></div>
      <div className="dashboard-hero-meta">
        {error ? null : <div className="live-status" role="status"><span />{loading ? "Connecting to live aggregate data" : "Live anonymous community data"}</div>}
        <a className="dashboard-method-link" href="#methodology">How this evidence works ↓</a>
      </div>
    </section>

    {counted ? <section className="dashboard-evidence" aria-labelledby="evidence-heading">
      <div className="dashboard-section-heading">
        <div><p className="eyebrow">Evidence at a glance</p><h2 id="evidence-heading">Current adoption and verified execution.</h2></div>
        <p>Installations are lifetime cumulative totals. Assessed jobs show research volume. Submitted applications require a confirmed employer or ATS success state.</p>
      </div>
      <div className="dashboard-metrics" aria-label="Community totals">
        <article><strong>{compactNumber.format(data.metrics.installations)}</strong><span>Total installations</span></article>
        <article><strong>{compactNumber.format(data.metrics.applicationsSubmitted)}</strong><span>Verified applications submitted</span></article>
        <article><strong>{compactNumber.format(data.metrics.jobsAssessed)}</strong><span>Jobs assessed</span></article>
      </div>
    </section> : null}

    {nothingToShow && !loading ? <p className="empty-data dashboard-waiting" role="status">Waiting for verified activity.</p> : null}

    {showActivity ? <section className="dashboard-section" aria-labelledby="execution-heading">
      <div className="dashboard-section-heading">
        <div><p className="eyebrow">Execution signal</p><h2 id="execution-heading">Verified activity over time.</h2></div>
        <p>Bars count verified submissions per period, including historical backfill.</p>
      </div>
      <div className="dashboard-grid dashboard-grid-single">
        <article className="dashboard-panel activity-panel">
          <div className="panel-heading">
            <div><h3>{`Verified submissions by ${unit}`}</h3><p>{unit === "month" ? `Last ${bars.length} month${bars.length === 1 ? "" : "s"}` : unit === "week" ? `Last ${bars.length} week${bars.length === 1 ? "" : "s"}, starting Mondays` : "Recent reporting days"}</p></div>
            {hasWeekly && hasMonthly ? <div className="period-toggle" role="group" aria-label="Group submissions by">
              {(["week", "month"] as const).map((option) => <button key={option} type="button" aria-pressed={view === option} onClick={() => setView(option)}>{option === "week" ? "Weekly" : "Monthly"}</button>)}
            </div> : <span className="tag">Includes backfill</span>}
          </div>
          {/* Screen readers get every period and its count from the table; the drawn bars repeat it visually. */}
          {/* Wrapped: a table ignores width: 1px, so the clipping box must be a block. */}
          <div className="visually-hidden"><table>
            <caption>{`Verified applications by ${unit}`}</caption>
            <thead><tr><th scope="col">{unit === "week" ? "Week" : unit === "month" ? "Month" : "Day"}</th><th scope="col">Verified applications</th></tr></thead>
            <tbody>{bars.map((bar) => <tr key={bar.key}><th scope="row">{bar.name}</th><td>{fullNumber.format(bar.submitted)}</td></tr>)}</tbody>
          </table></div>
          <div className="activity-chart" aria-hidden="true">
            {bars.map((bar) => <div className={`activity-column${bar.current ? " is-current" : ""}`} key={bar.key} title={bar.title}>
              <strong>{fullNumber.format(bar.submitted)}</strong><progress className="activity-bar" max={maximum} value={bar.submitted} /><small>{bar.label}{bar.current ? <span className="so-far">so far</span> : null}</small>
            </div>)}
          </div>
          <p className="backfill-note"><strong>Read the trend carefully.</strong> Totals include historical backfill, so individual spikes are not presented as organic growth.</p>
        </article>
      </div>
    </section> : null}

    {showCoverage ? <section className="dashboard-section" aria-labelledby="coverage-heading">
      <div className="dashboard-section-heading">
        <div><p className="eyebrow">Application coverage</p><h2 id="coverage-heading">Where the work is concentrated.</h2></div>
        <p>ATS segments describe verified submission destinations. Seniority segments describe discovered roles. Small segments stay grouped to preserve privacy.</p>
      </div>
      <div className={`dashboard-grid dashboard-grid-coverage${ats.length && seniority.length ? "" : " dashboard-grid-single"}`}>
        {ats.length ? <Leaderboard title="Application destinations" subtitle="Verified submissions by ATS · last 90 days" entries={ats} /> : null}
        {seniority.length ? <Leaderboard title="Role levels discovered" subtitle="Privacy-safe seniority segments · last 90 days" entries={seniority} /> : null}
      </div>
    </section> : null}

    <section id="methodology" className="methodology">
      <div><p className="eyebrow">Methodology</p><h2>How the evidence is counted.</h2></div>
      <div><p><strong>Total installations</strong> means the lifetime count of anonymous installations that have contributed aggregate telemetry. It is not a verified individual-person count.</p><p><strong>Verified application</strong> means the employer or ATS showed a confirmed submission success state.</p><p><strong>Totals and the chart</strong> count the same verified events. The headline totals cover all time; the chart shows only the last 12 weeks or months, so its bars can add up to less.</p><p>Segments with fewer than {data?.privacy.minimumSegmentCount ?? 3} observations are grouped into “other.”</p></div>
    </section>
    <p className="dashboard-updated">{data ? `Updated ${new Intl.DateTimeFormat("en", { dateStyle: "long", timeStyle: "short" }).format(new Date(data.generatedAt))}` : "Anonymous aggregate telemetry"}</p>
  </main>;
}
