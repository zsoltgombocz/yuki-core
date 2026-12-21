import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createIdGenerator,
  createSystemClock,
  loadConfig,
  unwrap,
  type Config,
} from '@yuki/kernel';
import {
  createJobRepository,
  createMemoryRepository,
  createTaint,
  migrate,
  openDatabase,
  PUBLIC,
} from '@yuki/memory';
import type { Restic } from '@yuki/slowloop';
import { describe, expect, it } from 'vitest';
import { err, ok } from '@yuki/kernel';
import { backupPing, backupPurge, backupRun, backupStatus } from '../src/backup.js';

const root = resolve(import.meta.dirname, '../../..');

function config(): Config {
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  const dir = mkdtempSync(join(tmpdir(), 'yukictl-backup-'));
  return { ...c, paths: { ...c.paths, data_dir: dir, workspace_dir: join(dir, 'ws') } };
}

describe('yukictl backup', () => {
  it('run makes the local copy and export; status reports it; purge prints the homelab steps', async () => {
    const cfg = config();
    const clock = createSystemClock();
    const db = openDatabase(join(cfg.paths.data_dir, 'yuki.db'));
    unwrap(migrate(db, { clock }));
    const id = unwrap(
      createMemoryRepository(db, { clock, ids: createIdGenerator({ clock }) }).write(
        { kind: 'note', content: 'comets' },
        createTaint(PUBLIC),
      ),
    ).id;
    db.close();
    const lines: string[] = [];
    const out = (l: string) => lines.push(l);
    expect(await backupRun(cfg, {}, out)).toBe(0);
    expect(lines.at(-1)).toBe('backup: local only');
    expect(existsSync(join(cfg.paths.data_dir, 'export', 'memories', 'note.jsonl'))).toBe(true);
    lines.length = 0;
    expect(backupStatus(cfg, out)).toBe(0);
    expect(lines[0]).toMatch(/^last backup: \d{4}-/);
    expect(lines).toContain('no restic targets configured (local backup only)');
    lines.length = 0;
    expect(backupPurge(cfg, id, out)).toBe(0);
    expect(lines.join('\n')).toContain('restic -r <repository> rewrite --forget --exclude');
    expect(lines.join('\n')).toContain('memories/note.jsonl');
    expect(backupPurge(cfg, 'nope', () => undefined)).toBe(1);
  });

  it('status prints the last problem of a target, kept after a later success', () => {
    const base = config();
    const cfg: Config = {
      ...base,
      slowloop: {
        ...base.slowloop,
        backup: {
          ...base.slowloop.backup,
          targets: [{ name: 'homelab', repository: 'rest:http://a/', password_env: 'P' }],
        },
      },
    };
    const clock = createSystemClock();
    const db = openDatabase(join(cfg.paths.data_dir, 'yuki.db'));
    unwrap(migrate(db, { clock }));
    createJobRepository(db, { clock }).saveState('backup', {
      targets: { homelab: { at: '2026-12-19T05:00:00.000Z', ok: true, snapshot: 'abc' } },
      checks: {},
      restoreTests: {},
      problems: {
        homelab: {
          at: '2026-12-19T03:00:00.000Z',
          step: 'backup',
          code: 'unreachable',
          message: 'dial tcp: i/o timeout',
        },
      },
    });
    db.close();
    const lines: string[] = [];
    expect(backupStatus(cfg, (l) => lines.push(l))).toBe(0);
    expect(lines).toContain(
      '  last problem: 2026-12-19T03:00:00.000Z unreachable (backup): dial tcp: i/o timeout',
    );
  });

  it('ping reports each target: ok, or the code and reason; --json one line each', async () => {
    const base = config();
    const cfg: Config = {
      ...base,
      slowloop: {
        ...base.slowloop,
        backup: {
          ...base.slowloop.backup,
          targets: [
            { name: 'homelab', repository: 'rest:http://a/', password_env: 'P' },
            { name: 'offsite', repository: 'rest:http://b/', password_env: 'P' },
          ],
        },
      },
    };
    const restic = {
      ping: (t: { name: string }) =>
        Promise.resolve(
          t.name === 'homelab'
            ? ok(undefined)
            : err({ code: 'unreachable' as const, message: 'dial tcp: i/o timeout' }),
        ),
    } as unknown as Restic;
    const lines: string[] = [];
    expect(
      await backupPing(cfg, {}, undefined, (l) => lines.push(l), { json: false, restic }),
    ).toBe(1);
    expect(lines).toEqual(['homelab: ok', 'offsite: unreachable: dial tcp: i/o timeout']);
    lines.length = 0;
    expect(await backupPing(cfg, {}, 'homelab', (l) => lines.push(l), { json: true, restic })).toBe(
      0,
    );
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([{ target: 'homelab', ok: true }]);
    expect(await backupPing(cfg, {}, 'nope', () => undefined, { json: true, restic })).toBe(2);
  });
});
