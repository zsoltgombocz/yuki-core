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
import { createMemoryRepository, createTaint, migrate, openDatabase, PUBLIC } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { backupPurge, backupRun, backupStatus } from '../src/backup.js';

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
});
