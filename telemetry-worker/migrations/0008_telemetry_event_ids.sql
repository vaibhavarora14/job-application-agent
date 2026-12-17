-- Idempotency keys for /v1/events (#395). A client that times out resends the same event with the
-- same random eventId. The relay claims each ID once and answers a repeat without forwarding or
-- counting it again. Only the random ID and the claim time are stored: no install, job or user data.
-- The cron prunes rows older than 8 days (the client queue keeps events for at most 7).
CREATE TABLE IF NOT EXISTS telemetry_event_ids (
  event_id TEXT PRIMARY KEY NOT NULL,
  claimed_at TEXT NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS telemetry_event_ids_claimed_at ON telemetry_event_ids (claimed_at);
