import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toError, zonedParts, type Clock, type Logger } from '@yuki/kernel';
import type { Db, JobRepository } from '@yuki/memory';
import { writeExport } from './export.js';
import type { Restic, ResticTarget } from './restic.js';
import { backupDatabase } from './sqlite-backup.js';

/** Activity log notices of the backup jobs (codes, ids and counts only). */
export type BackupNotice =
  | { type: 'backup'; target: string; snapshot: string; count: number }
  | { type: 'backup_local'; count: number }
  | { type: 'backup_failed'; target: string; code: string }
  | { type: 'backup_check'; target: string; outcome: 'ok' }
  | { type: 'backup_check_failed'; target: string; code: string }
  | { type: 'restore_test'; target: string; snapshot: string; outcome: 'ok' }
  | { type: 'restore_test_failed'; target: string; code: string }
  /** A step stopped from outside (a restart): not a failure; it runs again once by itself. */
  | { type: 'backup_interrupted'; target: string; step: BackupStepName };

/** State of the backup jobs in `jobs` (`backup`), read by `yukictl backup status`. */
export type BackupState = {
  lastRunAt?: string;
  local?: { path: string; exportFiles: number };
  targets: Record<
    string,
    { at: string; ok: boolean; snapshot?: string; files?: number; error?: string }
  >;
  checks: Record<string, { at: string; ok: boolean; error?: string }>;
  restoreTests: Record<string, { at: string; ok: boolean; snapshot?: string; error?: string }>;
  /**
   * The last failed step per target. A later success does not clear it, so a
   * failure followed by a good manual backup stays visible. Absent in state
   * written before it was kept.
   */
  problems?: Record<string, BackupProblem>;
  /**
   * A step a restart stopped, to run again once when it is due. Kept in the state, so a
   * restart before then still runs it.
   */
  retry?: { step: BackupStepName; dueAt: string };
};

/** The backup steps, as the state names them. */
export type BackupStepName = 'backup' | 'check' | 'restore_test';

/** How long after an interruption its step runs again. */
export const BACKUP_RETRY_MS = 10 * 60_000;
/** The file in the data directory that says a backup step is running (pid, step, start). */
export const BACKUP_LOCK_FILE = 'backup.lock';

/** One failed backup step of a target, kept after later successes. */
export type BackupProblem = {
  at: string;
  step: BackupStepName;
  /** The error code (`unreachable`, `not_initialized`, `restic_failed`, `integrity`, …). */
  code: string;
  /** The redacted error text. */
  message: string;
};

/** Job name and state key in `jobs`. */
export const BACKUP_JOB = 'backup';

/** Dependencies of {@link createBackupJobs}. */
export type BackupJobsDeps = {
  db: Db;
  dataDir: string;
  workspaceDir: string;
  /** The live persona files, exported with the backup. */
  personaDir?: string;
  /** The web platform's saved persona versions, exported when the web is on. */
  personaHistoryDir?: string;
  timezone: string;
  keepLocalDb: number;
  includeAttachments: boolean;
  targets: readonly ResticTarget[];
  readDataSubset: string;
  restic: Restic;
  /** `PRAGMA integrity_check` of a database file (`ok` when sound). */
  integrityCheck: (path: string) => string;
  jobs: Pick<JobRepository, 'get' | 'saveState'>;
  clock: Clock;
  logger: Logger;
  notify: (n: BackupNotice) => void;
  /** This process's id, written to the lock file (default `process.pid`). */
  pid?: number;
};

function countFiles(dir: string): number {
  let n = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    n += st.isDirectory() ? countFiles(p) : 1;
  }
  return n;
}

/** Find a path by name below `dir` (restic restores absolute paths below the target). */
function findBelow(
  dir: string,
  test: (name: string, isDir: boolean) => boolean,
): string | undefined {
  for (const name of readdirSync(dir).sort().reverse()) {
    const p = join(dir, name);
    const isDir = statSync(p).isDirectory();
    if (test(name, isDir)) return p;
    if (isDir) {
      const found = findBelow(p, test);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * The backup jobs: the daily backup (SQLite online backup with
 * retention, the deterministic export, `restic backup` of the export and the
 * day's DB copy to every target; a failing target raises an alert and the
 * others still run), the weekly `restic check` and the monthly restore test
 * (latest snapshot restored into a temporary directory, `PRAGMA
 * integrity_check` on the DB copy, export file count compared with the
 * count at backup time). `{data_dir}/traces` and `{data_dir}/logs` are never
 * given to restic: only the export directory and the DB copy are.
 */
export function createBackupJobs(deps: BackupJobsDeps): {
  backup: () => Promise<string>;
  check: () => Promise<string>;
  restoreTest: () => Promise<string>;
  /** Run a step a restart stopped, once it is due (the daemon asks every few minutes). */
  retryDue: () => Promise<string>;
  state: () => BackupState;
} {
  const state = (): BackupState => {
    const raw = deps.jobs.get(BACKUP_JOB)?.state as Partial<BackupState> | undefined;
    return { targets: {}, checks: {}, restoreTests: {}, ...raw };
  };
  const save = (s: BackupState): void => {
    deps.jobs.saveState(BACKUP_JOB, s);
  };
  const now = (): string => deps.clock.now().toISOString();
  /** Remember a failed step of a target (kept until the next failure replaces it). */
  const problem = (
    s: BackupState,
    target: string,
    step: BackupProblem['step'],
    code: string,
    message: string,
  ): void => {
    s.problems = { ...(s.problems ?? {}), [target]: { at: now(), step, code, message } };
  };
  /** Whether the running step is the retry of an interrupted one (a second stop is a failure). */
  let retrying = false;
  /**
   * A step stopped from outside: not the target's problem; it runs again once in
   * {@link BACKUP_RETRY_MS}. Returns false when this was already the retry (then it fails).
   */
  const interrupted = (s: BackupState, target: string, step: BackupStepName): boolean => {
    if (retrying) return false;
    s.retry = { step, dueAt: new Date(deps.clock.nowMs() + BACKUP_RETRY_MS).toISOString() };
    deps.logger.warn({ target, step }, 'backup step interrupted; it runs again in 10 minutes');
    deps.notify({ type: 'backup_interrupted', target, step });
    return true;
  };
  /** A step that finished without an interruption needs no retry any more. */
  const settled = (s: BackupState, step: BackupStepName): void => {
    if (s.retry?.step === step) delete s.retry;
  };

  const lockPath = join(deps.dataDir, BACKUP_LOCK_FILE);
  const pid = deps.pid ?? process.pid;
  /** Run a step with the lock file in place (an update waits for it), removed afterwards. */
  const locked = async (step: BackupStepName, run: () => Promise<string>): Promise<string> => {
    try {
      writeFileSync(lockPath, `${String(pid)}\n${step}\n${now()}\n`, { mode: 0o644 });
    } catch (e) {
      deps.logger.warn({ err: toError(e).message }, 'backup lock file not written');
    }
    try {
      return await run();
    } finally {
      try {
        if (readFileSync(lockPath, 'utf8').split('\n')[0] === String(pid)) rmSync(lockPath);
      } catch {
        // Gone already: nothing to remove.
      }
    }
  };

  const runBackup = async (): Promise<string> => {
    const p = zonedParts(deps.clock.now(), deps.timezone);
    const day = `${String(p.year)}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
    const local = await backupDatabase(deps.db, {
      dir: join(deps.dataDir, 'backups'),
      day,
      keep: deps.keepLocalDb,
    });
    const exportDir = join(deps.dataDir, 'export');
    const exp = writeExport(deps.db, {
      dir: exportDir,
      workspaceDir: deps.workspaceDir,
      ...(deps.personaDir !== undefined ? { personaDir: deps.personaDir } : {}),
      ...(deps.personaHistoryDir !== undefined
        ? { personaHistoryDir: deps.personaHistoryDir }
        : {}),
      includeAttachments: deps.includeAttachments,
    });
    const s = state();
    s.lastRunAt = now();
    s.local = { path: local.path, exportFiles: exp.files };
    deps.notify({ type: 'backup_local', count: exp.files });
    let failed = 0;
    let stopped = 0;
    for (const t of deps.targets) {
      const r = await deps.restic.backup(t, [exportDir, local.path], ['yuki', day]);
      if (r.ok) {
        s.targets[t.name] = { at: now(), ok: true, snapshot: r.value, files: exp.files };
        deps.notify({
          type: 'backup',
          target: t.name,
          snapshot: r.value.slice(0, 8),
          count: exp.files,
        });
      } else if (r.error.code === 'interrupted' && interrupted(s, t.name, 'backup')) {
        stopped++;
      } else {
        failed++;
        s.targets[t.name] = { at: now(), ok: false, error: r.error.message };
        problem(s, t.name, 'backup', r.error.code, r.error.message);
        deps.logger.warn(
          { target: t.name, code: r.error.code, error: r.error.message },
          'backup target failed',
        );
        deps.notify({ type: 'backup_failed', target: t.name, code: r.error.code });
      }
    }
    if (stopped === 0) settled(s, 'backup');
    save(s);
    if (deps.targets.length === 0) return 'local only';
    if (stopped > 0 && failed === 0) return 'interrupted';
    return failed === 0 ? 'ok' : failed === deps.targets.length ? 'failed' : 'partial';
  };

  const runCheck = async (): Promise<string> => {
    // Nothing to check is no passed check.
    if (deps.targets.length === 0) return 'no targets';
    const s = state();
    let failed = 0;
    let stopped = 0;
    for (const t of deps.targets) {
      const r = await deps.restic.check(t, deps.readDataSubset);
      if (!r.ok && r.error.code === 'interrupted' && interrupted(s, t.name, 'check')) {
        stopped++;
        continue;
      }
      s.checks[t.name] = r.ok
        ? { at: now(), ok: true }
        : { at: now(), ok: false, error: r.error.message };
      if (r.ok) deps.notify({ type: 'backup_check', target: t.name, outcome: 'ok' });
      else {
        failed++;
        problem(s, t.name, 'check', r.error.code, r.error.message);
        deps.notify({ type: 'backup_check_failed', target: t.name, code: r.error.code });
      }
    }
    if (stopped === 0) settled(s, 'check');
    save(s);
    if (stopped > 0 && failed === 0) return 'interrupted';
    return failed === 0 ? 'ok' : 'failed';
  };

  const runRestoreTest = async (): Promise<string> => {
    if (deps.targets.length === 0) return 'no targets';
    const s = state();
    let failed = 0;
    let stopped = 0;
    for (const t of deps.targets) {
      const fail = (code: string, message: string): void => {
        if (code === 'interrupted' && interrupted(s, t.name, 'restore_test')) {
          stopped++;
          return;
        }
        failed++;
        s.restoreTests[t.name] = { at: now(), ok: false, error: message };
        problem(s, t.name, 'restore_test', code, message);
        deps.notify({ type: 'restore_test_failed', target: t.name, code });
      };
      const snaps = await deps.restic.snapshots(t);
      if (!snaps.ok) {
        fail(snaps.error.code, snaps.error.message);
        continue;
      }
      const latest = snaps.value.at(-1);
      if (!latest) {
        fail('no_snapshot', 'the repository has no snapshot');
        continue;
      }
      const dir = mkdtempSync(join(deps.dataDir, 'restore-test-'));
      try {
        const r = await deps.restic.restore(t, latest.id, dir);
        if (!r.ok) {
          fail(r.error.code, r.error.message);
          continue;
        }
        const dbFile = findBelow(
          dir,
          (n, isDir) => !isDir && /^yuki-\d{4}-\d{2}-\d{2}\.db$/.test(n),
        );
        if (dbFile === undefined) {
          fail('no_db', 'the snapshot holds no database copy');
          continue;
        }
        const integrity = deps.integrityCheck(dbFile);
        if (integrity !== 'ok') {
          fail('integrity', `integrity_check: ${integrity.slice(0, 200)}`);
          continue;
        }
        const exportDir = findBelow(dir, (n, isDir) => isDir && n === 'export');
        const expected =
          s.targets[t.name]?.snapshot === latest.id ? s.targets[t.name]?.files : undefined;
        const files = exportDir !== undefined ? countFiles(exportDir) : 0;
        if (expected !== undefined && files !== expected) {
          fail('file_count', `export has ${String(files)} files, expected ${String(expected)}`);
          continue;
        }
        s.restoreTests[t.name] = { at: now(), ok: true, snapshot: latest.id };
        deps.notify({
          type: 'restore_test',
          target: t.name,
          snapshot: latest.id.slice(0, 8),
          outcome: 'ok',
        });
      } catch (e) {
        fail('restore_failed', toError(e).message);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    if (stopped === 0) settled(s, 'restore_test');
    save(s);
    if (stopped > 0 && failed === 0) return 'interrupted';
    return failed === 0 ? 'ok' : 'failed';
  };

  const steps: Record<BackupStepName, () => Promise<string>> = {
    backup: runBackup,
    check: runCheck,
    restore_test: runRestoreTest,
  };

  return {
    state,
    backup: () => locked('backup', runBackup),
    check: () => locked('check', runCheck),
    restoreTest: () => locked('restore_test', runRestoreTest),
    async retryDue() {
      const s = state();
      const due = s.retry;
      if (due === undefined) return 'nothing due';
      if (Date.parse(due.dueAt) > deps.clock.nowMs()) return 'not yet';
      delete s.retry;
      save(s);
      retrying = true;
      try {
        const outcome = await locked(due.step, steps[due.step]);
        return `${due.step} again: ${outcome}`;
      } finally {
        retrying = false;
      }
    },
  };
}
