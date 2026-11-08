-- Human feedback (correct / wrong) per research part, for accuracy tracking. {part: {verdict, by, at, note?}}
ALTER TABLE lead_research ADD COLUMN IF NOT EXISTS feedback JSONB;
