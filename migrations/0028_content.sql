-- yuki:foreign-keys-off
-- Content items live in her mind as nodes of type `content`. SQLite cannot
-- change a CHECK, so mind_nodes and mind_edges are rebuilt without the type
-- and edge kind lists: the code validates them, and new node types and edge
-- kinds no longer need a rebuild. Every row is copied unchanged and the row
-- counts are compared before the old tables go.
CREATE TEMP TABLE content_migration_check (ok INTEGER NOT NULL CHECK (ok = 1));

CREATE TABLE mind_nodes_new (
  id               TEXT PRIMARY KEY,
  type             TEXT NOT NULL,
  title            TEXT NOT NULL,
  body             TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL,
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
INSERT INTO mind_nodes_new (id, type, title, body, status, score, data_json, visibility_json, origin,
  person_id, run_id, created_at, updated_at, last_touched_at)
SELECT id, type, title, body, status, score, data_json, visibility_json, origin,
  person_id, run_id, created_at, updated_at, last_touched_at
FROM mind_nodes ORDER BY rowid;
INSERT INTO content_migration_check (ok)
SELECT (SELECT count(*) FROM mind_nodes) = (SELECT count(*) FROM mind_nodes_new);
DROP TABLE mind_nodes;
ALTER TABLE mind_nodes_new RENAME TO mind_nodes;
CREATE INDEX mind_nodes_type ON mind_nodes(type, status, score);
CREATE INDEX mind_nodes_type_updated ON mind_nodes(type, status, updated_at);

CREATE TABLE mind_edges_new (
  id               TEXT PRIMARY KEY,
  from_id          TEXT NOT NULL,
  to_id            TEXT NOT NULL,
  kind             TEXT NOT NULL,
  uses             INTEGER NOT NULL DEFAULT 0,
  visibility_json  TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  last_used_at     TEXT NOT NULL,
  UNIQUE (from_id, to_id, kind)
);
INSERT INTO mind_edges_new (id, from_id, to_id, kind, uses, visibility_json, created_at, last_used_at)
SELECT id, from_id, to_id, kind, uses, visibility_json, created_at, last_used_at
FROM mind_edges ORDER BY rowid;
INSERT INTO content_migration_check (ok)
SELECT (SELECT count(*) FROM mind_edges) = (SELECT count(*) FROM mind_edges_new);
DROP TABLE mind_edges;
ALTER TABLE mind_edges_new RENAME TO mind_edges;
CREATE INDEX mind_edges_to ON mind_edges(to_id);

-- The versions of a content item: append-only, each with the hash of its body
-- (computed by the code) so an approval binds exactly one text. A version's
-- label is the label of the run that wrote it; only the owner's approval
-- declassifies (declassified_by = 'owner').
CREATE TABLE content_versions (
  id               TEXT PRIMARY KEY,
  node_id          TEXT NOT NULL REFERENCES mind_nodes(id),
  n                INTEGER NOT NULL,
  author           TEXT NOT NULL CHECK (author IN ('yuki', 'owner')),
  body_json        TEXT NOT NULL,
  hash             TEXT NOT NULL,
  visibility_json  TEXT NOT NULL,
  declassified_by  TEXT,
  checks_json      TEXT,
  run_id           TEXT,
  created_at       TEXT NOT NULL,
  UNIQUE (node_id, n)
);

-- The owner's approvals: one version and its hash. A change after approval
-- revokes it (revoked_at) instead of deleting anything.
CREATE TABLE content_approvals (
  id             TEXT PRIMARY KEY,
  node_id        TEXT NOT NULL REFERENCES mind_nodes(id),
  version_id     TEXT NOT NULL REFERENCES content_versions(id),
  hash           TEXT NOT NULL,
  by             TEXT NOT NULL CHECK (by = 'owner'),
  at             TEXT NOT NULL,
  revoked_at     TEXT,
  revoke_reason  TEXT
);
CREATE INDEX content_approvals_node ON content_approvals(node_id, at);

-- Where an approved version went out: at most one per approval and platform,
-- so recording it twice returns the first one.
CREATE TABLE content_publications (
  id           TEXT PRIMARY KEY,
  approval_id  TEXT NOT NULL REFERENCES content_approvals(id),
  platform     TEXT NOT NULL,
  url          TEXT NOT NULL,
  mode         TEXT NOT NULL CHECK (mode IN ('manual', 'api')),
  at           TEXT NOT NULL,
  UNIQUE (approval_id, platform)
);

-- Every production becomes a video item (kind short_video) linked to it; its
-- status follows the production from now on.
INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
  person_id, run_id, created_at, updated_at, last_touched_at)
SELECT 'cp_' || p.id, 'content', substr(p.title, 1, 120), substr(p.pitch, 1, 2000),
  CASE p.state
    WHEN 'idea_accepted' THEN 'drafting'
    WHEN 'researching' THEN 'drafting'
    WHEN 'scripting' THEN 'drafting'
    WHEN 'fact_check' THEN 'checking'
    WHEN 'revising' THEN 'revising'
    WHEN 'script_review' THEN 'review'
    WHEN 'producing' THEN 'approved'
    WHEN 'video_review' THEN 'review'
    ELSE p.state
  END,
  NULL,
  json_object('kind', 'short_video', 'platforms', json('[]'),
    'source', json_object('type', 'migrated', 'ref', p.project_id),
    'productionId', p.id, 'currentVersion', 0, 'attentionAt', NULL, 'notifiedAt', NULL),
  '{"kind":"public"}', 'migrated', NULL, NULL, p.created_at, p.updated_at, p.updated_at
FROM productions p;

-- Open video ideas (proposed or deferred, without a live production) become
-- video ideas of the hub. They were already shown on the Ideas page, so they
-- are not "new" to her chat or her outreach (no attention time).
INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
  person_id, run_id, created_at, updated_at, last_touched_at)
SELECT 'ci_' || n.id, 'content', n.title, substr(json_extract(n.data_json, '$.video.pitch'), 1, 2000),
  CASE json_extract(n.data_json, '$.video.status') WHEN 'deferred' THEN 'deferred' ELSE 'idea' END,
  NULL,
  json_object('kind', 'short_video', 'platforms', json('[]'),
    'source', json_object('type', 'migrated', 'ref', n.id),
    'currentVersion', 0, 'attentionAt', NULL, 'notifiedAt', NULL),
  n.visibility_json, 'migrated', NULL, n.run_id,
  coalesce(json_extract(n.data_json, '$.video.proposedAt'), n.updated_at), n.updated_at, n.updated_at
FROM mind_nodes n
WHERE n.type = 'project'
  AND json_extract(n.visibility_json, '$.kind') = 'public'
  AND json_extract(n.data_json, '$.video.status') IN ('proposed', 'deferred')
  AND NOT EXISTS (SELECT 1 FROM productions p WHERE p.project_id = n.id
    AND p.state NOT IN ('rejected', 'failed'));

-- Each migrated item comes from its project.
INSERT INTO mind_edges (id, from_id, to_id, kind, uses, visibility_json, created_at, last_used_at)
SELECT 'ce_' || c.id, c.id, json_extract(c.data_json, '$.source.ref'), 'spawned_from', 0,
  '{"kind":"public"}', c.created_at, c.created_at
FROM mind_nodes c
WHERE c.type = 'content' AND c.origin = 'migrated'
  AND EXISTS (SELECT 1 FROM mind_nodes p WHERE p.id = json_extract(c.data_json, '$.source.ref'));

INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json)
SELECT c.created_at, CAST(strftime('%s', c.created_at) AS INTEGER) * 1000, c.id, 'created',
  json_object('type', 'content', 'title', c.title, 'status', c.status, 'score', NULL,
    'actor', 'system', 'from', 'migrated'),
  NULL, c.visibility_json
FROM mind_nodes c WHERE c.type = 'content' AND c.origin = 'migrated';

DROP TABLE content_migration_check;
