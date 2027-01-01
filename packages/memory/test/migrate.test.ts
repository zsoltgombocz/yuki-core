import { appendFileSync, copyFileSync, cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeClock, unwrap } from '@yuki/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_MIGRATIONS_DIR, migrate, openDatabase, readMigrations } from '../src/index.js';
import { PREVIOUS_MIGRATION_CHECKSUMS } from '../src/migration-checksums.js';

const clock = createFakeClock();
const dirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'yuki-mem-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('migrations', () => {
  it('run from empty, create every table, and are idempotent', () => {
    const db = openDatabase(':memory:');
    const first = unwrap(migrate(db, { clock }));
    expect(first).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26,
      27, 28, 29, 30, 31, 32, 33, 34, 40, 50, 51, 52, 53, 54, 55, 56, 57, 58,
    ]);
    expect(unwrap(migrate(db, { clock }))).toEqual([]);
    const tables = db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type IN ('table') ORDER BY name",
      )
      .all()
      .map((r) => r.name);
    for (const t of [
      'persons',
      'person_ids',
      'events',
      'sessions',
      'messages',
      'memories',
      'memory_revisions',
      'memories_fts',
      'runs',
      'llm_calls',
      'tool_calls',
      'feedback',
      'jobs',
      'attachments',
      'reminders',
      'activity_log_outbox',
      'activity_log_delivery',
      'run_attachments',
      'merge_proposals',
      'proposals',
      'mind_exposure',
      'mind_vectors',
      'influence_labels',
      'content_versions',
      'content_approvals',
      'content_plans',
      'content_images',
      'api_calls',
      'x_posts',
      'x_cursors',
      'content_metrics',
      'content_publications',
      'mind_steps',
      'music_plays',
      'music_sparks',
      'talk_applicants',
      'talk_invites',
      'music_state',
    ]) {
      expect(tables).toContain(t);
    }
  });

  it('0012 renames the activity log tables to activity_log_* and keeps their data and cursor', () => {
    const dir = tempDir();
    const all = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => f.endsWith('.sql'));
    for (const f of all.filter((f) => f < '0012'))
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock, dir }));
    db.prepare(
      "INSERT INTO naplo_entries (ts, ts_ms, category, type, text) VALUES ('2026-12-13T10:00:00Z', 1, 'memory', 'proposal', 'kept')",
    ).run();
    db.prepare(
      "INSERT INTO naplo_delivery (target, last_id) VALUES ('naplo', 1), ('alerts', 0)",
    ).run();
    for (const f of all.filter((f) => f >= '0012'))
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
    unwrap(migrate(db, { clock, dir }));
    expect(db.prepare<[], { text: string }>('SELECT text FROM activity_log_entries').all()).toEqual(
      [{ text: 'kept' }],
    );
    expect(
      db
        .prepare<[], { target: string; last_id: number }>(
          'SELECT target, last_id FROM activity_log_delivery ORDER BY target',
        )
        .all(),
    ).toEqual([
      { target: 'activity_log', last_id: 1 },
      { target: 'alerts', last_id: 0 },
    ]);
    const names = db
      .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE name LIKE 'naplo%'")
      .all();
    expect(names).toEqual([]);
  });

  it('0033 maps every node to its text index row; 0034 sets phases as the code does', () => {
    const dir = tempDir();
    const all = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => f.endsWith('.sql'));
    for (const f of all.filter((f) => f < '0033'))
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock, dir }));
    const insert = db.prepare(
      `INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
         person_id, run_id, created_at, updated_at, last_touched_at, phase)
       VALUES (?, ?, ?, '', ?, NULL, '{}', '{"kind":"public"}', 'reading', NULL, NULL, 't', 't', 't', ?)`,
    );
    insert.run('c1', 'curiosity', 'why comets glow', 'answered', 'closed');
    insert.run('a1', 'ask', 'which camera', 'answered', 'closed');
    insert.run('e1', 'episode', 'hello there', 'recorded', 'active');
    insert.run('n1', 'note', 'a note', 'done', 'closed');
    for (const f of all.filter((f) => f >= '0033'))
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
    unwrap(migrate(db, { clock, dir }));
    expect(
      db
        .prepare<[], { id: string; phase: string }>('SELECT id, phase FROM mind_nodes ORDER BY id')
        .all(),
    ).toEqual([
      { id: 'a1', phase: 'done' },
      { id: 'c1', phase: 'done' },
      { id: 'e1', phase: 'done' },
      { id: 'n1', phase: 'closed' },
    ]);
    const mapped = db
      .prepare<[], { node_id: string; title: string }>(
        `SELECT m.node_id, f.title FROM mind_nodes_fts_map m
         JOIN mind_nodes_fts f ON f.rowid = m.fts_rowid ORDER BY m.node_id`,
      )
      .all();
    expect(mapped.map((r) => r.node_id)).toEqual(['a1', 'c1', 'e1', 'n1']);
    expect(mapped.find((r) => r.node_id === 'c1')?.title).toBe('why comets glow');
  });

  it('turn on WAL and foreign keys', () => {
    const db = openDatabase(join(tempDir(), 'yuki.db'));
    unwrap(migrate(db, { clock }));
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(() =>
      db.prepare("INSERT INTO person_ids (platform_id, person_id) VALUES ('x:1', 'nobody')").run(),
    ).toThrow(/FOREIGN KEY/);
  });

  it('refuse a shipped migration that was edited', () => {
    const dir = tempDir();
    cpSync(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock, dir }));
    appendFileSync(join(dir, '0001_initial.sql'), '\n-- sneaky edit\n');
    const r = migrate(db, { clock, dir });
    expect(r.ok ? '' : r.error.code).toBe('migration_changed');
  });

  it('start a database migrated before the comments of the migrations were reworded', () => {
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    // What a database migrated by release 0.3.x holds: the checksums of the earlier text.
    const setChecksum = db.prepare('UPDATE schema_migrations SET checksum = ? WHERE version = ?');
    for (const [version, [earlier]] of PREVIOUS_MIGRATION_CHECKSUMS)
      setChecksum.run(earlier, version);
    expect(unwrap(migrate(db, { clock }))).toEqual([]);
    const current = new Map(
      unwrap(readMigrations(DEFAULT_MIGRATIONS_DIR)).map((m) => [m.version, m.checksum]),
    );
    const stored = db
      .prepare<[], { version: number; checksum: string }>(
        'SELECT version, checksum FROM schema_migrations',
      )
      .all();
    for (const r of stored) expect(r.checksum).toBe(current.get(r.version));
  });
});

describe('migration 0018', () => {
  it('moves earlier backup failures from the alerts to the backup lines; other alerts stay', () => {
    const dir = tempDir();
    for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR))
      if (f < '0018') copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock, dir }));
    const add = db.prepare(
      "INSERT INTO activity_log_entries (ts, ts_ms, category, type, text) VALUES ('2026-12-21T03:17:31.000Z', 0, ?, ?, 'x')",
    );
    add.run('alert', 'backup_failed');
    add.run('alert', 'restore_test_failed');
    add.run('alert', 'run_failed');
    unwrap(migrate(db, { clock }));
    const rows = db
      .prepare<[], { category: string; type: string }>(
        'SELECT category, type FROM activity_log_entries ORDER BY id',
      )
      .all();
    expect(rows).toEqual([
      { category: 'backup', type: 'backup_failed' },
      { category: 'backup', type: 'restore_test_failed' },
      { category: 'alert', type: 'run_failed' },
    ]);
  });
});

describe('migration 0028', () => {
  const T = '2026-12-20T10:00:00.000Z';
  const pub = '{"kind":"public"}';
  const before = () => {
    const dir = tempDir();
    for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR))
      if (f < '0028') copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock, dir }));
    const node = db.prepare(
      `INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
         person_id, run_id, created_at, updated_at, last_touched_at)
       VALUES (?, ?, ?, '', ?, 0.5, ?, ?, 'own_thought', NULL, 'RUN1', ?, ?, ?)`,
    );
    const video = (status: string) =>
      JSON.stringify({
        goal: 'g',
        notes: [],
        video: { status, pitch: `pitch ${status}`, proposedAt: T },
      });
    node.run('C1', 'curiosity', 'Why tides?', 'open', '{"question":"q"}', pub, T, T, T);
    node.run(
      'O1',
      'opinion',
      'Tea',
      'active',
      '{}',
      '{"kind":"private","audience":["discord:1"]}',
      T,
      T,
      T,
    );
    node.run('P1', 'project', 'Proposed', 'active', video('proposed'), pub, T, T, T);
    node.run('P2', 'project', 'Deferred', 'active', video('deferred'), pub, T, T, T);
    node.run('P3', 'project', 'Declined', 'active', video('declined'), pub, T, T, T);
    node.run('P4', 'project', 'Accepted', 'active', video('accepted'), pub, T, T, T);
    node.run(
      'P5',
      'project',
      'Private',
      'active',
      video('proposed'),
      '{"kind":"private","audience":["discord:1"]}',
      T,
      T,
      T,
    );
    const edge = db.prepare(
      `INSERT INTO mind_edges (id, from_id, to_id, kind, uses, visibility_json, created_at, last_used_at)
       VALUES (?, ?, ?, ?, 2, ?, ?, ?)`,
    );
    edge.run('E1', 'C1', 'P1', 'related_to', pub, T, T);
    edge.run('E2', 'O1', 'C1', 'revised_by', pub, T, T);
    db.prepare(
      `INSERT INTO productions (id, project_id, title, pitch, state, created_at, updated_at)
       VALUES ('PR1', 'P4', 'Accepted video', 'pitch accepted', 'script_review', ?, ?)`,
    ).run(T, T);
    db.prepare(
      `INSERT INTO productions (id, project_id, title, pitch, state, created_at, updated_at)
       VALUES ('PR2', 'P9', 'Owner video', 'pitch owner', 'producing', ?, ?)`,
    ).run(T, T);
    return db;
  };
  type Row = Record<string, unknown>;
  const all = (db: ReturnType<typeof openDatabase>, sql: string): Row[] =>
    db.prepare<[], Row>(sql).all();

  it('keeps every node and edge unchanged and drops the type and kind lists', () => {
    const db = before();
    const nodes = all(db, 'SELECT * FROM mind_nodes ORDER BY id');
    const edges = all(db, 'SELECT * FROM mind_edges ORDER BY id');
    unwrap(migrate(db, { clock }));
    // Later migrations add columns: compare the columns that existed then.
    const cols = Object.keys(nodes[0] ?? {}).join(', ');
    const kept = all(
      db,
      `SELECT ${cols} FROM mind_nodes WHERE type NOT IN ('content', 'person') ORDER BY id`,
    );
    expect(kept).toEqual(nodes);
    expect(all(db, "SELECT * FROM mind_edges WHERE id NOT LIKE 'ce_%' ORDER BY id")).toEqual(edges);
    // The type and kind lists are the code's now: the table takes any text.
    const ddl = all(db, "SELECT sql FROM sqlite_master WHERE name IN ('mind_nodes', 'mind_edges')");
    expect(JSON.stringify(ddl)).not.toContain('CHECK');
    const indexes = all(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name LIKE 'mind_%'",
    ).map((r) => r.name);
    expect(indexes).toEqual(
      expect.arrayContaining(['mind_nodes_type', 'mind_nodes_type_updated', 'mind_edges_to']),
    );
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('turns open video ideas into idea items with their link, and each production into one item', () => {
    const db = before();
    unwrap(migrate(db, { clock }));
    const items = all(
      db,
      "SELECT id, title, body, status, origin, visibility_json, data_json FROM mind_nodes WHERE type = 'content' ORDER BY id",
    );
    expect(items.map((r) => [r.id, r.status])).toEqual([
      ['ci_P1', 'idea'],
      ['ci_P2', 'deferred'],
      ['cp_PR1', 'review'],
      ['cp_PR2', 'approved'],
    ]);
    const p1 = items[0] ?? {};
    expect(p1).toMatchObject({
      title: 'Proposed',
      body: 'pitch proposed',
      origin: 'migrated',
      visibility_json: pub,
    });
    expect(JSON.parse(String(p1.data_json))).toEqual({
      kind: 'short_video',
      platforms: [],
      source: { type: 'migrated', ref: 'P1' },
      currentVersion: 0,
      attentionAt: null,
      notifiedAt: null,
    });
    expect(JSON.parse(String(items[2]?.data_json))).toMatchObject({ productionId: 'PR1' });
    // Declined, accepted (it has a production) and private ideas are not ideas of the hub.
    const links = all(
      db,
      "SELECT from_id, to_id, kind FROM mind_edges WHERE id LIKE 'ce_%' ORDER BY from_id",
    );
    expect(links).toEqual([
      { from_id: 'ci_P1', to_id: 'P1', kind: 'spawned_from' },
      { from_id: 'ci_P2', to_id: 'P2', kind: 'spawned_from' },
      { from_id: 'cp_PR1', to_id: 'P4', kind: 'spawned_from' },
    ]);
    const created = all(
      db,
      "SELECT node_id FROM mind_events WHERE type = 'created' AND node_id LIKE 'c%_%' ORDER BY node_id",
    ).map((r) => r.node_id);
    expect(created).toEqual(['ci_P1', 'ci_P2', 'cp_PR1', 'cp_PR2']);
  });
});
