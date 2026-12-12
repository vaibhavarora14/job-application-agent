-- Additive read-path support for v2 stream listing and status.
CREATE TABLE IF NOT EXISTS stream_stats (
  stream TEXT PRIMARY KEY,
  row_count INTEGER NOT NULL DEFAULT 0,
  unique_records INTEGER NOT NULL DEFAULT 0,
  latest_revision INTEGER
);

-- One-time backfill. Runtime status reads only this small per-stream table.
INSERT INTO stream_stats (stream, row_count, unique_records, latest_revision)
SELECT r.stream, COUNT(*), COUNT(DISTINCT r.record_key), MAX(r.sequence)
FROM records AS r
WHERE NOT EXISTS (
  SELECT 1 FROM record_corrections AS c WHERE c.record_sequence = r.sequence
)
GROUP BY r.stream
ON CONFLICT(stream) DO UPDATE SET
  row_count = excluded.row_count,
  unique_records = excluded.unique_records,
  latest_revision = excluded.latest_revision;

CREATE TRIGGER IF NOT EXISTS records_stream_stats_insert
AFTER INSERT ON records
BEGIN
  INSERT INTO stream_stats (stream, row_count, unique_records, latest_revision)
  VALUES (
    NEW.stream, 1,
    CASE WHEN EXISTS (
      SELECT 1 FROM records AS prior
      WHERE prior.stream = NEW.stream AND prior.record_key = NEW.record_key
        AND prior.sequence < NEW.sequence
        AND NOT EXISTS (SELECT 1 FROM record_corrections AS c WHERE c.record_sequence = prior.sequence)
    ) THEN 0 ELSE 1 END,
    NEW.sequence
  )
  ON CONFLICT(stream) DO UPDATE SET
    row_count = row_count + 1,
    unique_records = unique_records + CASE WHEN EXISTS (
      SELECT 1 FROM records AS prior
      WHERE prior.stream = NEW.stream AND prior.record_key = NEW.record_key
        AND prior.sequence < NEW.sequence
        AND NOT EXISTS (SELECT 1 FROM record_corrections AS c WHERE c.record_sequence = prior.sequence)
    ) THEN 0 ELSE 1 END,
    latest_revision = MAX(COALESCE(latest_revision, 0), NEW.sequence);
END;

CREATE TRIGGER IF NOT EXISTS record_corrections_stream_stats_insert
AFTER INSERT ON record_corrections
BEGIN
  UPDATE stream_stats
  SET row_count = MAX(0, row_count - 1),
      unique_records = MAX(0, unique_records - CASE WHEN EXISTS (
        SELECT 1 FROM records AS corrected
        WHERE corrected.sequence = NEW.record_sequence
          AND NOT EXISTS (
            SELECT 1 FROM records AS other
            WHERE other.stream = corrected.stream
              AND other.record_key = corrected.record_key
              AND other.sequence != corrected.sequence
              AND NOT EXISTS (SELECT 1 FROM record_corrections AS c WHERE c.record_sequence = other.sequence)
          )
      ) THEN 1 ELSE 0 END),
      latest_revision = (
        SELECT MAX(r.sequence)
        FROM records AS r
        WHERE r.stream = stream_stats.stream
          AND NOT EXISTS (SELECT 1 FROM record_corrections AS c WHERE c.record_sequence = r.sequence)
      )
  WHERE stream = (SELECT stream FROM records WHERE sequence = NEW.record_sequence);
END;
