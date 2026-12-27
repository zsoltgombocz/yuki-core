-- The node full-text index is keyed by node id in an UNINDEXED column, so the
-- delete and update triggers had to scan the whole index for every change of
-- a title or body (and the update trigger fired on every node write, even a
-- status change). A side table maps each node id to its index rowid: a delete
-- or an update now touches one index row, and only when the text changed.
DROP TRIGGER IF EXISTS mind_nodes_fts_insert;
DROP TRIGGER IF EXISTS mind_nodes_fts_delete;
DROP TRIGGER IF EXISTS mind_nodes_fts_update;
DROP TABLE IF EXISTS mind_nodes_fts;

CREATE VIRTUAL TABLE mind_nodes_fts USING fts5(
  node_id UNINDEXED, title, body,
  tokenize = 'porter unicode61'
);
CREATE TABLE mind_nodes_fts_map (
  node_id    TEXT PRIMARY KEY,
  fts_rowid  INTEGER NOT NULL
);
INSERT INTO mind_nodes_fts (node_id, title, body) SELECT id, title, body FROM mind_nodes ORDER BY rowid;
INSERT INTO mind_nodes_fts_map (node_id, fts_rowid) SELECT node_id, rowid FROM mind_nodes_fts;

CREATE TRIGGER mind_nodes_fts_insert AFTER INSERT ON mind_nodes BEGIN
  INSERT INTO mind_nodes_fts (node_id, title, body) VALUES (new.id, new.title, new.body);
  INSERT OR REPLACE INTO mind_nodes_fts_map (node_id, fts_rowid) VALUES (new.id, last_insert_rowid());
END;
CREATE TRIGGER mind_nodes_fts_delete AFTER DELETE ON mind_nodes BEGIN
  DELETE FROM mind_nodes_fts
  WHERE rowid = (SELECT fts_rowid FROM mind_nodes_fts_map WHERE node_id = old.id);
  DELETE FROM mind_nodes_fts_map WHERE node_id = old.id;
END;
CREATE TRIGGER mind_nodes_fts_update AFTER UPDATE OF title, body ON mind_nodes
WHEN old.title IS NOT new.title OR old.body IS NOT new.body OR old.id IS NOT new.id BEGIN
  DELETE FROM mind_nodes_fts
  WHERE rowid = (SELECT fts_rowid FROM mind_nodes_fts_map WHERE node_id = old.id);
  DELETE FROM mind_nodes_fts_map WHERE node_id = old.id;
  INSERT INTO mind_nodes_fts (node_id, title, body) VALUES (new.id, new.title, new.body);
  INSERT OR REPLACE INTO mind_nodes_fts_map (node_id, fts_rowid) VALUES (new.id, last_insert_rowid());
END;
