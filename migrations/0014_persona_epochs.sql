-- Persona epochs: a clean start for a new persona. Starting one archives the old
-- persona's own memories (never deletes them) and records each archived item
-- with its previous state, so the epoch can be reverted exactly.
CREATE TABLE persona_epochs (
  id             TEXT PRIMARY KEY,
  started_at     TEXT NOT NULL,
  -- The persona's name when the epoch started (the title of character.md).
  name           TEXT NOT NULL,
  -- Where the old notes folder was moved, relative to the workspace; NULL when there were none.
  notes_archive  TEXT,
  reverted_at    TEXT
);
CREATE INDEX persona_epochs_started ON persona_epochs(started_at);

CREATE TABLE persona_epoch_items (
  epoch_id  TEXT NOT NULL REFERENCES persona_epochs(id),
  -- memory: a memories row (prev = its status); share: a share_pool row (prev = its expires_at).
  kind      TEXT NOT NULL CHECK (kind IN ('memory', 'share')),
  item_id   TEXT NOT NULL,
  prev      TEXT NOT NULL,
  PRIMARY KEY (epoch_id, kind, item_id)
);
