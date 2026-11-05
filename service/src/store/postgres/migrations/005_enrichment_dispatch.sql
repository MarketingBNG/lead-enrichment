-- Marks the moment the provider was called, so retries/replays never re-call (and re-charge) it.
ALTER TABLE enrichments ADD COLUMN IF NOT EXISTS dispatched_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS enrichments_requested_by_idx ON enrichments (requested_by, day, reason);
