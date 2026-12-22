-- What of her inner life a reply was built with, and how close the reply came
-- to it: one row per delivered reply that had the inner state. Ids and
-- similarities only, never the texts; the label is the reply's audience.
CREATE TABLE mind_exposure (
  run_id              TEXT PRIMARY KEY,
  ts                  TEXT NOT NULL,
  lane                TEXT NOT NULL,
  visibility_json     TEXT NOT NULL,
  thought_id          TEXT,
  thought_similarity  REAL,
  finding_id          TEXT,
  finding_similarity  REAL
);
CREATE INDEX mind_exposure_ts ON mind_exposure(ts);
