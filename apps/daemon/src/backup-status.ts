import type { JobRepository } from '@yuki/memory';
import type { BackupStatus } from '@yuki/observability';
import { BACKUP_JOB, type BackupProblem, type BackupState } from '@yuki/slowloop';

const JOBS = ['backup', 'backup_check', 'restore_test'] as const;
const ERROR_CHARS = 300;

const clipText = (t: string): string =>
  t.length > ERROR_CHARS ? `${t.slice(0, ERROR_CHARS)}…` : t;

const clip = <T extends { error?: string }>(r: T | undefined): T | null =>
  r === undefined
    ? null
    : r.error !== undefined && r.error.length > ERROR_CHARS
      ? { ...r, error: `${r.error.slice(0, ERROR_CHARS)}…` }
      : r;

const problemOf = (p: BackupProblem | undefined): BackupStatus['targets'][number]['lastProblem'] =>
  p === undefined ? null : { ...p, message: clipText(p.message) };

/**
 * The backup state for `GET /api/v1/backup`, from the `jobs` table: the last
 * run, the local copy, the three scheduled jobs and, per configured restic
 * target (by name only: a repository address can name a host), the last
 * snapshot, check and restore test, and the last failed step (kept after a
 * later success). Errors are clipped.
 */
export function backupStatusOf(
  jobs: Pick<JobRepository, 'get'>,
  targets: readonly { name: string }[],
): BackupStatus {
  const raw = jobs.get(BACKUP_JOB)?.state as Partial<BackupState> | null | undefined;
  const s: BackupState = { targets: {}, checks: {}, restoreTests: {}, ...(raw ?? {}) };
  return {
    lastRunAt: s.lastRunAt ?? null,
    local: s.local ? { exportFiles: s.local.exportFiles } : null,
    jobs: JOBS.map((name) => {
      const r = jobs.get(name);
      return { name, lastRunAt: r?.lastRunAt ?? null, outcome: r?.lastOutcome ?? null };
    }),
    targets: targets.map((t) => ({
      name: t.name,
      backup: clip(s.targets[t.name]),
      check: clip(s.checks[t.name]),
      restoreTest: clip(s.restoreTests[t.name]),
      lastProblem: problemOf(s.problems?.[t.name]),
    })),
  };
}
