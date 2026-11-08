-- Company/POC research (Claude + web search) and the gate verdict. Sales OS only; nothing is written to Zoho.
-- Research credits are counted in enrichment_credits with provider='research' (that table has no provider CHECK).
CREATE TABLE IF NOT EXISTS lead_research (
  id             TEXT PRIMARY KEY,
  zoho_lead_id   TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('requested','done','failed','skipped')),
  request_key    TEXT NOT NULL UNIQUE,                 -- research:<zohoLeadId>:<yyyy-mm-dd>
  reason         TEXT NOT NULL CHECK (reason IN ('new','backfill','on_demand')),
  day            TEXT NOT NULL,                        -- UTC day whose research credit was reserved
  requested_by   TEXT,
  model          TEXT,
  prompt_version TEXT,
  data           JSONB,                                -- validated ResearchLlmOutput
  gate           JSONB,                                -- GateResult (decided in code)
  usage          JSONB,                                -- tokens, web searches, requests
  error          TEXT,
  requested_at   TIMESTAMPTZ NOT NULL,
  dispatched_at  TIMESTAMPTZ,                          -- set once before the LLM is called; never call twice
  completed_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS lead_research_lead_idx ON lead_research (zoho_lead_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS lead_research_status_idx ON lead_research (status);
