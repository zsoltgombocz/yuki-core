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
      27,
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
