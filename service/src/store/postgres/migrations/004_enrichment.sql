-- Enrichment results (Apollo, Clay) kept in Sales OS only. Nothing here is written to Zoho.
CREATE TABLE IF NOT EXISTS enrichments (
  id            TEXT PRIMARY KEY,
  zoho_lead_id  TEXT NOT NULL,
  provider      TEXT NOT NULL CHECK (provider IN ('apollo','clay')),
  status        TEXT NOT NULL CHECK (status IN ('requested','done','not_found','failed')),
  request_key   TEXT NOT NULL UNIQUE,            -- provider:zohoLeadId:yyyy-mm-dd (per-day idempotency)
  reason        TEXT NOT NULL CHECK (reason IN ('new','backfill','on_demand')),
  day           TEXT NOT NULL,                   -- UTC yyyy-mm-dd whose credit was reserved
  requested_by  TEXT,
  data          JSONB,
  requested_at  TIMESTAMPTZ NOT NULL,
  completed_at  TIMESTAMPTZ,
  error         TEXT
);
CREATE INDEX IF NOT EXISTS enrichments_lead_idx ON enrichments (zoho_lead_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS enrichments_status_idx ON enrichments (status);

-- Daily credit counters: one row per provider, UTC day and reason bucket.
CREATE TABLE IF NOT EXISTS enrichment_credits (
  provider TEXT NOT NULL,
  day      TEXT NOT NULL,
  bucket   TEXT NOT NULL,
  used     INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
  PRIMARY KEY (provider, day, bucket)
);
