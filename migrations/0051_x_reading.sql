-- Paid calls to outside APIs that are not language models (X reads first).
-- One row per request: the service, the endpoint, how many resources it
-- returned and the estimated cost. The daily budget counts these with the
-- model calls; a service may also have a monthly cap of its own.
CREATE TABLE api_calls (
  id          TEXT PRIMARY KEY,
  run_id      TEXT,
  service     TEXT NOT NULL,
  endpoint    TEXT NOT NULL,
  items       INTEGER NOT NULL DEFAULT 0,
  cost_usd    REAL NOT NULL DEFAULT 0,
  ok          INTEGER NOT NULL CHECK (ok IN (0, 1)),
  status      INTEGER,
  latency_ms  INTEGER NOT NULL DEFAULT 0,
  ts          TEXT NOT NULL,
  ts_ms       INTEGER NOT NULL
);
CREATE INDEX api_calls_service_ts ON api_calls(service, ts_ms);
CREATE INDEX api_calls_ts ON api_calls(ts_ms);

-- Posts on X that mention her or reply to her, read by the X sense. The post
-- id keeps a post from being read in twice. The text is dropped when the post
-- is deleted on X or its author is on the opt-out list; only the id and the
-- status stay, so a later poll cannot bring it back.
CREATE TABLE x_posts (
  post_id          TEXT PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('mention', 'reply')),
  author_id        TEXT NOT NULL,
  author_handle    TEXT,
  text             TEXT,
  conversation_id  TEXT,
  created_at       TEXT,
  seen_at          TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('new', 'handled', 'opted_out', 'gone')),
  content_id       TEXT,
  checked_at       TEXT
);
CREATE INDEX x_posts_seen ON x_posts(seen_at);

-- Poll cursors of the X sense (the newest post id seen per timeline).
CREATE TABLE x_cursors (
  name        TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- Public numbers of a published content item (views, likes, reposts…), read
-- back from the platform. Audience data for the owner only: never written into
-- her mind, habits, opinions or persona.
CREATE TABLE content_metrics (
  node_id       TEXT NOT NULL,
  platform      TEXT NOT NULL,
  post_id       TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('ok', 'gone')),
  metrics_json  TEXT,
  fetched_at    TEXT NOT NULL,
  PRIMARY KEY (node_id, platform, post_id)
);
