-- yuki:foreign-keys-off
-- Person pages and activity threads. Memory kind `person_page`: one short
-- living page per person and compartment in Yuki's own words. Column
-- `ends_at`: when a thread is a time-bound activity ("watching a movie until
-- about 22:00"), its estimated end; outreach waits until then and follows up
-- after. SQLite cannot change a CHECK, so the table is rebuilt as in 0011.
CREATE TABLE memories_new (
  seq              INTEGER PRIMARY KEY,
  id               TEXT NOT NULL UNIQUE,
  kind             TEXT NOT NULL CHECK (kind IN ('person_fact', 'thread', 'curiosity', 'promise',
                     'episode', 'segment', 'note', 'journal', 'lesson', 'today', 'lore', 'consent', 'self',
                     'person_page')),
  person_id        TEXT,
  title            TEXT,
  section          TEXT,
  content          TEXT NOT NULL,
  original_text    TEXT,
  lang             TEXT NOT NULL DEFAULT 'en',
  orig_lang        TEXT,
  visibility_json  TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('open', 'done', 'archived', 'deleted')),
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  declassified_by  TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  valid_until      TEXT,
  merged_into      TEXT REFERENCES memories(id),
  ends_at          TEXT
);
INSERT INTO memories_new (seq, id, kind, person_id, title, section, content, original_text, lang, orig_lang,
  visibility_json, status, source_refs_json, declassified_by, created_at, updated_at, valid_until, merged_into)
SELECT seq, id, kind, person_id, title, section, content, original_text, lang, orig_lang,
  visibility_json, status, source_refs_json, declassified_by, created_at, updated_at, valid_until, merged_into
FROM memories;
DROP TABLE memories;
ALTER TABLE memories_new RENAME TO memories;
CREATE INDEX memories_kind ON memories(kind, status, updated_at);
CREATE INDEX memories_person ON memories(person_id, kind);
CREATE INDEX memories_ends ON memories(ends_at) WHERE ends_at IS NOT NULL;
CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, content, title) VALUES (new.seq, new.content, coalesce(new.title, ''));
END;
CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, title)
    VALUES ('delete', old.seq, old.content, coalesce(old.title, ''));
END;
CREATE TRIGGER memories_fts_update AFTER UPDATE OF content, title ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, title)
    VALUES ('delete', old.seq, old.content, coalesce(old.title, ''));
  INSERT INTO memories_fts(rowid, content, title) VALUES (new.seq, new.content, coalesce(new.title, ''));
END;
