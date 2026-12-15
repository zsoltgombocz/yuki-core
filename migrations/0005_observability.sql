-- Napló entries. The log store lives in its own file ({data_dir}/logs/logs.db).

CREATE TABLE naplo_entries (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ts        TEXT NOT NULL,
  ts_ms     INTEGER NOT NULL,
  category  TEXT NOT NULL,
  type      TEXT NOT NULL,
  lane      TEXT,
  run_id    TEXT,
  text      TEXT NOT NULL,
  link      TEXT
);
CREATE INDEX naplo_ts ON naplo_entries(ts_ms);
CREATE INDEX naplo_run ON naplo_entries(run_id);

-- The person a run is about (the turn author or the subject), for filtering turns.
ALTER TABLE runs ADD COLUMN person_id TEXT;
CREATE INDEX runs_person ON runs(person_id, started_at);
