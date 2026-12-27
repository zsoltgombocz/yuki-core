-- A mirrored entry whose new label shares nobody with its node's label used to
-- write a private label with an empty audience (invalid: reading the node
-- failed). The node now keeps its previous label and its text in that case
-- (the new text must not reach the old audience), and the event `label_kept`
-- records it. Everything else is as in 0031.

DROP TRIGGER mind_mirror_memory_update;

-- Repair labels an earlier update already emptied: narrowed to nobody, so the
-- safest readable label is the entry's own current label joined with nothing
-- wider: take the memory row's label (it never was wider than the node's).
UPDATE mind_nodes SET visibility_json = (
    SELECT m.visibility_json FROM memories m WHERE 'memories:' || m.id = mind_nodes.legacy_ref)
  WHERE json_extract(visibility_json, '$.kind') = 'private'
    AND json_array_length(visibility_json, '$.audience') = 0
    AND legacy_ref LIKE 'memories:%'
    AND EXISTS (SELECT 1 FROM memories m WHERE 'memories:' || m.id = mind_nodes.legacy_ref);

CREATE TRIGGER mind_mirror_memory_update AFTER UPDATE ON memories
WHEN NEW.kind IN ('promise', 'thread', 'person_fact', 'curiosity', 'note', 'self', 'person_page') AND NEW.status != 'deleted'
BEGIN
  INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json)
  SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), CAST(strftime('%s', 'now') AS INTEGER) * 1000, id, 'mirrored',
    json_object('legacyStatus', NEW.status, 'prev', json_object('legacyStatus', OLD.status)), NULL, visibility_json
  FROM mind_nodes WHERE legacy_ref = 'memories:' || NEW.id AND OLD.status != NEW.status;
  INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json)
  SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), CAST(strftime('%s', 'now') AS INTEGER) * 1000, id, 'label_kept',
    json_object('reason', 'empty_intersection', 'from', 'legacy'), NULL, visibility_json
  FROM mind_nodes
  WHERE legacy_ref = 'memories:' || NEW.id
    AND json_extract(visibility_json, '$.kind') = 'private'
    AND json_extract(NEW.visibility_json, '$.kind') = 'private'
    AND NOT EXISTS (
      SELECT 1 FROM json_each(mind_nodes.visibility_json, '$.audience') x
      WHERE x.value IN (SELECT y.value FROM json_each(NEW.visibility_json, '$.audience') y));
  UPDATE mind_nodes SET
    -- With labels that share nobody the node keeps its text too: the new text
    -- must not reach the node's audience.
    title = CASE WHEN json_extract(visibility_json, '$.kind') = 'private'
        AND json_extract(NEW.visibility_json, '$.kind') = 'private'
        AND NOT EXISTS (SELECT 1 FROM json_each(mind_nodes.visibility_json, '$.audience') x
          WHERE x.value IN (SELECT y.value FROM json_each(NEW.visibility_json, '$.audience') y))
      THEN title ELSE coalesce(nullif(NEW.title, ''), substr(NEW.content, 1, 120)) END,
    body = CASE WHEN json_extract(visibility_json, '$.kind') = 'private'
        AND json_extract(NEW.visibility_json, '$.kind') = 'private'
        AND NOT EXISTS (SELECT 1 FROM json_each(mind_nodes.visibility_json, '$.audience') x
          WHERE x.value IN (SELECT y.value FROM json_each(NEW.visibility_json, '$.audience') y))
      THEN body ELSE NEW.content END,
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
      -- Audiences that share nobody: keep the node's label (never an empty audience).
      WHEN NOT EXISTS (
        SELECT 1 FROM json_each(mind_nodes.visibility_json, '$.audience') x
        WHERE x.value IN (SELECT y.value FROM json_each(NEW.visibility_json, '$.audience') y))
        THEN visibility_json
      ELSE json_object('kind', 'private', 'audience', json((
        SELECT json_group_array(value) FROM (
          SELECT x.value AS value FROM json_each(mind_nodes.visibility_json, '$.audience') x
          WHERE x.value IN (SELECT y.value FROM json_each(NEW.visibility_json, '$.audience') y)
          ORDER BY x.value))))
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
