import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { err, ok, type AppError, type Clock, type Result } from '@yuki/kernel';
import type { Db } from './db.js';
import { PREVIOUS_MIGRATION_CHECKSUMS } from './migration-checksums.js';

/** The repository's `migrations/` directory (works from `src/` and `dist/`). */
export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(
  new URL('../../../migrations', import.meta.url),
);

/** A migration file. */
export type Migration = { version: number; name: string; sql: string; checksum: string };

/** Why migrating failed. */
export type MigrationError = AppError<
  'migration_bad_name' | 'migration_changed' | 'migration_failed'
>;

/** First line of a migration that needs foreign keys off (table rebuilds). */
export const FOREIGN_KEYS_OFF = '-- yuki:foreign-keys-off';

const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;

/** Read numbered `NNNN_name.sql` files, sorted by version. */
export function readMigrations(dir: string): Result<Migration[], MigrationError> {
  const out: Migration[] = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.sql')) continue;
    const m = FILE_RE.exec(file);
    if (!m) return err({ code: 'migration_bad_name', message: `bad migration file name: ${file}` });
    const sql = readFileSync(join(dir, file), 'utf8');
    out.push({
      version: Number(m[1]),
      name: m[2] ?? file,
      sql,
      checksum: createHash('sha256').update(sql).digest('hex'),
    });
  }
  return ok(out);
}

/**
 * Apply pending migrations, each in its own transaction. Idempotent: applied
 * versions are skipped. A shipped migration whose content changed is an error
 * (never edit a shipped migration); a checksum listed in
 * {@link PREVIOUS_MIGRATION_CHECKSUMS} (same SQL, earlier comments) is accepted
 * and updated to the current one. Returns the versions applied.
 */
export function migrate(
  db: Db,
  deps: { clock: Clock; dir?: string },
): Result<number[], MigrationError> {
  const files = readMigrations(deps.dir ?? DEFAULT_MIGRATIONS_DIR);
  if (!files.ok) return files;

  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)`);
  const applied = new Map(
    db
      .prepare<[], { version: number; checksum: string }>(
        'SELECT version, checksum FROM schema_migrations',
      )
      .all()
      .map((r) => [r.version, r.checksum]),
  );

  const done: number[] = [];
  for (const m of files.value) {
    const existing = applied.get(m.version);
    if (existing !== undefined) {
      if (existing !== m.checksum) {
        // Same SQL, earlier comment text: record the current checksum and go on.
        if (PREVIOUS_MIGRATION_CHECKSUMS.get(m.version)?.includes(existing) === true) {
          db.prepare('UPDATE schema_migrations SET checksum = ? WHERE version = ?').run(
            m.checksum,
            m.version,
          );
          continue;
        }
        return err({
          code: 'migration_changed',
          message: `migration ${String(m.version)}_${m.name} was edited after it was applied`,
        });
      }
      continue;
    }
    // A migration that rebuilds a table starts with this marker: foreign keys are switched
    // off around its transaction (SQLite's table-rebuild procedure) and checked before commit.
    const fkOff = m.sql.startsWith(FOREIGN_KEYS_OFF);
    try {
      if (fkOff) db.pragma('foreign_keys = OFF');
      db.transaction(() => {
        db.exec(m.sql);
        if (fkOff) {
          const broken = db.pragma('foreign_key_check') as unknown[];
          if (broken.length > 0)
            throw new Error(`foreign key check failed: ${JSON.stringify(broken)}`);
        }
        db.prepare(
          'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
        ).run(m.version, m.name, m.checksum, deps.clock.now().toISOString());
      })();
    } catch (e) {
      return err({
        code: 'migration_failed',
        message: `migration ${String(m.version)}_${m.name} failed: ${e instanceof Error ? e.message : String(e)}`,
        cause: e,
      });
    } finally {
      if (fkOff) db.pragma('foreign_keys = ON');
    }
    done.push(m.version);
  }
  return ok(done);
}
