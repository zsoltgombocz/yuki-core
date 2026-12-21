import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeClock, createIdGenerator, loadConfig, unwrap, type Config } from '@yuki/kernel';
import { createMindRepository, createTaint, migrate, openDatabase, PUBLIC } from '@yuki/memory';
import type { Analysis } from '@yuki/observability';
import { describe, expect, it } from 'vitest';
import { analyzeCommand } from '../src/analyze.js';

const root = resolve(import.meta.dirname, '../../..');

function config(): Config {
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  const dir = mkdtempSync(join(tmpdir(), 'yukictl-analyze-'));
  return { ...c, paths: { ...c.paths, data_dir: dir, workspace_dir: join(dir, 'ws') } };
}

describe('yukictl analyze', () => {
  it('prints warnings first then the days; --json prints the API document; refuses bad ranges', () => {
    const cfg = config();
    const clock = createFakeClock('2026-12-14T10:00:00Z');
    const db = openDatabase(join(cfg.paths.data_dir, 'yuki.db'));
    unwrap(migrate(db, { clock }));
    const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
    for (const [ts, text] of [
      ['2026-12-15T09:00:00Z', 'comets glow tails dust ice'],
      ['2026-12-15T09:30:00Z', 'comets glow tails dust again'],
      ['2026-12-15T10:00:00Z', 'comets glow tails dust tonight'],
      ['2026-12-15T10:30:00Z', 'comets glow tails dust forever'],
    ] as const) {
      clock.set(ts);
      unwrap(mind.addThought({ text, nodeIds: [], facing: 'outward' }, createTaint(PUBLIC)));
    }
    db.close();
    clock.set('2026-12-17T10:00:00Z');

    const out: string[] = [];
    const errors: string[] = [];
    const deps = { clock, out: (l: string) => out.push(l), err: (l: string) => errors.push(l) };
    expect(analyzeCommand(cfg, { from: '2026-12-15', to: '2026-12-16', json: false }, deps)).toBe(
      0,
    );
    expect(out[0]).toBe(`Analysis 2026-12-15 – 2026-12-16 (${cfg.timezone})`);
    const warnings = out.indexOf('Warnings (2):');
    expect(warnings).toBe(2);
    expect(out[warnings + 1]).toContain('3 thoughts in a row repeated recent ones');
    expect(out[warnings + 2]).toContain('No thought at all on 1 day');
    expect(out.findIndex((l) => l.startsWith('2026-12-15'))).toBeGreaterThan(warnings);
    expect(out.some((l) => l.startsWith('Repetition: 3 of 4 thoughts'))).toBe(true);

    out.length = 0;
    expect(analyzeCommand(cfg, { json: true }, deps)).toBe(0);
    const doc = JSON.parse(out.join('\n')) as Analysis;
    expect(doc.from).toBe('2026-12-11');
    expect(doc.to).toBe('2026-12-17');
    expect(doc.days).toHaveLength(7);

    expect(analyzeCommand(cfg, { from: '2026-10-01', to: '2026-12-16', json: false }, deps)).toBe(
      2,
    );
    expect(errors[0]).toContain('at most 31');
  });
});
