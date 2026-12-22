-- Vectors of her thoughts, of her opinion statements and of delivered replies,
-- for measuring (never for deciding anything): similarity candidates in the
-- analysis. A thought is keyed by its id, an opinion statement by
-- `<node id>@<statement time>`, a reply by its run id.
CREATE TABLE mind_vectors (
  item_kind     TEXT NOT NULL CHECK (item_kind IN ('thought', 'opinion', 'reply')),
  item_id       TEXT NOT NULL,
  model         TEXT NOT NULL,
  dims          INTEGER NOT NULL,
  vector        BLOB NOT NULL,
  content_hash  TEXT NOT NULL,
  updated_ms    INTEGER NOT NULL,
  PRIMARY KEY (item_kind, item_id, model)
);

-- The owner's labels on influence candidates: whether a reply demonstrably
-- used a finding, a thought or an opinion. Only `uses` counts as confirmed;
-- the kinds stay apart. The similarity is the candidate's when it was labelled.
CREATE TABLE influence_labels (
  kind         TEXT NOT NULL CHECK (kind IN ('finding', 'thought', 'opinion')),
  run_id       TEXT NOT NULL,
  item_id      TEXT NOT NULL,
  label        TEXT NOT NULL CHECK (label IN ('uses', 'no', 'unsure')),
  similarity   REAL,
  labelled_at  TEXT NOT NULL,
  PRIMARY KEY (kind, run_id, item_id)
);
