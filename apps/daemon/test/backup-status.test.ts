import { createFakeClock, unwrap } from '@yuki/kernel';
import { createJobRepository, migrate, openDatabase } from '@yuki/memory';
import { backupStatusSchema } from '@yuki/observability';
import { describe, expect, it } from 'vitest';
import { backupStatusOf } from '../src/backup-status.js';

describe('backup status for the web', () => {
  it('reads the jobs table: last run, local copy, jobs, and per target by name; long errors clipped', () => {
    const clock = createFakeClock('2026-12-19T03:00:00Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const jobs = createJobRepository(db, { clock });
    const empty = backupStatusOf(jobs, [{ name: 'homelab' }]);
    expect(empty).toEqual({
      lastRunAt: null,
      local: null,
      jobs: [
        { name: 'backup', lastRunAt: null, outcome: null },
        { name: 'backup_check', lastRunAt: null, outcome: null },
        { name: 'restore_test', lastRunAt: null, outcome: null },
      ],
      targets: [
        { name: 'homelab', backup: null, check: null, restoreTest: null, lastProblem: null },
      ],
    });
    jobs.saveState('backup', {
      lastRunAt: '2026-12-19T03:00:00.000Z',
      local: { path: '/var/lib/yuki/backups/yuki-2026-12-19.db', exportFiles: 40 },
      targets: {
        homelab: { at: '2026-12-19T03:00:09.000Z', ok: true, snapshot: 'abc123', files: 40 },
        offsite: { at: '2026-12-19T03:00:20.000Z', ok: false, error: 'x'.repeat(500) },
      },
      checks: { homelab: { at: '2026-12-18T04:00:00.000Z', ok: true } },
      restoreTests: {},
      problems: {
        homelab: {
          at: '2026-12-18T22:00:00.000Z',
          step: 'backup',
          code: 'unreachable',
          message: `dial tcp 100.64.1.2:8000: i/o timeout ${'y'.repeat(400)}`,
        },
      },
    });
    const s = backupStatusOf(jobs, [{ name: 'homelab' }, { name: 'offsite' }]);
    expect(backupStatusSchema.parse(s)).toEqual(s);
    expect(s.local).toEqual({ exportFiles: 40 });
    expect(JSON.stringify(s)).not.toContain('/var/lib/yuki');
    expect(s.targets[0]?.backup).toMatchObject({ ok: true, snapshot: 'abc123' });
    expect(s.targets[0]?.check).toMatchObject({ ok: true });
    expect(s.targets[1]?.backup?.error).toHaveLength(301);
    // The earlier failure stays beside the later success, clipped like the errors.
    expect(s.targets[0]?.lastProblem).toMatchObject({
      at: '2026-12-18T22:00:00.000Z',
      step: 'backup',
      code: 'unreachable',
    });
    expect(s.targets[0]?.lastProblem?.message).toHaveLength(301);
    expect(s.targets[1]?.lastProblem).toBeNull();
  });
});
