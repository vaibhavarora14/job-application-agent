-- Reconcile the lifetime counters with the daily rows they summarise.
--
-- Until this release the worker wrote each event's day row and its lifetime counter as two
-- separate best-effort statements, so a failure between them left the daily rows ahead of the
-- headline total (Dec 2026: applications 5,802 in day rows vs 5,793 lifetime, jobs assessed
-- 34,095 vs 34,078). Day rows are only written after the event was accepted, so they are the
-- record of real events. The worker now writes both in one transaction.
--
-- This only raises a counter to its day-row sum, never lowers it (day rows may be pruned after
-- the 24-month retention window), and records each raise in public_stats_corrections.

INSERT INTO public_stats_corrections (correction_id, metric, listed_count, applied_count, skipped_count, applied_at)
SELECT 'lifetime-reconcile-2026-12-17:' || drift.metric, drift.metric, drift.missing, drift.missing, 0, datetime('now')
FROM (
  SELECT 'jobs_assessed' AS metric,
    COALESCE((SELECT SUM(count) FROM public_daily_metrics WHERE metric = 'jobs_assessed'), 0) - (SELECT jobs_assessed FROM public_stats_lifetime WHERE id = 1) AS missing
  UNION ALL
  SELECT 'applications_submitted',
    COALESCE((SELECT SUM(count) FROM public_daily_metrics WHERE metric = 'applications_submitted'), 0) - (SELECT applications_submitted FROM public_stats_lifetime WHERE id = 1)
  UNION ALL
  SELECT 'interviews',
    COALESCE((SELECT SUM(count) FROM public_daily_metrics WHERE metric = 'interviews'), 0) - (SELECT interviews FROM public_stats_lifetime WHERE id = 1)
  UNION ALL
  SELECT 'offers',
    COALESCE((SELECT SUM(count) FROM public_daily_metrics WHERE metric = 'offers'), 0) - (SELECT offers FROM public_stats_lifetime WHERE id = 1)
) AS drift
WHERE drift.missing > 0;

UPDATE public_stats_lifetime
SET jobs_assessed = MAX(jobs_assessed, COALESCE((SELECT SUM(count) FROM public_daily_metrics WHERE metric = 'jobs_assessed'), 0)),
    applications_submitted = MAX(applications_submitted, COALESCE((SELECT SUM(count) FROM public_daily_metrics WHERE metric = 'applications_submitted'), 0)),
    interviews = MAX(interviews, COALESCE((SELECT SUM(count) FROM public_daily_metrics WHERE metric = 'interviews'), 0)),
    offers = MAX(offers, COALESCE((SELECT SUM(count) FROM public_daily_metrics WHERE metric = 'offers'), 0))
WHERE id = 1;
