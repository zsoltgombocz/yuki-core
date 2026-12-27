-- What she can do, as the capability registry keeps it between restarts. Each
-- installed capability module has one row: the version she was introduced to
-- (a new version introduces it again, a restart does not), the mind node that
-- stands for it, and its status (available, degraded after the same failure
-- twice in seven days, missing).
CREATE TABLE capability_state (
  id                  TEXT PRIMARY KEY,
  version             TEXT NOT NULL,
  manifest_hash       TEXT NOT NULL,
  node_id             TEXT,
  introduced_version  TEXT,
  status              TEXT NOT NULL DEFAULT 'available'
                      CHECK (status IN ('available', 'degraded', 'missing')),
  last_code           TEXT,
  updated_at          TEXT NOT NULL
);

-- Every tool call's outcome per capability: the tool name and the error code
-- only, never the tool's output (it is untrusted data). Kept for 30 days.
CREATE TABLE capability_outcomes (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  capability_id  TEXT NOT NULL,
  tool           TEXT NOT NULL,
  ok             INTEGER NOT NULL CHECK (ok IN (0, 1)),
  code           TEXT,
  run_id         TEXT,
  run_kind       TEXT NOT NULL,
  ts             TEXT NOT NULL
);

CREATE INDEX capability_outcomes_code ON capability_outcomes (capability_id, code, ts);
CREATE INDEX capability_outcomes_ts ON capability_outcomes (ts);

-- Files in her workspace media folder that she made (pictures) or downloaded,
-- each labelled with the run's taint when it was saved: a file made in a
-- private conversation is private, and only a public one may be shown publicly.
CREATE TABLE workspace_media (
  id               TEXT PRIMARY KEY,
  path             TEXT NOT NULL,
  mime             TEXT NOT NULL,
  bytes            INTEGER NOT NULL,
  sha256           TEXT NOT NULL,
  source           TEXT NOT NULL CHECK (source IN ('generated', 'download')),
  origin           TEXT,
  visibility_json  TEXT NOT NULL,
  run_id           TEXT,
  created_at       TEXT NOT NULL
);

CREATE INDEX workspace_media_created ON workspace_media (created_at);
