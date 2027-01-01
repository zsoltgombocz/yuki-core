import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  createFakeClock,
  createIdGenerator,
  createNullLogger,
  err,
  ok,
  unwrap,
} from '@yuki/kernel';
import {
  createJobRepository,
  createMemoryRepository,
  createMessageRepository,
  createReminderRepository,
  createSessionRepository,
  createTaint,
  integrityCheck,
  migrate,
  openDatabase,
  privateTo,
  PUBLIC,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import {
  backupDatabase,
  createBackupJobs,
  resticErrorCode,
  writeExport,
  type BackupNotice,
  type Restic,
  type ResticTarget,
} from '../src/index.js';

const OWNER = 'discord:1';

/** Every file below `dir`, relative path → sha256. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(dir, p)] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

function allText(dir: string): string {
  return Object.keys(tree(dir))
    .map((f) => readFileSync(join(dir, f), 'utf8'))
    .join('\n');
}

function fixture() {
  const clock = createFakeClock('2026-11-30T10:00:00Z');
  const ids = createIdGenerator({ clock });
  const base = mkdtempSync(join(tmpdir(), 'backup-'));
  const dataDir = join(base, 'data');
  const ws = join(base, 'ws');
  mkdirSync(join(ws, 'notes'), { recursive: true });
  mkdirSync(join(ws, 'tools', 'hello'), { recursive: true });
  writeFileSync(join(ws, 'notes', 'comets.md'), '# comets\nweird\n');
  writeFileSync(join(ws, 'tools', 'hello', 'run.py'), 'print("hi")\n');
  mkdirSync(dataDir, { recursive: true });
  const db = openDatabase(join(dataDir, 'yuki.db'));
  unwrap(migrate(db, { clock }));
  const memories = createMemoryRepository(db, { clock, ids });
  const sessions = createSessionRepository(db, { clock, ids, timezone: 'Europe/Budapest' });
  const messages = createMessageRepository(db, { clock, ids });
  const reminders = createReminderRepository(db, { clock, ids });
  unwrap(memories.write({ kind: 'note', content: 'comets are weird' }, createTaint(PUBLIC)));
  unwrap(
    memories.write(
      { kind: 'person_fact', content: 'works at 7:30', personId: OWNER },
      createTaint(privateTo(OWNER)),
    ),
  );
  const gone = unwrap(
    memories.write({ kind: 'note', content: 'forgotten-content-xyz' }, createTaint(PUBLIC)),
  ).id;
  memories.softDelete(gone);
  const dm = 'discord:dm:1';
  messages.append({
    sessionId: sessions.current(dm).id,
    role: 'user',
    personId: OWNER,
    channel: dm,
    text: 'november message',
    visibility: privateTo(OWNER),
  });
  clock.set('2026-12-02T10:00:00Z');
  messages.append({
    sessionId: sessions.current(dm).id,
    role: 'yuki',
    channel: dm,
    text: 'december reply',
    visibility: privateTo(OWNER),
  });
  reminders.create({
    dueAt: new Date('2026-12-02T22:30:00Z'),
    note: 'bed',
    origin: 'requested',
    visibility: privateTo(OWNER),
  });
  // Things that must never be exported or backed up.
  mkdirSync(join(dataDir, 'traces', '2026-12-02'), { recursive: true });
  writeFileSync(join(dataDir, 'traces', '2026-12-02', 'R1.json.gz'), 'planted-trace-content');
  mkdirSync(join(dataDir, 'logs'), { recursive: true });
  writeFileSync(join(dataDir, 'logs', 'logs.db'), 'planted-log-content');
  mkdirSync(join(base, 'etc-yuki'), { recursive: true });
  writeFileSync(join(base, 'etc-yuki', 'env'), 'RESTIC_PASSWORD=planted-etc-secret\n');
  mkdirSync(join(base, 'home-yuki-sh'), { recursive: true });
  writeFileSync(join(base, 'home-yuki-sh', '.bash_history'), 'planted-home-content');
  return { clock, db, dataDir, ws, base, jobs: createJobRepository(db, { clock }) };
}

describe('backup export', () => {
  it('is deterministic, complete, and leaves out deleted memories, traces, logs, config and environment', () => {
    process.env.YUKI_PLANTED_SECRET = 'planted-env-secret';
    const f = fixture();
    const dir = join(f.dataDir, 'export');
    writeExport(f.db, { dir, workspaceDir: f.ws, includeAttachments: false });
    const first = tree(dir);
    writeExport(f.db, { dir, workspaceDir: f.ws, includeAttachments: false });
    expect(tree(dir)).toEqual(first);
    expect(Object.keys(first)).toEqual([
      'attachments.jsonl',
      'feedback.jsonl',
      'memories/note.jsonl',
      'memories/person_fact.jsonl',
      'messages/2026-11.jsonl',
      'messages/2026-12.jsonl',
      'reminders.jsonl',
      'workspace/notes/comets.md',
      'workspace/tools/hello/run.py',
    ]);
    const text = allText(dir);
    for (const planted of [
      'forgotten-content-xyz',
      'planted-trace-content',
      'planted-log-content',
      'planted-etc-secret',
      'planted-home-content',
      'planted-env-secret',
    ])
      expect(text, planted).not.toContain(planted);
    expect(text).toContain('comets are weird');
    delete process.env.YUKI_PLANTED_SECRET;
  });

  it('carries the live persona and the saved persona versions when given', () => {
    const f = fixture();
    const persona = join(f.base, 'persona');
    const history = join(f.base, 'admin', 'persona-history');
    mkdirSync(persona, { recursive: true });
    mkdirSync(join(history, '20261215T101500Z-abcdef'), { recursive: true });
    writeFileSync(join(persona, 'voice.md'), 'Short sentences.\n');
    writeFileSync(join(persona, 'appearance.md'), 'Silver hair.\n');
    writeFileSync(join(history, 'index.json'), '{"versions":[]}\n');
    writeFileSync(join(history, '20261215T101500Z-abcdef', 'voice.md'), 'Long sentences.\n');
    symlinkSync(join(f.base, 'home-yuki-sh', '.bash_history'), join(persona, 'planted.md'));
    const dir = join(f.dataDir, 'export');
    writeExport(f.db, {
      dir,
      workspaceDir: f.ws,
      personaDir: persona,
      personaHistoryDir: history,
      includeAttachments: false,
    });
    const files = Object.keys(tree(dir));
    expect(files).toEqual(
      expect.arrayContaining([
        'persona/voice.md',
        'persona/appearance.md',
        'persona-history/index.json',
        'persona-history/20261215T101500Z-abcdef/voice.md',
      ]),
    );
    // Symlinks are never followed.
    expect(files).not.toContain('persona/planted.md');
    expect(allText(dir)).not.toContain('planted-home-content');
  });
});

describe('local DB backups', () => {
  it('keep the newest 14 daily copies', async () => {
    const f = fixture();
    const dir = join(f.dataDir, 'backups');
    mkdirSync(dir, { recursive: true });
    for (let d = 1; d <= 20; d++)
      writeFileSync(join(dir, `yuki-2026-11-${String(d).padStart(2, '0')}.db`), 'old');
    const r = await backupDatabase(f.db, { dir, day: '2026-12-02', keep: 14 });
    const left = readdirSync(dir).sort();
    expect(left).toHaveLength(14);
    expect(left.at(-1)).toBe('yuki-2026-12-02.db');
    expect(left[0]).toBe('yuki-2026-11-08.db');
    expect(r.removed).toHaveLength(7);
    expect(integrityCheck(r.path)).toBe('ok');
  });
});

const T1: ResticTarget = { name: 'homelab', repository: 'rest:http://a/', password_env: 'P' };
const T2: ResticTarget = { name: 'second', repository: 'rest:http://b/', password_env: 'P' };

function fakeRestic(opts: { failBackup?: string; restoreFrom?: string } = {}) {
  const backups: { target: string; paths: readonly string[] }[] = [];
  const restic: Restic = {
    backup(t, paths) {
      backups.push({ target: t.name, paths });
      return Promise.resolve(
        t.name === opts.failBackup
          ? err({ code: 'restic_failed', message: 'connection refused' })
          : ok(`${t.name}0123456789abcdef`),
      );
    },
    snapshots: (t) =>
      Promise.resolve(ok([{ id: `${t.name}0123456789abcdef`, time: '2026-12-02T03:17:00Z' }])),
    check: () => Promise.resolve(ok(undefined)),
    restore(_t, _id, dir) {
      if (opts.restoreFrom !== undefined)
        cpSync(opts.restoreFrom, join(dir, 'restored'), { recursive: true });
      return Promise.resolve(ok(undefined));
    },
    ping: () => Promise.resolve(ok(undefined)),
    forget: () => Promise.resolve(err({ code: 'restic_failed', message: 'append-only' })),
    init: () => Promise.resolve(ok(undefined)),
  };
  return { restic, backups };
}

function jobsFor(f: ReturnType<typeof fixture>, restic: Restic, targets: ResticTarget[]) {
  const notices: BackupNotice[] = [];
  const jobs = createBackupJobs({
    db: f.db,
    dataDir: f.dataDir,
    workspaceDir: f.ws,
    timezone: 'Europe/Budapest',
    keepLocalDb: 14,
    includeAttachments: false,
    targets,
    readDataSubset: '5%',
    restic,
    integrityCheck,
    jobs: f.jobs,
    clock: f.clock,
    logger: createNullLogger(),
    notify: (n) => notices.push(n),
  });
  return { jobs, notices };
}

describe('backup job', () => {
  it('with two targets a failing one raises an alert while the other completes and reaches the activity log; only the export and the DB copy go to restic', async () => {
    const f = fixture();
    const { restic, backups } = fakeRestic({ failBackup: 'homelab' });
    const { jobs, notices } = jobsFor(f, restic, [T1, T2]);
    expect(await jobs.backup()).toBe('partial');
    expect(notices).toContainEqual({
      type: 'backup_failed',
      target: 'homelab',
      code: 'restic_failed',
    });
    expect(notices).toContainEqual({
      type: 'backup',
      target: 'second',
      snapshot: 'second01',
      count: 9,
    });
    for (const b of backups) {
      expect(b.paths).toEqual([
        join(f.dataDir, 'export'),
        join(f.dataDir, 'backups', 'yuki-2026-12-02.db'),
      ]);
      expect(b.paths.some((p) => p.includes('traces') || p.includes('logs'))).toBe(false);
    }
    const s = jobs.state();
    expect(s.targets.homelab).toMatchObject({ ok: false, error: 'connection refused' });
    expect(s.targets.second).toMatchObject({
      ok: true,
      snapshot: 'second0123456789abcdef',
      files: 9,
    });
  });

  it('keeps the last problem of a target after a later success', async () => {
    const f = fixture();
    const failing = fakeRestic({ failBackup: 'homelab' });
    const first = jobsFor(f, failing.restic, [T1, T2]);
    await first.jobs.backup();
    expect(first.jobs.state().problems).toEqual({
      homelab: {
        at: '2026-12-02T10:00:00.000Z',
        step: 'backup',
        code: 'restic_failed',
        message: 'connection refused',
      },
    });
    f.clock.advance(3_600_000);
    const again = jobsFor(f, fakeRestic().restic, [T1, T2]);
    expect(await again.jobs.backup()).toBe('ok');
    const s = again.jobs.state();
    expect(s.targets.homelab).toMatchObject({ ok: true });
    expect(s.problems?.homelab).toMatchObject({ step: 'backup', code: 'restic_failed' });
    expect(s.problems?.second).toBeUndefined();
    // A failed check replaces it.
    const checkFails = fakeRestic();
    checkFails.restic.check = () =>
      Promise.resolve(err({ code: 'unreachable', message: 'dial tcp: i/o timeout' }));
    const third = jobsFor(f, checkFails.restic, [T1]);
    expect(await third.jobs.check()).toBe('failed');
    expect(third.jobs.state().problems?.homelab).toEqual({
      at: '2026-12-02T11:00:00.000Z',
      step: 'check',
      code: 'unreachable',
      message: 'dial tcp: i/o timeout',
    });
  });

  it('the restore test passes on a sound copy and catches a corrupted fixture', async () => {
    const f = fixture();
    const good = fakeRestic();
    const { jobs } = jobsFor(f, good.restic, [T2]);
    await jobs.backup();
    // A restored tree like restic's: absolute paths below the target.
    const sound = mkdtempSync(join(tmpdir(), 'snap-'));
    cpSync(join(f.dataDir, 'export'), join(sound, 'data', 'export'), { recursive: true });
    cpSync(join(f.dataDir, 'backups'), join(sound, 'data', 'backups'), { recursive: true });
    const ok1 = jobsFor(f, fakeRestic({ restoreFrom: sound }).restic, [T2]);
    expect(await ok1.jobs.restoreTest()).toBe('ok');
    expect(ok1.notices).toContainEqual({
      type: 'restore_test',
      target: 'second',
      snapshot: 'second01',
      outcome: 'ok',
    });

    const corrupt = mkdtempSync(join(tmpdir(), 'snap-'));
    cpSync(join(f.dataDir, 'export'), join(corrupt, 'data', 'export'), { recursive: true });
    mkdirSync(join(corrupt, 'data', 'backups'), { recursive: true });
    writeFileSync(join(corrupt, 'data', 'backups', 'yuki-2026-12-02.db'), Buffer.alloc(8192, 7));
    const bad = jobsFor(f, fakeRestic({ restoreFrom: corrupt }).restic, [T2]);
    expect(await bad.jobs.restoreTest()).toBe('failed');
    expect(bad.notices).toContainEqual({
      type: 'restore_test_failed',
      target: 'second',
      code: 'integrity',
    });
    expect(existsSync(join(f.dataDir, 'restore-test-'))).toBe(false);
  });

  it('with no target, the check and the restore test say so instead of passing', async () => {
    const f = fixture();
    const { jobs, notices } = jobsFor(f, fakeRestic().restic, []);
    expect(await jobs.check()).toBe('no targets');
    expect(await jobs.restoreTest()).toBe('no targets');
    expect(notices).toEqual([]);
  });

  it('tells a repository it cannot reach from a missing one', () => {
    expect(
      resticErrorCode(
        'Fatal: unable to open config file: Head "http://100.64.1.2:8000/yuki/config": dial tcp 100.64.1.2:8000: connect: connection refused\nIs there a repository at the following location?',
      ),
    ).toBe('unreachable');
    expect(
      resticErrorCode(
        'Fatal: unable to open config file: <config/> does not exist\nIs there a repository at the following location?',
      ),
    ).toBe('not_initialized');
    expect(resticErrorCode('Fatal: wrong password or no key found')).toBe('restic_failed');
  });
});

describe('a backup step a restart stopped', () => {
  /** restic that is stopped from outside for the first `stops` calls of a kind, then works. */
  function stoppingRestic(stops: { backup?: number; check?: number; restore?: number }) {
    const left = {
      backup: stops.backup ?? 0,
      check: stops.check ?? 0,
      restore: stops.restore ?? 0,
    };
    const cut = err({
      code: 'interrupted' as const,
      message: 'restic was stopped before it finished (a restart?)',
    });
    const restic: Restic = {
      backup(t) {
        if (left.backup > 0) {
          left.backup--;
          return Promise.resolve(cut);
        }
        return Promise.resolve(ok(`${t.name}0123456789abcdef`));
      },
      snapshots: (t) =>
        Promise.resolve(ok([{ id: `${t.name}0123456789abcdef`, time: '2026-12-02T03:17:00Z' }])),
      check() {
        if (left.check > 0) {
          left.check--;
          return Promise.resolve(cut);
        }
        return Promise.resolve(ok(undefined));
      },
      restore() {
        if (left.restore > 0) {
          left.restore--;
          return Promise.resolve(cut);
        }
        return Promise.resolve(err({ code: 'restic_failed' as const, message: 'no data' }));
      },
      ping: () => Promise.resolve(ok(undefined)),
      forget: () => Promise.resolve(ok(undefined)),
      init: () => Promise.resolve(ok(undefined)),
    };
    return restic;
  }

  it('is not a failure: no problem, no failed step, and it runs again once ten minutes later', async () => {
    const f = fixture();
    const { jobs, notices } = jobsFor(f, stoppingRestic({ backup: 1 }), [T1]);
    expect(await jobs.backup()).toBe('interrupted');
    const s = jobs.state();
    expect(s.problems?.homelab).toBeUndefined();
    expect(s.targets.homelab).toBeUndefined();
    expect(s.retry).toEqual({
      step: 'backup',
      dueAt: new Date(f.clock.nowMs() + 10 * 60_000).toISOString(),
    });
    expect(notices).toContainEqual({
      type: 'backup_interrupted',
      target: 'homelab',
      step: 'backup',
    });
    expect(notices.some((n) => n.type === 'backup_failed')).toBe(false);
    // Not due yet, then due: it runs once and the retry is gone.
    expect(await jobs.retryDue()).toBe('not yet');
    f.clock.advance(10 * 60_000);
    expect(await jobs.retryDue()).toBe('backup again: ok');
    expect(jobs.state().retry).toBeUndefined();
    expect(jobs.state().targets.homelab).toMatchObject({ ok: true });
    expect(await jobs.retryDue()).toBe('nothing due');
  });

  it('keeps the retry in the job state, so a new process (after the restart) still runs it', async () => {
    const f = fixture();
    const first = jobsFor(f, stoppingRestic({ check: 1 }), [T1]);
    expect(await first.jobs.check()).toBe('interrupted');
    const second = jobsFor(f, stoppingRestic({}), [T1]);
    f.clock.advance(11 * 60_000);
    expect(await second.jobs.retryDue()).toBe('check again: ok');
    expect(second.jobs.state().checks.homelab).toMatchObject({ ok: true });
  });

  it('stopped again during its retry, it becomes a normal failure', async () => {
    const f = fixture();
    const { jobs, notices } = jobsFor(f, stoppingRestic({ restore: 2 }), [T1]);
    expect(await jobs.restoreTest()).toBe('interrupted');
    f.clock.advance(10 * 60_000);
    expect(await jobs.retryDue()).toBe('restore_test again: failed');
    const s = jobs.state();
    expect(s.problems?.homelab).toMatchObject({ step: 'restore_test', code: 'interrupted' });
    expect(s.restoreTests.homelab).toMatchObject({ ok: false });
    expect(notices).toContainEqual({
      type: 'restore_test_failed',
      target: 'homelab',
      code: 'interrupted',
    });
  });

  it('a later good run of the same step cancels the retry', async () => {
    const f = fixture();
    const { jobs } = jobsFor(f, stoppingRestic({ backup: 1 }), [T1]);
    expect(await jobs.backup()).toBe('interrupted');
    expect(await jobs.backup()).toBe('ok');
    expect(jobs.state().retry).toBeUndefined();
  });

  it('writes the lock file while a step runs and removes it afterwards; a lock of another process stays', async () => {
    const f = fixture();
    const lock = join(f.dataDir, 'backup.lock');
    let seen = '';
    const restic: Restic = {
      ...stoppingRestic({}),
      check() {
        seen = readFileSync(lock, 'utf8');
        return Promise.resolve(ok(undefined));
      },
    };
    const { jobs } = jobsFor(f, restic, [T1]);
    expect(await jobs.check()).toBe('ok');
    expect(seen.split('\n').slice(0, 2)).toEqual([String(process.pid), 'check']);
    expect(existsSync(lock)).toBe(false);
    // Another process took the lock meanwhile: this one does not remove it.
    const other: Restic = {
      ...stoppingRestic({}),
      check() {
        writeFileSync(lock, '999999\ncheck\n');
        return Promise.resolve(ok(undefined));
      },
    };
    expect(await jobsFor(f, other, [T1]).jobs.check()).toBe('ok');
    expect(readFileSync(lock, 'utf8')).toContain('999999');
  });
});
