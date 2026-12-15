import Database from 'better-sqlite3';

/** A synchronous SQLite connection (better-sqlite3). */
export type Db = Database.Database;

/**
 * Open the database with the pragmas Yuki needs: WAL journal,
 * foreign keys on, and a busy timeout so the backup job can read concurrently.
 * Pass `":memory:"` for tests (WAL does not apply there).
 */
export function openDatabase(path: string): Db {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  return db;
}

/**
 * `PRAGMA integrity_check` of a database file, opened read-only (the backup
 * restore test). Returns `ok` or the problems found; a file that
 * is not a database returns its error message.
 */
export function integrityCheck(path: string): string {
  let db: Db | undefined;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true });
    const rows = db.pragma('integrity_check') as { integrity_check: string }[];
    return rows.map((r) => r.integrity_check).join('; ') || 'no result';
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  } finally {
    db?.close();
  }
}

/**
 * Open a private copy of a database written by another, less trusted user
 * (the web platform's `requests.db`): read-only, `trusted_schema`
 * off so views and triggers cannot call functions, defensive mode (the
 * better-sqlite3 default), no extensions. Read only explicit columns of
 * tables checked in `sqlite_master`. Throws when it is not a database.
 */
export function openUntrustedCopy(path: string): Db {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  db.pragma('trusted_schema = OFF');
  db.pragma('query_only = ON');
  return db;
}
