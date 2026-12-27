-- Everything with a lifecycle that lived in the old stores becomes a mind
-- node, one row for one row, keeping its id, its text and its visibility
-- label byte for byte. The old rows stay as they are (existing readers and
-- exports keep working); brain_migrated records where each node came from.
--
-- memories (live rows only: open or done):
--   promise     -> commitment  (open, waiting when it waits on someone; done
--                               within 3 days -> fulfilled, older -> closed)
--   thread      -> situation   (open -> ongoing, done -> ended; keeps ends_at)
--   person_fact -> fact        (current)
--   curiosity   -> curiosity   (about a person: needs_person, never researched
--                               on the web; done -> answered)
--   note, self  -> note        (self: data.about = 'self')
--   person_page -> impression  (current)
-- share_pool (unused, unexpired) -> deliverable (ready)
-- persons -> one anchor node each (public, holding only the person id)

CREATE TEMP TABLE mind_backfill AS
SELECT m.id AS id,
  CASE m.kind
    WHEN 'promise' THEN 'commitment'
    WHEN 'thread' THEN 'situation'
    WHEN 'person_fact' THEN 'fact'
    WHEN 'curiosity' THEN 'curiosity'
    WHEN 'person_page' THEN 'impression'
    ELSE 'note'
  END AS type,
  CASE m.kind
    WHEN 'promise' THEN
      CASE
        WHEN m.status = 'open' AND coalesce(ps.waiting_on_other, 0) = 1 THEN 'waiting'
        WHEN m.status = 'open' THEN 'open'
        WHEN m.updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 days') THEN 'fulfilled'
        ELSE 'closed'
      END
    WHEN 'thread' THEN CASE m.status WHEN 'open' THEN 'ongoing' ELSE 'ended' END
    WHEN 'person_fact' THEN 'current'
    WHEN 'person_page' THEN 'current'
    WHEN 'curiosity' THEN
      CASE
        WHEN m.status = 'done' THEN 'answered'
        WHEN m.person_id IS NULL THEN 'open'
        ELSE 'needs_person'
      END
    ELSE m.status
  END AS status,
  m.kind AS kind, m.person_id AS person_id, m.title AS title, m.content AS content,
  m.visibility_json AS visibility_json, m.created_at AS created_at, m.updated_at AS updated_at,
  m.ends_at AS ends_at, m.valid_until AS valid_until, ps.due_at AS due_at,
  m.source_refs_json AS source_refs_json
FROM memories m
LEFT JOIN promise_states ps ON ps.memory_id = m.id
WHERE m.kind IN ('promise', 'thread', 'person_fact', 'curiosity', 'note', 'self', 'person_page')
  AND m.status IN ('open', 'done')
  AND NOT EXISTS (SELECT 1 FROM mind_nodes n WHERE n.id = m.id);

INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
  person_id, run_id, created_at, updated_at, last_touched_at, phase, due_at, ends_at, ground_id, legacy_ref)
SELECT b.id, b.type, coalesce(nullif(b.title, ''), substr(b.content, 1, 120)), b.content, b.status, NULL,
  CASE
    WHEN b.kind = 'self' THEN json_object('from', 'migrated', 'about', 'self')
    WHEN b.valid_until IS NOT NULL THEN json_object('from', 'migrated', 'validUntil', b.valid_until)
    ELSE json_object('from', 'migrated')
  END,
  b.visibility_json, 'migrated', b.person_id, NULL, b.created_at, b.updated_at, b.updated_at,
  CASE b.status
    WHEN 'open' THEN 'active'
    WHEN 'ongoing' THEN 'active'
    WHEN 'current' THEN 'active'
    WHEN 'waiting' THEN 'waiting'
    WHEN 'needs_person' THEN 'waiting'
    WHEN 'closed' THEN 'closed'
    ELSE 'done'
  END,
  b.due_at, b.ends_at,
  CASE WHEN b.person_id IS NULL THEN NULL ELSE 'person:' || b.person_id END,
  'memories:' || b.id
FROM mind_backfill b;

INSERT INTO mind_node_people (node_id, person_id, role, created_at)
SELECT b.id, b.person_id, CASE b.type WHEN 'commitment' THEN 'owed_to' ELSE 'about' END, b.created_at
FROM mind_backfill b WHERE b.person_id IS NOT NULL;

INSERT OR IGNORE INTO mind_refs (node_id, ref_type, ref_id, created_at)
SELECT b.id, json_extract(r.value, '$.type'), json_extract(r.value, '$.id'), b.created_at
FROM mind_backfill b, json_each(b.source_refs_json) r
WHERE json_extract(r.value, '$.type') IS NOT NULL AND json_extract(r.value, '$.id') IS NOT NULL;

INSERT INTO brain_migrated (node_id, legacy_table, legacy_id, migration, migrated_at)
SELECT b.id, 'memories', b.id, 30, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM mind_backfill b;

-- Finished work kept for someone and not yet shared.
CREATE TEMP TABLE mind_backfill_share AS
SELECT s.* FROM share_pool s
WHERE s.used_at IS NULL AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  AND NOT EXISTS (SELECT 1 FROM mind_nodes n WHERE n.id = s.id);

INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
  person_id, run_id, created_at, updated_at, last_touched_at, phase, ground_id, legacy_ref)
SELECT s.id, 'deliverable', substr(s.item, 1, 120), s.item, 'ready', NULL,
  json_object('from', 'migrated', 'why', s.why, 'url', s.url, 'expiresAt', s.expires_at),
  s.visibility_json, 'migrated', s.person_id, s.run_id, s.created_at, s.created_at, s.created_at,
  'active', 'person:' || s.person_id, 'share_pool:' || s.id
FROM mind_backfill_share s;

INSERT INTO mind_node_people (node_id, person_id, role, created_at)
SELECT s.id, s.person_id, 'audience', s.created_at FROM mind_backfill_share s;

INSERT OR IGNORE INTO mind_refs (node_id, ref_type, ref_id, created_at)
SELECT s.id, 'url', s.url, s.created_at FROM mind_backfill_share s WHERE s.url IS NOT NULL;

INSERT INTO brain_migrated (node_id, legacy_table, legacy_id, migration, migrated_at)
SELECT s.id, 'share_pool', s.id, 30, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM mind_backfill_share s;

-- One anchor per known person: public, holding only the person id (no name,
-- nothing said), so links to a person never widen anything.
INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
  person_id, run_id, created_at, updated_at, last_touched_at, phase, legacy_ref)
SELECT 'person:' || p.id, 'person', p.id, '', 'known', NULL, '{}', '{"kind":"public"}', 'migrated',
  p.id, NULL, p.created_at, p.created_at, p.created_at, 'active', 'persons:' || p.id
FROM persons p
WHERE NOT EXISTS (SELECT 1 FROM mind_nodes n WHERE n.id = 'person:' || p.id);

INSERT OR IGNORE INTO brain_migrated (node_id, legacy_table, legacy_id, migration, migrated_at)
SELECT 'person:' || p.id, 'persons', p.id, 30, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM persons p;

-- Each migrated node about someone links to their anchor, with the node's own
-- label (the anchor is public, so the join is the node's label).
INSERT OR IGNORE INTO mind_edges (id, from_id, to_id, kind, uses, visibility_json, created_at, last_used_at)
SELECT 'mb_' || n.id, n.id, 'person:' || n.person_id, 'about_person', 0, n.visibility_json,
  n.created_at, n.created_at
FROM mind_nodes n
WHERE n.legacy_ref IS NOT NULL AND n.type != 'person' AND n.person_id IS NOT NULL
  AND n.id IN (SELECT node_id FROM brain_migrated WHERE migration = 30)
  AND EXISTS (SELECT 1 FROM mind_nodes a WHERE a.id = 'person:' || n.person_id);

INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json)
SELECT n.created_at, CAST(strftime('%s', n.created_at) AS INTEGER) * 1000, n.id, 'created',
  json_object('type', n.type, 'title', n.title, 'status', n.status, 'score', NULL,
    'from', 'migrated', 'legacy', n.legacy_ref),
  NULL, n.visibility_json
FROM mind_nodes n
WHERE n.id IN (SELECT node_id FROM brain_migrated WHERE migration = 30);

DROP TABLE mind_backfill;
DROP TABLE mind_backfill_share;
