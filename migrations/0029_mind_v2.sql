-- The one mind: everything with a lifecycle (commitments, finished work,
-- situations, facts about people, her picture of a person, asks, results,
-- abilities and what she lacks, episodes, people) becomes a node of the mind
-- graph. New columns only (the type and kind lists were dropped from the
-- table in 0028, so no rebuild is needed).

-- Where a node stands across types, derived from its status in code:
-- active, waiting, done or closed.
ALTER TABLE mind_nodes ADD COLUMN phase TEXT NOT NULL DEFAULT 'active';
-- When it is due (commitments, asks), when it ends (situations), when it was
-- handed over (deliverables).
ALTER TABLE mind_nodes ADD COLUMN due_at TEXT;
ALTER TABLE mind_nodes ADD COLUMN ends_at TEXT;
ALTER TABLE mind_nodes ADD COLUMN delivered_at TEXT;
-- Activation (0-1) at activated_at; it decays with a half-life per type.
ALTER TABLE mind_nodes ADD COLUMN activation REAL NOT NULL DEFAULT 0;
ALTER TABLE mind_nodes ADD COLUMN activated_at TEXT;
-- The person or conversation episode it comes from (grounding).
ALTER TABLE mind_nodes ADD COLUMN ground_id TEXT;
-- The old store row it was migrated or mirrored from ("memories:<id>").
ALTER TABLE mind_nodes ADD COLUMN legacy_ref TEXT;

-- Phases of the nodes that exist already: finished statuses are closed.
UPDATE mind_nodes SET phase = 'closed'
WHERE status IN ('archived', 'deleted', 'answered', 'dropped', 'done', 'finished', 'abandoned',
  'retired', 'faded', 'posted', 'rejected', 'withdrawn', 'failed');

CREATE INDEX mind_nodes_phase ON mind_nodes(phase, type);
CREATE INDEX mind_nodes_due ON mind_nodes(due_at) WHERE due_at IS NOT NULL;
CREATE INDEX mind_nodes_ends ON mind_nodes(ends_at) WHERE ends_at IS NOT NULL;
CREATE INDEX mind_nodes_legacy ON mind_nodes(legacy_ref) WHERE legacy_ref IS NOT NULL;
CREATE INDEX mind_nodes_ground ON mind_nodes(ground_id) WHERE ground_id IS NOT NULL;
-- Finished work not yet handed over: what an outreach looks for first.
CREATE INDEX mind_nodes_undelivered ON mind_nodes(status, created_at)
  WHERE type = 'deliverable' AND delivered_at IS NULL;

-- The people a node is about, owed to, from, or meant for. A row carries no
-- label of its own: it is read only through its node.
CREATE TABLE mind_node_people (
  node_id     TEXT NOT NULL,
  person_id   TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('about', 'owed_to', 'from', 'audience')),
  created_at  TEXT NOT NULL,
  PRIMARY KEY (node_id, person_id, role)
);
CREATE INDEX mind_node_people_person ON mind_node_people(person_id, role);

-- Evidence pointers of a node: a message, an event, a run, a file or a URL.
-- Read only through the node.
CREATE TABLE mind_refs (
  node_id     TEXT NOT NULL,
  ref_type    TEXT NOT NULL,
  ref_id      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (node_id, ref_type, ref_id)
);
CREATE INDEX mind_refs_ref ON mind_refs(ref_type, ref_id);

-- Full-text index of node titles and bodies. A standalone index keyed by the
-- node id (mind_nodes has no integer key that survives a VACUUM), kept by
-- triggers. A search joins mind_nodes and filters by the audience there.
CREATE VIRTUAL TABLE mind_nodes_fts USING fts5(
  node_id UNINDEXED, title, body,
  tokenize = 'porter unicode61'
);
INSERT INTO mind_nodes_fts (node_id, title, body) SELECT id, title, body FROM mind_nodes;
CREATE TRIGGER mind_nodes_fts_insert AFTER INSERT ON mind_nodes BEGIN
  INSERT INTO mind_nodes_fts (node_id, title, body) VALUES (new.id, new.title, new.body);
END;
CREATE TRIGGER mind_nodes_fts_delete AFTER DELETE ON mind_nodes BEGIN
  DELETE FROM mind_nodes_fts WHERE node_id = old.id;
END;
CREATE TRIGGER mind_nodes_fts_update AFTER UPDATE OF title, body ON mind_nodes BEGIN
  DELETE FROM mind_nodes_fts WHERE node_id = old.id;
  INSERT INTO mind_nodes_fts (node_id, title, body) VALUES (new.id, new.title, new.body);
END;

-- One vector per node and embedding model (relevance and duplicate checks).
-- Read only through its node, so it carries the node's label.
CREATE TABLE mind_node_vectors (
  node_id       TEXT NOT NULL,
  model         TEXT NOT NULL,
  dims          INTEGER NOT NULL,
  vector        BLOB NOT NULL,
  content_hash  TEXT NOT NULL,
  updated_ms    INTEGER NOT NULL,
  PRIMARY KEY (node_id, model)
);

-- Which old store row each migrated node came from, so the migration can be
-- checked and rolled back (the old rows stay where they are).
CREATE TABLE brain_migrated (
  node_id       TEXT PRIMARY KEY,
  legacy_table  TEXT NOT NULL,
  legacy_id     TEXT NOT NULL,
  migration     INTEGER NOT NULL,
  migrated_at   TEXT NOT NULL,
  UNIQUE (legacy_table, legacy_id)
);
