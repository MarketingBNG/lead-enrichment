-- Local CRM overlay (ZOHO_READ_ONLY): Sales OS's own writes, never sent to Zoho.
CREATE TABLE IF NOT EXISTS overlay_records (
  seq         BIGSERIAL UNIQUE,
  record_type TEXT NOT NULL,
  record_id   TEXT NOT NULL,
  local       BOOLEAN NOT NULL DEFAULT false,
  data        JSONB NOT NULL DEFAULT '{}'::jsonb,
  patch       JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at  TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (record_type, record_id)
);

CREATE TABLE IF NOT EXISTS overlay_tasks (
  seq          BIGSERIAL UNIQUE,
  id           TEXT PRIMARY KEY,
  linked_type  TEXT NOT NULL,
  linked_id    TEXT NOT NULL,
  -- local: a task created in Sales OS (data holds the NextAction); false: a "done" marker for a Zoho task
  local        BOOLEAN NOT NULL,
  data         JSONB NOT NULL,
  status       TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS overlay_tasks_linked_idx ON overlay_tasks (linked_type, linked_id);

CREATE TABLE IF NOT EXISTS overlay_notes (
  seq         BIGSERIAL UNIQUE,
  id          TEXT PRIMARY KEY,
  linked_type TEXT NOT NULL,
  linked_id   TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS overlay_notes_linked_idx ON overlay_notes (linked_type, linked_id);

CREATE TABLE IF NOT EXISTS overlay_activities (
  seq         BIGSERIAL UNIQUE,
  id          TEXT PRIMARY KEY,
  linked_type TEXT NOT NULL,
  linked_id   TEXT NOT NULL,
  at          TIMESTAMPTZ NOT NULL,
  data        JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS overlay_activities_linked_idx ON overlay_activities (linked_type, linked_id, at DESC);

CREATE TABLE IF NOT EXISTS overlay_conversations (
  id           TEXT PRIMARY KEY,
  provider_ref TEXT NOT NULL UNIQUE,
  data         JSONB NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL
);
