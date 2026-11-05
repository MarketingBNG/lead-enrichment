-- Sales OS operational store (spec §12-§14). Ordering uses the seq columns.
CREATE TABLE IF NOT EXISTS events (
  seq             BIGSERIAL UNIQUE,
  event_id        TEXT PRIMARY KEY,
  event_type      TEXT NOT NULL,
  occurred_at     TIMESTAMPTZ NOT NULL,
  source          TEXT NOT NULL,
  object_type     TEXT NOT NULL,
  object_id       TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_version TEXT NOT NULL,
  data            JSONB NOT NULL,
  status          TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  updated_at      TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS events_status_type_idx ON events (status, event_type);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key        TEXT PRIMARY KEY,
  event_id   TEXT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS dead_letters (
  seq         BIGSERIAL UNIQUE,
  id          TEXT PRIMARY KEY,
  event_id    TEXT NOT NULL,
  event       JSONB NOT NULL,
  reason      TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL,
  replayed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS audit_log (
  seq              BIGSERIAL UNIQUE,
  id               TEXT PRIMARY KEY,
  at               TIMESTAMPTZ NOT NULL,
  record_type      TEXT NOT NULL,
  record_id        TEXT NOT NULL,
  action           TEXT NOT NULL,
  fields           JSONB NOT NULL,
  source           TEXT NOT NULL,
  workflow_version TEXT NOT NULL,
  actor_type       TEXT NOT NULL CHECK (actor_type IN ('human','system')),
  actor_id         TEXT NOT NULL,
  reason           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_log_record_idx ON audit_log (record_type, record_id, seq);

CREATE OR REPLACE FUNCTION audit_log_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only (% rejected)', TG_OP;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS audit_log_no_mutation ON audit_log;
CREATE TRIGGER audit_log_no_mutation BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();

CREATE TABLE IF NOT EXISTS review_items (
  seq             BIGSERIAL UNIQUE,
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL,
  status          TEXT NOT NULL,
  record_type     TEXT NOT NULL,
  record_id       TEXT NOT NULL,
  assignee_id     TEXT,
  title           TEXT NOT NULL,
  payload         JSONB NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL,
  decided_at      TIMESTAMPTZ,
  decided_by      TEXT,
  decision_note   TEXT,
  edits           JSONB,
  idempotency_key TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS review_items_queue_idx ON review_items (status, kind, assignee_id);

CREATE TABLE IF NOT EXISTS send_attempts (
  id          TEXT PRIMARY KEY,
  approval_id TEXT NOT NULL UNIQUE,
  state       TEXT NOT NULL CHECK (state IN ('attempting','sent','unknown','failed_before_send')),
  message_id  TEXT,
  error       TEXT,
  created_at  TIMESTAMPTZ NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id             TEXT PRIMARY KEY,
  provider_ref   TEXT NOT NULL UNIQUE,
  meeting_time   TIMESTAMPTZ NOT NULL,
  linked_type    TEXT,
  linked_id      TEXT,
  transcript_url TEXT,
  summary        TEXT NOT NULL,
  extraction     JSONB,
  created_at     TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
