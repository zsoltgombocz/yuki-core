import { join } from 'node:path';
import { createNullLogger, createSystemClock, type Config } from '@yuki/kernel';
import { activityLogEntryOf } from '@yuki/activity-log';
import {
  createJobRepository,
  createNaploRepository,
  integrityCheck,
  openDatabase,
} from '@yuki/memory';
import { BACKUP_JOB, createBackupJobs, createRestic, type BackupState } from '@yuki/slowloop';

/** `yukictl backup status`: last run, snapshot ids, check and restore-test results per target. */
export function backupStatus(config: Config, out: (l: string) => void): number {
  const db = openDatabase(join(config.paths.data_dir, 'yuki.db'));
  try {
    const jobs = createJobRepository(db, { clock: createSystemClock() });
    const raw = jobs.get(BACKUP_JOB)?.state as Partial<BackupState> | undefined;
    const s: BackupState = { targets: {}, checks: {}, restoreTests: {}, ...raw };
    out(
      `last backup: ${s.lastRunAt ?? 'never'}${s.local ? ` (local copy ${s.local.path}, export ${String(s.local.exportFiles)} files)` : ''}`,
    );
    for (const name of ['backup', 'backup_check', 'restore_test']) {
      const r = jobs.get(name);
      out(`job ${name}: ${r?.lastRunAt ?? 'never'} ${r?.lastOutcome ?? ''}`.trimEnd());
    }
    const targets = config.slowloop.backup.targets;
    if (targets.length === 0) out('no restic targets configured (local backup only)');
    for (const t of targets) {
      const b = s.targets[t.name];
      const c = s.checks[t.name];
      const r = s.restoreTests[t.name];
      out(`target ${t.name} (${t.repository}):`);
      out(
        `  backup: ${b ? `${b.at} ${b.ok ? `ok, snapshot ${b.snapshot ?? '?'}` : `FAILED: ${b.error ?? ''}`}` : 'never'}`,
      );
      out(`  check: ${c ? `${c.at} ${c.ok ? 'ok' : `FAILED: ${c.error ?? ''}`}` : 'never'}`);
      out(
        `  restore test: ${r ? `${r.at} ${r.ok ? `ok (snapshot ${r.snapshot ?? '?'})` : `FAILED: ${r.error ?? ''}`}` : 'never'}`,
      );
    }
    return 0;
  } finally {
    db.close();
  }
}

/**
 * `yukictl backup run | check | restore-test`: the daily backup, the
 * repository check or the restore test now, in this process, with the same
 * activity log lines as the scheduled job.
 */
export async function backupRun(
  config: Config,
  env: NodeJS.ProcessEnv,
  out: (l: string) => void,
  step: 'run' | 'check' | 'restore-test' = 'run',
): Promise<number> {
  const clock = createSystemClock();
  const db = openDatabase(join(config.paths.data_dir, 'yuki.db'));
  try {
    const naplo = createNaploRepository(db, { clock });
    const b = config.slowloop.backup;
    const jobs = createBackupJobs({
      db,
      dataDir: config.paths.data_dir,
      workspaceDir: config.paths.workspace_dir,
      personaDir: config.paths.persona_dir,
      ...(config.web.enabled
        ? { personaHistoryDir: join(config.web.admin_dir, 'persona-history') }
        : {}),
      timezone: config.timezone,
      keepLocalDb: b.keep_local_db,
      includeAttachments: b.include_attachments,
      targets: b.targets,
      readDataSubset: b.check.read_data_subset,
      restic: createRestic({ cacheDir: join(config.paths.data_dir, 'restic-cache'), env, clock }),
      integrityCheck,
      jobs: createJobRepository(db, { clock }),
      clock,
      logger: createNullLogger(),
      notify: (n) => {
        // The activity log gets the same lines as for a scheduled backup (codes and counts only).
        naplo.append(activityLogEntryOf(n, {}));
        out(
          n.type === 'backup'
            ? `  ${n.target}: snapshot ${n.snapshot}`
            : n.type === 'backup_failed' ||
                n.type === 'backup_check_failed' ||
                n.type === 'restore_test_failed'
              ? `  ${n.target}: FAILED (${n.code})`
              : n.type === 'backup_local'
                ? `  local: DB copy and export (${String(n.count)} files)`
                : n.type === 'backup_check'
                  ? `  ${n.target}: repository check ok`
                  : `  ${n.target}: restore test ok (snapshot ${n.snapshot})`,
        );
      },
    });
    const outcome =
      step === 'check'
        ? await jobs.check()
        : step === 'restore-test'
          ? await jobs.restoreTest()
          : await jobs.backup();
    out(`${step === 'run' ? 'backup' : step}: ${outcome}`);
    return outcome === 'failed' ? 1 : 0;
  } finally {
    db.close();
  }
}

/**
 * `yukictl backup purge <memory_id>`: snapshots on the homelab are
 * append-only, so a purge is run there by the owner with `restic rewrite`.
 * This prints what to exclude and the commands (README.md, Backups).
 */
export function backupPurge(
  config: Config,
  id: string | undefined,
  out: (l: string) => void,
): number {
  if (id === undefined) {
    out('usage: yukictl backup purge <memory_id>');
    return 2;
  }
  const db = openDatabase(join(config.paths.data_dir, 'yuki.db'));
  try {
    const row = db
      .prepare<[string], { kind: string; status: string }>(
        'SELECT kind, status FROM memories WHERE id = ?',
      )
      .get(id);
    if (!row) {
      out(`no memory ${id}`);
      return 1;
    }
    const exportFile = join(config.paths.data_dir, 'export', 'memories', `${row.kind}.jsonl`);
    const dbCopies = join(config.paths.data_dir, 'backups', 'yuki-*.db');
    out(`memory ${id} (${row.kind}, ${row.status}).`);
    if (row.status !== 'deleted')
      out('First forget it here (`!forget` in the DM) so new backups no longer contain it.');
    out('Older snapshots still hold it in:');
    out(`  ${exportFile}`);
    out(`  ${dbCopies}`);
    out('On the homelab (the daemon cannot delete snapshots), for every repository:');
    out(
      `  restic -r <repository> rewrite --forget --exclude '${exportFile}' --exclude '${dbCopies}'`,
    );
    out('  restic -r <repository> prune');
    out('This drops those files from every snapshot (other entries of the same kind too; the next');
    out('backup restores the current state). See README.md, "Purging a memory from backups".');
    return 0;
  } finally {
    db.close();
  }
}
