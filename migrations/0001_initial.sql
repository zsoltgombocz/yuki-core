-- 0001: all v1 tables. Never edit after it has shipped; add a new migration instead.
-- Timestamps are ISO 8601 UTC strings unless noted. *_json columns are validated with zod on read.

CREATE TABLE persons (
  id            TEXT PRIMARY KEY,            -- canonical PersonId, "<platform>:<id>"
  display_name  TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  settings_json TEXT NOT NULL DEFAULT '{}'   -- outreach, preferred rhythm, language
);

CREATE TABLE person_ids (
  platform_id TEXT PRIMARY KEY,              -- "discord:1579…" → person
  person_id   TEXT NOT NULL REFERENCES persons(id) ON DELETE CASCADE
);
CREATE INDEX person_ids_person ON person_ids(person_id);

CREATE TABLE events (
  id               TEXT PRIMARY KEY,
  ts               TEXT NOT NULL,            -- as published, with offset
  ts_ms            INTEGER NOT NULL,         -- epoch ms, for ordering
  source           TEXT NOT NULL,
  channel          TEXT NOT NULL,
  person_id        TEXT,
  person_name      TEXT,
  kind             TEXT NOT NULL,
  text             TEXT,
  addressed        INTEGER NOT NULL CHECK (addressed IN (0, 1)),
  visibility_json  TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  meta_json        TEXT NOT NULL DEFAULT '{}',
  causation        TEXT,
  status           TEXT NOT NULL,
  status_reason    TEXT
);
CREATE INDEX events_status ON events(status, ts_ms);
CREATE INDEX events_channel ON events(channel, ts_ms);

CREATE TABLE sessions (
  id                TEXT PRIMARY KEY,
  channel           TEXT NOT NULL,
  day               TEXT NOT NULL,           -- local day YYYY-MM-DD
  started_at        TEXT NOT NULL,
  ended_at          TEXT,
  summary_memory_id TEXT
);
CREATE INDEX sessions_channel ON sessions(channel, day);

CREATE TABLE messages (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL REFERENCES sessions(id),
  ts              TEXT NOT NULL,
  role            TEXT NOT NULL CHECK (role IN ('user', 'yuki')),
  person_id       TEXT,
  channel         TEXT NOT NULL,
  text            TEXT NOT NULL,
  visibility_json TEXT NOT NULL,
  event_ids_json  TEXT NOT NULL DEFAULT '[]',
  run_id          TEXT,
  platform_message_id TEXT
);
CREATE INDEX messages_session ON messages(session_id, ts);
CREATE INDEX messages_channel ON messages(channel, ts);
CREATE INDEX messages_platform ON messages(platform_message_id);

CREATE TABLE memories (
  seq              INTEGER PRIMARY KEY,      -- stable rowid for the FTS index
  id               TEXT NOT NULL UNIQUE,
  kind             TEXT NOT NULL CHECK (kind IN ('person_fact', 'thread', 'curiosity', 'promise',
                     'episode', 'note', 'journal', 'lesson', 'today', 'lore', 'consent')),
  person_id        TEXT,
  title            TEXT,
  section          TEXT,                     -- journal: recent_days | lessons | how_i_changed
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
  valid_until      TEXT
);
CREATE INDEX memories_kind ON memories(kind, status, updated_at);
CREATE INDEX memories_person ON memories(person_id, kind);

CREATE VIRTUAL TABLE memories_fts USING fts5(
  content, title,
  content = 'memories', content_rowid = 'seq',
  tokenize = 'porter unicode61'
);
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

CREATE TABLE runs (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,                  -- chat | proactive | heartbeat | nightly | weekly | ...
  lane       TEXT,
  started_at TEXT NOT NULL,
  ended_at   TEXT,
  taint_json TEXT NOT NULL,
  outcome    TEXT,
  error      TEXT
);
CREATE INDEX runs_started ON runs(started_at);

CREATE TABLE llm_calls (
  id            TEXT PRIMARY KEY,
  run_id        TEXT,
  role          TEXT NOT NULL,
  model         TEXT NOT NULL,
  purpose       TEXT NOT NULL,
  attempt       INTEGER NOT NULL DEFAULT 1,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL NOT NULL DEFAULT 0,
  latency_ms    INTEGER NOT NULL DEFAULT 0,
  outcome       TEXT NOT NULL,
  error         TEXT,
  ts            TEXT NOT NULL,
  ts_ms         INTEGER NOT NULL
);
CREATE INDEX llm_calls_ts ON llm_calls(ts_ms);
CREATE INDEX llm_calls_run ON llm_calls(run_id);

CREATE TABLE tool_calls (
  id                 TEXT PRIMARY KEY,
  run_id             TEXT,
  tool               TEXT NOT NULL,
  args_json_redacted TEXT NOT NULL,
  result_summary     TEXT,
  ok                 INTEGER NOT NULL CHECK (ok IN (0, 1)),
  duration_ms        INTEGER NOT NULL,
  ts                 TEXT NOT NULL
);
CREATE INDEX tool_calls_run ON tool_calls(run_id);

CREATE TABLE feedback (
  id         TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id),
  person_id  TEXT NOT NULL,
  label      TEXT NOT NULL CHECK (label IN ('good', 'bad')),
  note       TEXT,
  ts         TEXT NOT NULL
);

CREATE TABLE jobs (
  name         TEXT PRIMARY KEY,
  last_run_at  TEXT,
  last_outcome TEXT,
  state_json   TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE attachments (
  id              TEXT PRIMARY KEY,
  event_id        TEXT NOT NULL REFERENCES events(id),
  kind            TEXT NOT NULL,
  mime            TEXT NOT NULL,
  bytes           INTEGER NOT NULL,
  sha256          TEXT NOT NULL,
  storage_path    TEXT NOT NULL,
  visibility_json TEXT NOT NULL,
  caption         TEXT,
  caption_model   TEXT,
  created_at      TEXT NOT NULL,
  expires_at      TEXT
);
CREATE INDEX attachments_sha ON attachments(sha256);

CREATE TABLE reminders (
  id              TEXT PRIMARY KEY,
  due_at          TEXT NOT NULL,
  due_ms          INTEGER NOT NULL,
  note            TEXT NOT NULL,
  origin          TEXT NOT NULL CHECK (origin IN ('self', 'requested')),
  requested_by    TEXT,
  person_id       TEXT,
  channel         TEXT,
  visibility_json TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'cancelled', 'failed')),
  created_run_id  TEXT,
  delivered_at    TEXT,
  error           TEXT
);
CREATE INDEX reminders_due ON reminders(status, due_ms);

CREATE TABLE naplo_outbox (
  id           TEXT PRIMARY KEY,
  ts           TEXT NOT NULL,
  category     TEXT NOT NULL,
  text         TEXT NOT NULL,
  delivered_at TEXT
);
CREATE INDEX naplo_outbox_pending ON naplo_outbox(delivered_at, ts);

CREATE TABLE proposals (
  id     TEXT PRIMARY KEY,
  ts     TEXT NOT NULL,
  target TEXT NOT NULL,
  diff   TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'open'
);
