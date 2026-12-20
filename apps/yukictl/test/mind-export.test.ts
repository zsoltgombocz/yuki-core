import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createFakeClock, createIdGenerator, loadConfig, unwrap, type Config } from '@yuki/kernel';
import { createMindRepository, createTaint, migrate, openDatabase, PUBLIC } from '@yuki/memory';
import { buildMindExport } from '@yuki/observability';
import { describe, expect, it } from 'vitest';
import { queryContextFor } from '../src/export.js';
import { mindExportCommand } from '../src/mind-export.js';

const root = resolve(import.meta.dirname, '../../..');

function config(): Config {
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  const dir = mkdtempSync(join(tmpdir(), 'yukictl-mind-export-'));
  return { ...c, paths: { ...c.paths, data_dir: dir, workspace_dir: join(dir, 'ws') } };
}

describe('yukictl mind export', () => {
  it('writes the API document (gzip by default, JSON for .json), 0600, and refuses bad ranges', async () => {
    const cfg = config();
    const clock = createFakeClock('2026-12-14T10:00:00Z');
    const file = join(cfg.paths.data_dir, 'yuki.db');
    const db = openDatabase(file);
    unwrap(migrate(db, { clock }));
    const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
    const id = unwrap(
      mind.createNode(
        {
          type: 'curiosity',
          title: 'Why do comets glow?',
          status: 'open',
          score: 0.5,
          origin: 'own_thought',
        },
        createTaint(PUBLIC),
      ),
    ).id;
    clock.set('2026-12-15T09:00:00Z');
    unwrap(mind.updateNode(id, { score: 0.8 }, PUBLIC, createTaint(PUBLIC), { reason: 'thought' }));
    unwrap(mind.addThought({ text: 'comets again', nodeIds: [id] }, createTaint(PUBLIC)));
    clock.set('2026-12-15T10:00:00Z');
    const expected = JSON.parse(
      unwrap(
        buildMindExport(
          {
            query: queryContextFor(cfg, db, clock, () => false),
            innerLifeCapUsd: cfg.llm.budget.daily_usd * cfg.llm.budget.inner_life_share,
          },
          { from: '2026-12-15', to: '2026-12-15' },
          { maxDays: 31, maxBytes: 10_000_000 },
          clock.now(),
        ),
      ),
    ) as Record<string, unknown>;
    db.close();

    const out: string[] = [];
    const errors: string[] = [];
    const deps = {
      clock,
      cwd: cfg.paths.data_dir,
      out: (l: string) => out.push(l),
      err: (l: string) => errors.push(l),
    };
    expect(await mindExportCommand(cfg, {}, deps)).toBe(0);
    const gz = join(cfg.paths.data_dir, 'yuki-mind-2026-12-15_2026-12-15.json.gz');
    expect(out[0]).toContain(gz);
    expect(statSync(gz).mode & 0o777).toBe(0o600);
    const doc = JSON.parse(gunzipSync(readFileSync(gz)).toString('utf8')) as Record<
      string,
      unknown
    >;
    expect(doc.generatedAt).toBe('2026-12-15T10:00:00.000Z');
    expect({ ...doc, generatedAt: null }).toEqual({ ...expected, generatedAt: null });
    expect((doc.nodes as { scoreSeries: unknown[] }[])[0]?.scoreSeries).toEqual([
      { ts: '2026-12-14T23:00:00.000Z', score: 0.5 },
      { ts: '2026-12-15T09:00:00.000Z', score: 0.8 },
      { ts: '2026-12-15T10:00:00.000Z', score: 0.8 },
    ]);

    const json = join(cfg.paths.data_dir, 'mind.json');
    expect(
      await mindExportCommand(cfg, { from: '2026-12-15', to: '2026-12-15', out: json }, deps),
    ).toBe(0);
    const plain = JSON.parse(readFileSync(json, 'utf8')) as Record<string, unknown>;
    expect({ ...plain, generatedAt: null }).toEqual({ ...expected, generatedAt: null });

    expect(await mindExportCommand(cfg, { from: '2026-12-15', to: '2026-12-01' }, deps)).toBe(2);
    expect(errors[0]).toContain('to is before from');
  });
});
