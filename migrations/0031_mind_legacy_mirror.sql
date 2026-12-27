-- Until the old tools are retired, every write to the old stores is mirrored
-- into the mind by these triggers, so new data lands in the mind whoever
-- wrote it (tools, conversations, nightly work), while the old rows stay for
-- the readers and exports that still use them. Same mapping as 0030; a
-- mirrored node keeps the row's id and label, and a later change joins labels
-- (never wider). A forgotten (purged) row takes its node, the node's events,
-- links, people, references and vectors with it.

CREATE TRIGGER mind_mirror_memory_insert AFTER INSERT ON memories
WHEN NEW.kind IN ('promise', 'thread', 'person_fact', 'curiosity', 'note', 'self', 'person_page')
BEGIN
  INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
    person_id, run_id, created_at, updated_at, last_touched_at, phase, ends_at, ground_id, legacy_ref)
  SELECT NEW.id, CASE NEW.kind
      WHEN 'promise' THEN 'commitment' WHEN 'thread' THEN 'situation' WHEN 'person_fact' THEN 'fact'
      WHEN 'curiosity' THEN 'curiosity' WHEN 'person_page' THEN 'impression' ELSE 'note'
    END,
    coalesce(nullif(NEW.title, ''), substr(NEW.content, 1, 120)), NEW.content, CASE NEW.kind
      WHEN 'promise' THEN CASE NEW.status WHEN 'open' THEN 'open' ELSE 'fulfilled' END
      WHEN 'thread' THEN CASE NEW.status WHEN 'open' THEN 'ongoing' ELSE 'ended' END
      WHEN 'person_fact' THEN 'current'
      WHEN 'person_page' THEN 'current'
      WHEN 'curiosity' THEN CASE WHEN NEW.status = 'done' THEN 'answered'
        WHEN NEW.person_id IS NULL THEN 'open' ELSE 'needs_person' END
      ELSE NEW.status
    END, NULL,
    CASE
      WHEN NEW.kind = 'self' THEN json_object('from', 'legacy', 'about', 'self')
      WHEN NEW.valid_until IS NOT NULL THEN json_object('from', 'legacy', 'validUntil', NEW.valid_until)
      ELSE json_object('from', 'legacy')
    END,
    NEW.visibility_json, 'migrated', NEW.person_id, NULL, NEW.created_at, NEW.updated_at, NEW.updated_at,
    CASE
    WHEN CASE NEW.kind
      WHEN 'promise' THEN CASE NEW.status WHEN 'open' THEN 'open' ELSE 'fulfilled' END
      WHEN 'thread' THEN CASE NEW.status WHEN 'open' THEN 'ongoing' ELSE 'ended' END
      WHEN 'person_fact' THEN 'current'
      WHEN 'person_page' THEN 'current'
      WHEN 'curiosity' THEN CASE WHEN NEW.status = 'done' THEN 'answered'
        WHEN NEW.person_id IS NULL THEN 'open' ELSE 'needs_person' END
      ELSE NEW.status
    END IN ('open', 'in_progress', 'ongoing', 'current', 'ready', 'offered', 'researching') THEN 'active'
    WHEN CASE NEW.kind
      WHEN 'promise' THEN CASE NEW.status WHEN 'open' THEN 'open' ELSE 'fulfilled' END
      WHEN 'thread' THEN CASE NEW.status WHEN 'open' THEN 'ongoing' ELSE 'ended' END
      WHEN 'person_fact' THEN 'current'
      WHEN 'person_page' THEN 'current'
      WHEN 'curiosity' THEN CASE WHEN NEW.status = 'done' THEN 'answered'
        WHEN NEW.person_id IS NULL THEN 'open' ELSE 'needs_person' END
      ELSE NEW.status
    END IN ('waiting', 'upcoming', 'parked', 'needs_owner', 'needs_person') THEN 'waiting'
    WHEN CASE NEW.kind
      WHEN 'promise' THEN CASE NEW.status WHEN 'open' THEN 'open' ELSE 'fulfilled' END
      WHEN 'thread' THEN CASE NEW.status WHEN 'open' THEN 'ongoing' ELSE 'ended' END
      WHEN 'person_fact' THEN 'current'
      WHEN 'person_page' THEN 'current'
      WHEN 'curiosity' THEN CASE WHEN NEW.status = 'done' THEN 'answered'
        WHEN NEW.person_id IS NULL THEN 'open' ELSE 'needs_person' END
      ELSE NEW.status
    END IN ('fulfilled', 'delivered', 'ended', 'answered', 'done') THEN 'done'
    ELSE 'closed'
  END,
    NEW.ends_at, CASE WHEN NEW.person_id IS NULL THEN NULL ELSE 'person:' || NEW.person_id END,
    'memories:' || NEW.id
  WHERE NEW.status IN ('open', 'done')
    AND NOT EXISTS (SELECT 1 FROM mind_nodes WHERE id = NEW.id OR legacy_ref = 'memories:' || NEW.id);
  INSERT OR IGNORE INTO mind_node_people (node_id, person_id, role, created_at)
  SELECT NEW.id, NEW.person_id, CASE NEW.kind WHEN 'promise' THEN 'owed_to' ELSE 'about' END, NEW.created_at
  WHERE NEW.person_id IS NOT NULL AND EXISTS (SELECT 1 FROM mind_nodes WHERE id = NEW.id AND legacy_ref = 'memories:' || NEW.id);
  INSERT OR IGNORE INTO mind_edges (id, from_id, to_id, kind, uses, visibility_json, created_at, last_used_at)
  SELECT 'mb_' || NEW.id, NEW.id, 'person:' || NEW.person_id, 'about_person', 0, NEW.visibility_json,
    NEW.created_at, NEW.created_at
  WHERE NEW.person_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM mind_nodes WHERE id = NEW.id AND legacy_ref = 'memories:' || NEW.id)
    AND EXISTS (SELECT 1 FROM mind_nodes WHERE id = 'person:' || NEW.person_id);
  INSERT OR IGNORE INTO brain_migrated (node_id, legacy_table, legacy_id, migration, migrated_at)
  SELECT NEW.id, 'memories', NEW.id, 31, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE EXISTS (SELECT 1 FROM mind_nodes WHERE id = NEW.id AND legacy_ref = 'memories:' || NEW.id);
  INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json)
  SELECT n.created_at, CAST(strftime('%s', n.created_at) AS INTEGER) * 1000, n.id, 'created',
    json_object('type', n.type, 'title', n.title, 'status', n.status, 'score', NULL, 'from', 'legacy',
      'legacy', n.legacy_ref), NULL, n.visibility_json
  FROM mind_nodes n
  WHERE n.id = NEW.id AND n.legacy_ref = 'memories:' || NEW.id
    AND NOT EXISTS (SELECT 1 FROM mind_events e WHERE e.node_id = n.id);
END;

CREATE TRIGGER mind_mirror_memory_update AFTER UPDATE ON memories
WHEN NEW.kind IN ('promise', 'thread', 'person_fact', 'curiosity', 'note', 'self', 'person_page') AND NEW.status != 'deleted'
BEGIN
  INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json)
  SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), CAST(strftime('%s', 'now') AS INTEGER) * 1000, id, 'mirrored',
    json_object('legacyStatus', NEW.status, 'prev', json_object('legacyStatus', OLD.status)), NULL, visibility_json
  FROM mind_nodes WHERE legacy_ref = 'memories:' || NEW.id AND OLD.status != NEW.status;
  UPDATE mind_nodes SET
    title = coalesce(nullif(NEW.title, ''), substr(NEW.content, 1, 120)),
    body = NEW.content,
    status = CASE NEW.kind
      WHEN 'promise' THEN CASE
        WHEN NEW.status = 'open' THEN CASE WHEN status IN ('open', 'in_progress', 'waiting') THEN status ELSE 'open' END
        WHEN NEW.status = 'done' THEN CASE WHEN status IN ('fulfilled', 'delivered', 'closed') THEN status ELSE 'fulfilled' END
        WHEN NEW.merged_into IS NOT NULL THEN 'merged'
        ELSE CASE WHEN status IN ('delivered', 'closed', 'merged', 'dropped') THEN status ELSE 'dropped' END
      END
      WHEN 'thread' THEN CASE
        WHEN NEW.status = 'open' THEN CASE WHEN status = 'upcoming' THEN 'upcoming' ELSE 'ongoing' END
        WHEN NEW.status = 'done' THEN CASE WHEN status = 'closed' THEN 'closed' ELSE 'ended' END
        ELSE 'closed'
      END
      WHEN 'person_fact' THEN CASE WHEN NEW.status IN ('open', 'done') THEN 'current' ELSE 'superseded' END
      WHEN 'person_page' THEN CASE WHEN NEW.status IN ('open', 'done') THEN 'current' ELSE 'superseded' END
      WHEN 'curiosity' THEN CASE
        WHEN NEW.status = 'done' THEN 'answered'
        WHEN NEW.status = 'archived' THEN 'dropped'
        WHEN status IN ('open', 'researching', 'parked', 'needs_owner', 'needs_person') THEN status
        WHEN NEW.person_id IS NULL THEN 'open'
        ELSE 'needs_person'
      END
      ELSE NEW.status
    END,
    visibility_json = CASE
      WHEN visibility_json = NEW.visibility_json THEN visibility_json
      WHEN json_extract(visibility_json, '$.kind') = 'public' THEN NEW.visibility_json
      WHEN json_extract(NEW.visibility_json, '$.kind') = 'public' THEN visibility_json
      ELSE json_object('kind', 'private', 'audience', json(coalesce((
        SELECT json_group_array(value) FROM (
          SELECT x.value AS value FROM json_each(mind_nodes.visibility_json, '$.audience') x
          WHERE x.value IN (SELECT y.value FROM json_each(NEW.visibility_json, '$.audience') y)
          ORDER BY x.value)), '[]')))
    END,
    ends_at = NEW.ends_at,
    updated_at = NEW.updated_at,
    last_touched_at = NEW.updated_at
  WHERE legacy_ref = 'memories:' || NEW.id;
  UPDATE mind_nodes SET phase = CASE
    WHEN status IN ('open', 'in_progress', 'ongoing', 'current', 'ready', 'offered', 'researching') THEN 'active'
    WHEN status IN ('waiting', 'upcoming', 'parked', 'needs_owner', 'needs_person') THEN 'waiting'
    WHEN status IN ('fulfilled', 'delivered', 'ended', 'answered', 'done') THEN 'done'
    ELSE 'closed'
  END
  WHERE legacy_ref = 'memories:' || NEW.id;
  INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
    person_id, run_id, created_at, updated_at, last_touched_at, phase, ends_at, ground_id, legacy_ref)
  SELECT NEW.id, CASE NEW.kind
      WHEN 'promise' THEN 'commitment' WHEN 'thread' THEN 'situation' WHEN 'person_fact' THEN 'fact'
      WHEN 'curiosity' THEN 'curiosity' WHEN 'person_page' THEN 'impression' ELSE 'note'
    END,
    coalesce(nullif(NEW.title, ''), substr(NEW.content, 1, 120)), NEW.content, CASE NEW.kind
      WHEN 'promise' THEN CASE NEW.status WHEN 'open' THEN 'open' ELSE 'fulfilled' END
      WHEN 'thread' THEN CASE NEW.status WHEN 'open' THEN 'ongoing' ELSE 'ended' END
      WHEN 'person_fact' THEN 'current'
      WHEN 'person_page' THEN 'current'
      WHEN 'curiosity' THEN CASE WHEN NEW.status = 'done' THEN 'answered'
        WHEN NEW.person_id IS NULL THEN 'open' ELSE 'needs_person' END
      ELSE NEW.status
    END, NULL,
    CASE
      WHEN NEW.kind = 'self' THEN json_object('from', 'legacy', 'about', 'self')
      WHEN NEW.valid_until IS NOT NULL THEN json_object('from', 'legacy', 'validUntil', NEW.valid_until)
      ELSE json_object('from', 'legacy')
    END,
    NEW.visibility_json, 'migrated', NEW.person_id, NULL, NEW.created_at, NEW.updated_at, NEW.updated_at,
    CASE
    WHEN CASE NEW.kind
      WHEN 'promise' THEN CASE NEW.status WHEN 'open' THEN 'open' ELSE 'fulfilled' END
      WHEN 'thread' THEN CASE NEW.status WHEN 'open' THEN 'ongoing' ELSE 'ended' END
      WHEN 'person_fact' THEN 'current'
      WHEN 'person_page' THEN 'current'
      WHEN 'curiosity' THEN CASE WHEN NEW.status = 'done' THEN 'answered'
        WHEN NEW.person_id IS NULL THEN 'open' ELSE 'needs_person' END
      ELSE NEW.status
    END IN ('open', 'in_progress', 'ongoing', 'current', 'ready', 'offered', 'researching') THEN 'active'
    WHEN CASE NEW.kind
      WHEN 'promise' THEN CASE NEW.status WHEN 'open' THEN 'open' ELSE 'fulfilled' END
      WHEN 'thread' THEN CASE NEW.status WHEN 'open' THEN 'ongoing' ELSE 'ended' END
      WHEN 'person_fact' THEN 'current'
      WHEN 'person_page' THEN 'current'
      WHEN 'curiosity' THEN CASE WHEN NEW.status = 'done' THEN 'answered'
        WHEN NEW.person_id IS NULL THEN 'open' ELSE 'needs_person' END
      ELSE NEW.status
    END IN ('waiting', 'upcoming', 'parked', 'needs_owner', 'needs_person') THEN 'waiting'
    WHEN CASE NEW.kind
      WHEN 'promise' THEN CASE NEW.status WHEN 'open' THEN 'open' ELSE 'fulfilled' END
      WHEN 'thread' THEN CASE NEW.status WHEN 'open' THEN 'ongoing' ELSE 'ended' END
      WHEN 'person_fact' THEN 'current'
      WHEN 'person_page' THEN 'current'
      WHEN 'curiosity' THEN CASE WHEN NEW.status = 'done' THEN 'answered'
        WHEN NEW.person_id IS NULL THEN 'open' ELSE 'needs_person' END
      ELSE NEW.status
    END IN ('fulfilled', 'delivered', 'ended', 'answered', 'done') THEN 'done'
    ELSE 'closed'
  END,
    NEW.ends_at, CASE WHEN NEW.person_id IS NULL THEN NULL ELSE 'person:' || NEW.person_id END,
    'memories:' || NEW.id
  WHERE NEW.status IN ('open', 'done')
    AND NOT EXISTS (SELECT 1 FROM mind_nodes WHERE id = NEW.id OR legacy_ref = 'memories:' || NEW.id);
  INSERT OR IGNORE INTO mind_node_people (node_id, person_id, role, created_at)
  SELECT NEW.id, NEW.person_id, CASE NEW.kind WHEN 'promise' THEN 'owed_to' ELSE 'about' END, NEW.created_at
  WHERE NEW.person_id IS NOT NULL AND EXISTS (SELECT 1 FROM mind_nodes WHERE id = NEW.id AND legacy_ref = 'memories:' || NEW.id);
  INSERT OR IGNORE INTO mind_edges (id, from_id, to_id, kind, uses, visibility_json, created_at, last_used_at)
  SELECT 'mb_' || NEW.id, NEW.id, 'person:' || NEW.person_id, 'about_person', 0, NEW.visibility_json,
    NEW.created_at, NEW.created_at
  WHERE NEW.person_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM mind_nodes WHERE id = NEW.id AND legacy_ref = 'memories:' || NEW.id)
    AND EXISTS (SELECT 1 FROM mind_nodes WHERE id = 'person:' || NEW.person_id);
  INSERT OR IGNORE INTO brain_migrated (node_id, legacy_table, legacy_id, migration, migrated_at)
  SELECT NEW.id, 'memories', NEW.id, 31, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE EXISTS (SELECT 1 FROM mind_nodes WHERE id = NEW.id AND legacy_ref = 'memories:' || NEW.id);
  INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json)
  SELECT n.created_at, CAST(strftime('%s', n.created_at) AS INTEGER) * 1000, n.id, 'created',
    json_object('type', n.type, 'title', n.title, 'status', n.status, 'score', NULL, 'from', 'legacy',
      'legacy', n.legacy_ref), NULL, n.visibility_json
  FROM mind_nodes n
  WHERE n.id = NEW.id AND n.legacy_ref = 'memories:' || NEW.id
    AND NOT EXISTS (SELECT 1 FROM mind_events e WHERE e.node_id = n.id);
END;

CREATE TRIGGER mind_mirror_memory_forget AFTER UPDATE OF status ON memories
WHEN NEW.status = 'deleted'
BEGIN
  DELETE FROM mind_events WHERE node_id IN (SELECT id FROM mind_nodes WHERE legacy_ref = 'memories:' || NEW.id);
  DELETE FROM mind_edges WHERE from_id IN (SELECT id FROM mind_nodes WHERE legacy_ref = 'memories:' || NEW.id)
    OR to_id IN (SELECT id FROM mind_nodes WHERE legacy_ref = 'memories:' || NEW.id);
  DELETE FROM mind_node_people WHERE node_id IN (SELECT id FROM mind_nodes WHERE legacy_ref = 'memories:' || NEW.id);
  DELETE FROM mind_refs WHERE node_id IN (SELECT id FROM mind_nodes WHERE legacy_ref = 'memories:' || NEW.id);
  DELETE FROM mind_node_vectors WHERE node_id IN (SELECT id FROM mind_nodes WHERE legacy_ref = 'memories:' || NEW.id);
  DELETE FROM brain_migrated WHERE node_id IN (SELECT id FROM mind_nodes WHERE legacy_ref = 'memories:' || NEW.id);
  DELETE FROM mind_nodes WHERE legacy_ref = 'memories:' || NEW.id;
END;

CREATE TRIGGER mind_mirror_memory_delete AFTER DELETE ON memories
BEGIN
  DELETE FROM mind_events WHERE node_id IN (SELECT id FROM mind_nodes WHERE legacy_ref = 'memories:' || OLD.id);
  DELETE FROM mind_edges WHERE from_id IN (SELECT id FROM mind_nodes WHERE legacy_ref = 'memories:' || OLD.id)
    OR to_id IN (SELECT id FROM mind_nodes WHERE legacy_ref = 'memories:' || OLD.id);
  DELETE FROM mind_node_people WHERE node_id IN (SELECT id FROM mind_nodes WHERE legacy_ref = 'memories:' || OLD.id);
  DELETE FROM mind_refs WHERE node_id IN (SELECT id FROM mind_nodes WHERE legacy_ref = 'memories:' || OLD.id);
  DELETE FROM mind_node_vectors WHERE node_id IN (SELECT id FROM mind_nodes WHERE legacy_ref = 'memories:' || OLD.id);
  DELETE FROM brain_migrated WHERE node_id IN (SELECT id FROM mind_nodes WHERE legacy_ref = 'memories:' || OLD.id);
  DELETE FROM mind_nodes WHERE legacy_ref = 'memories:' || OLD.id;
END;

-- A promise's due time and whether it waits on someone else.
CREATE TRIGGER mind_mirror_promise_state_insert AFTER INSERT ON promise_states
BEGIN
  UPDATE mind_nodes SET due_at = NEW.due_at,
    status = CASE
      WHEN NEW.waiting_on_other = 1 AND status IN ('open', 'in_progress') THEN 'waiting'
      WHEN NEW.waiting_on_other = 0 AND status = 'waiting' THEN 'open'
      ELSE status END
  WHERE legacy_ref = 'memories:' || NEW.memory_id AND type = 'commitment';
  UPDATE mind_nodes SET phase = CASE
    WHEN status IN ('open', 'in_progress', 'ongoing', 'current', 'ready', 'offered', 'researching') THEN 'active'
    WHEN status IN ('waiting', 'upcoming', 'parked', 'needs_owner', 'needs_person') THEN 'waiting'
    WHEN status IN ('fulfilled', 'delivered', 'ended', 'answered', 'done') THEN 'done'
    ELSE 'closed'
  END
  WHERE legacy_ref = 'memories:' || NEW.memory_id AND type = 'commitment';
END;

CREATE TRIGGER mind_mirror_promise_state_update AFTER UPDATE OF waiting_on_other, due_at ON promise_states
BEGIN
  INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json)
  SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), CAST(strftime('%s', 'now') AS INTEGER) * 1000, id, 'mirrored',
    json_object('dueAt', NEW.due_at, 'waiting', NEW.waiting_on_other,
      'prev', json_object('dueAt', OLD.due_at, 'waiting', OLD.waiting_on_other)), NULL, visibility_json
  FROM mind_nodes WHERE legacy_ref = 'memories:' || NEW.memory_id AND type = 'commitment';
  UPDATE mind_nodes SET due_at = NEW.due_at,
    status = CASE
      WHEN NEW.waiting_on_other = 1 AND status IN ('open', 'in_progress') THEN 'waiting'
      WHEN NEW.waiting_on_other = 0 AND status = 'waiting' THEN 'open'
      ELSE status END
  WHERE legacy_ref = 'memories:' || NEW.memory_id AND type = 'commitment';
  UPDATE mind_nodes SET phase = CASE
    WHEN status IN ('open', 'in_progress', 'ongoing', 'current', 'ready', 'offered', 'researching') THEN 'active'
    WHEN status IN ('waiting', 'upcoming', 'parked', 'needs_owner', 'needs_person') THEN 'waiting'
    WHEN status IN ('fulfilled', 'delivered', 'ended', 'answered', 'done') THEN 'done'
    ELSE 'closed'
  END
  WHERE legacy_ref = 'memories:' || NEW.memory_id AND type = 'commitment';
END;

-- Something kept for a person to share later: finished work, ready to hand over.
CREATE TRIGGER mind_mirror_share_insert AFTER INSERT ON share_pool
WHEN NEW.used_at IS NULL
BEGIN
  INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
    person_id, run_id, created_at, updated_at, last_touched_at, phase, ground_id, legacy_ref)
  SELECT NEW.id, 'deliverable', substr(NEW.item, 1, 120), NEW.item, 'ready', NULL,
    json_object('from', 'legacy', 'why', NEW.why, 'url', NEW.url, 'expiresAt', NEW.expires_at),
    NEW.visibility_json, 'migrated', NEW.person_id, NEW.run_id, NEW.created_at, NEW.created_at, NEW.created_at,
    'active', 'person:' || NEW.person_id, 'share_pool:' || NEW.id
  WHERE NOT EXISTS (SELECT 1 FROM mind_nodes WHERE id = NEW.id);
  INSERT OR IGNORE INTO mind_node_people (node_id, person_id, role, created_at)
  SELECT NEW.id, NEW.person_id, 'audience', NEW.created_at
  WHERE EXISTS (SELECT 1 FROM mind_nodes WHERE id = NEW.id AND legacy_ref = 'share_pool:' || NEW.id);
  INSERT OR IGNORE INTO mind_refs (node_id, ref_type, ref_id, created_at)
  SELECT NEW.id, 'url', NEW.url, NEW.created_at
  WHERE NEW.url IS NOT NULL AND EXISTS (SELECT 1 FROM mind_nodes WHERE id = NEW.id AND legacy_ref = 'share_pool:' || NEW.id);
  INSERT OR IGNORE INTO brain_migrated (node_id, legacy_table, legacy_id, migration, migrated_at)
  SELECT NEW.id, 'share_pool', NEW.id, 31, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE EXISTS (SELECT 1 FROM mind_nodes WHERE id = NEW.id AND legacy_ref = 'share_pool:' || NEW.id);
  INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json)
  SELECT n.created_at, CAST(strftime('%s', n.created_at) AS INTEGER) * 1000, n.id, 'created',
    json_object('type', 'deliverable', 'title', n.title, 'status', 'ready', 'score', NULL, 'from', 'legacy',
      'legacy', n.legacy_ref), NEW.run_id, n.visibility_json
  FROM mind_nodes n WHERE n.id = NEW.id AND n.legacy_ref = 'share_pool:' || NEW.id;
END;

CREATE TRIGGER mind_mirror_share_used AFTER UPDATE OF used_at ON share_pool
WHEN NEW.used_at IS NOT NULL AND OLD.used_at IS NULL
BEGIN
  INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json)
  SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), CAST(strftime('%s', 'now') AS INTEGER) * 1000, id, 'status',
    json_object('status', 'delivered', 'prev', json_object('status', status), 'from', 'legacy'), NULL, visibility_json
  FROM mind_nodes WHERE legacy_ref = 'share_pool:' || NEW.id AND status IN ('ready', 'offered');
  UPDATE mind_nodes SET status = 'delivered', phase = 'done', delivered_at = NEW.used_at,
    updated_at = NEW.used_at, last_touched_at = NEW.used_at
  WHERE legacy_ref = 'share_pool:' || NEW.id AND status IN ('ready', 'offered');
END;

CREATE TRIGGER mind_mirror_share_delete AFTER DELETE ON share_pool
BEGIN
  INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json)
  SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), CAST(strftime('%s', 'now') AS INTEGER) * 1000, id, 'status',
    json_object('status', 'expired', 'prev', json_object('status', status), 'from', 'legacy'), NULL, visibility_json
  FROM mind_nodes WHERE legacy_ref = 'share_pool:' || OLD.id AND status IN ('ready', 'offered');
  UPDATE mind_nodes SET status = 'expired', phase = 'closed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE legacy_ref = 'share_pool:' || OLD.id AND status IN ('ready', 'offered');
END;

-- A new person gets an anchor (public, holding only the person id).
CREATE TRIGGER mind_mirror_person_insert AFTER INSERT ON persons
BEGIN
  INSERT OR IGNORE INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
    person_id, run_id, created_at, updated_at, last_touched_at, phase, legacy_ref)
  VALUES ('person:' || NEW.id, 'person', NEW.id, '', 'known', NULL, '{}', '{"kind":"public"}', 'builtin',
    NEW.id, NULL, NEW.created_at, NEW.created_at, NEW.created_at, 'active', 'persons:' || NEW.id);
END;
