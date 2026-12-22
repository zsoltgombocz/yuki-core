import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createFakeClock, createIdGenerator, loadConfig, unwrap, type Config } from '@yuki/kernel';
import { createMemoryRepository, createTaint, migrate, openDatabase, PUBLIC } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { exportCommand } from '../src/export.js';

const root = resolve(import.meta.dirname, '../../..');

function config(): Config {
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  const dir = mkdtempSync(join(tmpdir(), 'yukictl-export-'));
  return { ...c, paths: { ...c.paths, data_dir: dir, workspace_dir: join(dir, 'ws') } };
}

describe('yukictl export', () => {
  it('writes the API document for today by default, 0600, and refuses bad ranges', async () => {
    const cfg = config();
    const clock = createFakeClock('2026-12-15T10:00:00Z');
    const db = openDatabase(join(cfg.paths.data_dir, 'yuki.db'));
    unwrap(migrate(db, { clock }));
    unwrap(
      createMemoryRepository(db, { clock, ids: createIdGenerator({ clock }) }).write(
        { kind: 'note', content: 'comets are weird' },
        createTaint(PUBLIC),
      ),
    );
    db.close();
    const out: string[] = [];
    const errors: string[] = [];
    const deps = {
      clock,
      cwd: cfg.paths.data_dir,
      out: (l: string) => out.push(l),
      err: (l: string) => errors.push(l),
    };
    expect(await exportCommand(cfg, { traces: false }, deps)).toBe(0);
    const file = join(cfg.paths.data_dir, 'yuki-export-2026-12-15_2026-12-15.json.gz');
    expect(out[0]).toContain(file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const doc = JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')) as {
      from: string;
      memories: { content: string }[];
      contractVersion: string;
    };
    expect(doc.from).toBe('2026-12-15');
    expect(doc.memories.map((m) => m.content)).toEqual(['comets are weird']);
    expect(doc.contractVersion).toBe('2.29.0');
    expect(
      await exportCommand(cfg, { from: '2026-12-15', to: '2026-12-01', traces: false }, deps),
    ).toBe(2);
    expect(errors[0]).toContain('to is before from');
  });
});
