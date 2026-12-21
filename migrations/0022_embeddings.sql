-- Semantic recall: one vector per memory and embedding model. The vector is
-- read only through the memory it belongs to, so it carries that memory's
-- label: a search joins memories and filters by the audience first.
CREATE TABLE embeddings (
  memory_id     TEXT NOT NULL,
  model         TEXT NOT NULL,
  dims          INTEGER NOT NULL,
  vector        BLOB NOT NULL,
  content_hash  TEXT NOT NULL,
  updated_ms    INTEGER NOT NULL,
  PRIMARY KEY (memory_id, model)
);
CREATE INDEX embeddings_updated ON embeddings(model, updated_ms);
