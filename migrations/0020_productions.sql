-- Short-video productions: an accepted video idea becomes a production that
-- goes through research, a script package, a fact check and the owner's review.
-- Productions are public by construction; every state change is an event.

CREATE TABLE productions (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL,
  title              TEXT NOT NULL,
  pitch              TEXT NOT NULL,
  format             TEXT,
  state              TEXT NOT NULL CHECK (state IN (
                       'idea_accepted', 'researching', 'scripting', 'fact_check', 'script_review',
                       'producing', 'video_review', 'approved', 'published',
                       'revising', 'deferred', 'rejected', 'failed')),
  revision           INTEGER NOT NULL DEFAULT 0,
  approved_revision  INTEGER,
  sources_json       TEXT NOT NULL DEFAULT '[]',
  research_json      TEXT,
  note               TEXT,
  failure            TEXT,
  self_revisions     INTEGER NOT NULL DEFAULT 0,
  origin_json        TEXT NOT NULL DEFAULT '{}',
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
-- At most one live production per project (a rejected or failed one does not count).
CREATE UNIQUE INDEX productions_project_live ON productions(project_id)
  WHERE state NOT IN ('rejected', 'failed');
CREATE INDEX productions_state ON productions(state, updated_at);

CREATE TABLE production_revisions (
  production_id  TEXT NOT NULL REFERENCES productions(id),
  revision       INTEGER NOT NULL,
  package_json   TEXT NOT NULL,
  check_json     TEXT,
  filter_json    TEXT,
  run_id         TEXT,
  created_at     TEXT NOT NULL,
  PRIMARY KEY (production_id, revision)
);

CREATE TABLE production_events (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  production_id  TEXT NOT NULL REFERENCES productions(id),
  ts             TEXT NOT NULL,
  actor          TEXT NOT NULL CHECK (actor IN ('owner', 'yuki', 'system')),
  from_state     TEXT,
  to_state       TEXT NOT NULL,
  reason         TEXT,
  run_id         TEXT
);
CREATE INDEX production_events_production ON production_events(production_id, id);
