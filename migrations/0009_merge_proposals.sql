-- Near-duplicate merges proposed by the weekly consolidation (-- merge_mode: propose). The owner applies or rejects each pair with yukictl;
-- a rejected pair is never proposed again. No content is stored here.
CREATE TABLE merge_proposals (
  id          TEXT PRIMARY KEY,
  created_at  TEXT NOT NULL,
  kind        TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  source_id   TEXT NOT NULL,
  similarity  REAL NOT NULL,
  -- The compartment both entries belong to (their common label).
  visibility_json TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'applied', 'rejected', 'stale')),
  decided_at  TEXT,
  UNIQUE (target_id, source_id)
);
CREATE INDEX merge_proposals_status ON merge_proposals(status, created_at);
