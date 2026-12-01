import Link from "../components/SiteLink";
import { employerSalary, postedDate } from "../../lib/live-jobs.mjs";
import { compactLocation, isAgentReadyChannel, shortPostedLabel, workplaceLabel } from "../../lib/jobs-board-query.mjs";
import styles from "./jobs.module.css";
import type { BoardJob } from "./JobsBoard";

/** The range never splits; a long suffix ("USD total comp") may wrap under it in the narrow pay column. */
function PayChip({ label }: { label: string }) {
  const cut = label.indexOf(" ");
  const range = cut === -1 ? label : label.slice(0, cut);
  const rest = cut === -1 ? "" : label.slice(cut);
  return (
    <span className={`${styles.chip} ${styles.chipPay}`}>
      <span className={styles.payRange}>{range}</span>
      {rest}
    </span>
  );
}

/** Outline chip for Greenhouse, Ashby, and Lever. `place` picks the list slot; omit it on the role page. */
export function AgentReadyChip({ place }: { place?: "title" | "tags" }) {
  const slot = place === "title" ? styles.readyTitle : place === "tags" ? styles.readyTags : "";
  return (
    <span className={`${styles.chip} ${styles.chipReady}${slot ? ` ${slot}` : ""}`}>
      <svg viewBox="0 0 16 16" aria-hidden="true" className={styles.readyMark}>
        <path d="M3.5 8.2 6.4 11 12.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      Agent-ready
    </span>
  );
}

/**
 * One role as a single link. Stacks as a card on narrow lists and becomes a
 * ~64px row (title/company · location · workplace · pay · posted) at 840px+.
 * Agent-ready sits in the tag row on narrow lists and beside the title once the row is wide.
 * No pay → no pay chip and no placeholder text.
 */
export function JobRow({ job, now }: { job: BoardJob; now: number }) {
  const place = compactLocation(job);
  const workplace = workplaceLabel(job);
  const pay = employerSalary(job)?.label ?? null;
  const posted = shortPostedLabel(postedDate(job, now), now);
  const agentReady = isAgentReadyChannel(job.applicationChannel);
  return (
    <Link href={`/jobs/${job.slug}`} className={styles.job}>
      <span className={styles.jTitle}>
        <span className={styles.jTitleText}>{job.role}</span>
        {agentReady ? <AgentReadyChip place="title" /> : null}
      </span>
      <span className={styles.jCo}>{job.company}</span>
      {place ? <span className={styles.jLoc}>{place}</span> : <span className={styles.jLocEmpty} aria-hidden="true" />}
      {workplace || pay || agentReady ? (
        <span className={styles.jFacts}>
          <span className={styles.jWork}>{workplace ? <span className={styles.chip}>{workplace}</span> : null}</span>
          {agentReady ? <AgentReadyChip place="tags" /> : null}
          <span className={styles.jPay}>{pay ? <PayChip label={pay} /> : null}</span>
        </span>
      ) : null}
      {posted ? <span className={styles.jDate}>{posted}</span> : null}
    </Link>
  );
}
