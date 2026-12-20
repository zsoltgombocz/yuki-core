-- The mind loop: her own open questions (and later opinions, projects, habits,
-- sparks) as nodes of one graph, the links between them, an append-only event
-- log holding every change with its previous values (for revert, the timeline
-- and the replay), and the stream of short thoughts.
CREATE TABLE mind_nodes (
  id               TEXT PRIMARY KEY,
  type             TEXT NOT NULL CHECK (type IN ('curiosity', 'opinion', 'project', 'habit', 'spark', 'note')),
  title            TEXT NOT NULL,
  body             TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL,
  -- Itch, confidence or strength (0-1); NULL where a type has none.
  score            REAL,
  data_json        TEXT NOT NULL DEFAULT '{}',
  visibility_json  TEXT NOT NULL,
  origin           TEXT NOT NULL,
  person_id        TEXT,
  run_id           TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  last_touched_at  TEXT NOT NULL
);
CREATE INDEX mind_nodes_type ON mind_nodes(type, status, score);

CREATE TABLE mind_edges (
  id               TEXT PRIMARY KEY,
  from_id          TEXT NOT NULL,
  to_id            TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('spawned_from', 'related_to', 'revised_by', 'triggered_by', 'answered_by', 'about_person')),
  uses             INTEGER NOT NULL DEFAULT 0,
  visibility_json  TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  last_used_at     TEXT NOT NULL,
  UNIQUE (from_id, to_id, kind)
);
CREATE INDEX mind_edges_to ON mind_edges(to_id);

CREATE TABLE mind_events (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  ts               TEXT NOT NULL,
  ts_ms            INTEGER NOT NULL,
  node_id          TEXT,
  type             TEXT NOT NULL,
  data_json        TEXT NOT NULL DEFAULT '{}',
  run_id           TEXT,
  visibility_json  TEXT NOT NULL
);
CREATE INDEX mind_events_node ON mind_events(node_id, id);

CREATE TABLE thoughts (
  id               TEXT PRIMARY KEY,
  ts               TEXT NOT NULL,
  ts_ms            INTEGER NOT NULL,
  text             TEXT NOT NULL,
  mood             TEXT,
  node_ids_json    TEXT NOT NULL DEFAULT '[]',
  run_id           TEXT,
  visibility_json  TEXT NOT NULL
);
CREATE INDEX thoughts_ts ON thoughts(ts_ms);

-- Mind nodes a persona epoch archived, with their previous status, so a revert
-- restores exactly what it changed.
CREATE TABLE persona_epoch_mind (
  epoch_id  TEXT NOT NULL REFERENCES persona_epochs(id),
  node_id   TEXT NOT NULL,
  prev      TEXT NOT NULL,
  PRIMARY KEY (epoch_id, node_id)
);

-- Calls of the inner life (ticks, research, habits, heartbeats) count toward
-- its share of the daily budget.
ALTER TABLE llm_calls ADD COLUMN inner_life INTEGER NOT NULL DEFAULT 0;

-- Her own open curiosities (about nobody in particular) become curiosity
-- nodes, once; the memories are archived so they are not offered twice.
INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
  person_id, run_id, created_at, updated_at, last_touched_at)
SELECT id, 'curiosity', substr(content, 1, 120), content, 'open', 0.5,
  json_object('question', content, 'noProgress', 0, 'researchRuns', 0),
  visibility_json, 'migrated', NULL, NULL, created_at, updated_at, updated_at
FROM memories WHERE kind = 'curiosity' AND person_id IS NULL AND status = 'open';

INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json)
SELECT created_at, CAST(strftime('%s', created_at) AS INTEGER) * 1000, id, 'created',
  json_object('from', 'memory', 'score', 0.5, 'status', 'open'), NULL, visibility_json
FROM memories WHERE kind = 'curiosity' AND person_id IS NULL AND status = 'open';

UPDATE memories SET status = 'archived'
WHERE kind = 'curiosity' AND person_id IS NULL AND status = 'open';
