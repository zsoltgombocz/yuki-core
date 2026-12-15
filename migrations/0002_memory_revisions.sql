-- Memory revisions: the state of an entry before every change.
CREATE TABLE memory_revisions (
  id                TEXT PRIMARY KEY,
  memory_id         TEXT NOT NULL REFERENCES memories(id),
  rev               INTEGER NOT NULL,
  content           TEXT NOT NULL,
  title             TEXT,
  status            TEXT NOT NULL,
  visibility_json   TEXT NOT NULL,
  changed_by_run_id TEXT,
  reason            TEXT,
  ts                TEXT NOT NULL,
  UNIQUE (memory_id, rev)
);
CREATE INDEX memory_revisions_memory ON memory_revisions(memory_id, rev);

-- A merged entry is archived and points at the entry it was merged into.
ALTER TABLE memories ADD COLUMN merged_into TEXT REFERENCES memories(id);
