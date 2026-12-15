-- yuki:foreign-keys-off
-- Unified Today and segments.

-- 1. Memory kind `segment`: SQLite cannot change a CHECK, so the table is rebuilt.
CREATE TABLE memories_new (
  seq              INTEGER PRIMARY KEY,
  id               TEXT NOT NULL UNIQUE,
  kind             TEXT NOT NULL CHECK (kind IN ('person_fact', 'thread', 'curiosity', 'promise',
                     'episode', 'segment', 'note', 'journal', 'lesson', 'today', 'lore', 'consent')),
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
  merged_into      TEXT REFERENCES memories(id)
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

-- 2. Segments of a lane's session.
CREATE TABLE segments (
  id              TEXT PRIMARY KEY,
  channel         TEXT NOT NULL,
  session_id      TEXT NOT NULL REFERENCES sessions(id),
  start_ts        TEXT NOT NULL,
  end_ts          TEXT NOT NULL,
  message_count   INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'summarized', 'verbatim')),
  memory_id       TEXT REFERENCES memories(id),
  attempts        INTEGER NOT NULL DEFAULT 0,
  visibility_json TEXT,
  closed_at       TEXT NOT NULL
);
CREATE INDEX segments_session ON segments(session_id, start_ts);
CREATE INDEX segments_status ON segments(status);

ALTER TABLE messages ADD COLUMN segment_id TEXT REFERENCES segments(id);
CREATE INDEX messages_open ON messages(session_id, segment_id);

-- 3. Full-text index over messages (Recall).
CREATE VIRTUAL TABLE messages_fts USING fts5(
  text,
  content = 'messages', content_rowid = 'rowid',
  tokenize = 'porter unicode61'
);
INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');
CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER messages_fts_update AFTER UPDATE OF text ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;

-- 4. Notable events of the day (Today layer).
CREATE TABLE day_events (
  id              TEXT PRIMARY KEY,
  ts              TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('reminder_fired', 'proactive_sent', 'delivery_held', 'run_failed')),
  channel         TEXT,
  person_id       TEXT,
  text            TEXT NOT NULL,
  visibility_json TEXT NOT NULL
);
CREATE INDEX day_events_ts ON day_events(ts);
