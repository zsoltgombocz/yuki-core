-- Every step of her loop: the stimulus, the working set she was shown (ids and
-- scores), the actions she chose and whether the code accepted each, with the
-- reason when it refused one. Ids, codes and numbers; the thought is her own
-- text and carries the step's label.
CREATE TABLE mind_steps (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  ts                TEXT NOT NULL,
  ts_ms             INTEGER NOT NULL,
  stimulus_key      TEXT NOT NULL,
  stimulus_kind     TEXT NOT NULL,
  priority          INTEGER NOT NULL DEFAULT 0,
  due_at            TEXT,
  node_id           TEXT,
  person_id         TEXT,
  thought           TEXT,
  working_set_json  TEXT,
  actions_json      TEXT NOT NULL DEFAULT '[]',
  rejected          INTEGER NOT NULL DEFAULT 0,
  run_id            TEXT,
  cost_usd          REAL,
  duration_ms       INTEGER,
  visibility_json   TEXT NOT NULL
);
CREATE INDEX mind_steps_ts ON mind_steps(ts_ms);
CREATE INDEX mind_steps_kind ON mind_steps(stimulus_kind, ts_ms);
