import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createFakeClock, loadConfig, unwrap, type Config } from '@yuki/kernel';
import { migrate, openDatabase } from '@yuki/memory';
import { analysisBundleSchema } from '@yuki/observability';
import { describe, expect, it } from 'vitest';
import { analysisExportCommand } from '../src/export-analysis.js';

const root = resolve(import.meta.dirname, '../../..');

function config(): Config {
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  const dir = mkdtempSync(join(tmpdir(), 'yukictl-analysis-'));
  return { ...c, paths: { ...c.paths, data_dir: dir, workspace_dir: join(dir, 'ws') } };
}

describe('yukictl export analysis', () => {
  it('writes the bundle for today, 0600, anonymized on request, and refuses bad ranges', async () => {
    const cfg = config();
    const clock = createFakeClock('2026-12-15T10:00:00Z');
    const db = openDatabase(join(cfg.paths.data_dir, 'yuki.db'));
    unwrap(migrate(db, { clock }));
    db.prepare(
      "INSERT INTO persons (id, display_name, created_at) VALUES ('discord:123456789012345678', 'Quillon', '2026-12-01T00:00:00Z')",
    ).run();
    db.prepare(
      "INSERT INTO sessions (id, channel, day, started_at) VALUES ('s1', 'discord:dm:123456789012345678', '2026-12-15', '2026-12-15T09:00:00Z')",
    ).run();
    db.prepare(
      `INSERT INTO messages (id, session_id, ts, role, person_id, channel, text, visibility_json)
       VALUES ('M1', 's1', '2026-12-15T09:00:00.000Z', 'user', 'discord:123456789012345678', 'discord:dm:123456789012345678', 'Quillon here', ?)`,
    ).run(JSON.stringify({ kind: 'private', audience: ['discord:123456789012345678'] }));
    db.close();
    const out: string[] = [];
    const errors: string[] = [];
    const deps = {
      clock,
      cwd: cfg.paths.data_dir,
      out: (l: string) => out.push(l),
      err: (l: string) => errors.push(l),
    };
    expect(await analysisExportCommand(cfg, { anonymize: false }, deps)).toBe(0);
    const file = join(cfg.paths.data_dir, 'yuki-analysis-2026-12-15_2026-12-15.json.gz');
    expect(out[0]).toContain(file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const doc = analysisBundleSchema.parse(
      JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')),
    );
    expect(doc.conversations[0]?.messages[0]?.text).toBe('Quillon here');
    expect(doc.settings['llm.budget.daily_usd']).toBe(cfg.llm.budget.daily_usd);
    const anonFile = join(cfg.paths.data_dir, 'a.json');
    // A file that already exists with wider permissions is narrowed too.
    writeFileSync(anonFile, 'old', { mode: 0o644 });
    expect(await analysisExportCommand(cfg, { anonymize: true, out: anonFile }, deps)).toBe(0);
    expect(statSync(anonFile).mode & 0o777).toBe(0o600);
    const anon = readFileSync(anonFile, 'utf8');
    expect(analysisBundleSchema.parse(JSON.parse(anon)).anonymized).toBe(true);
    expect(anon).not.toContain('Quillon');
    expect(anon).not.toContain('123456789012345678');
    expect(
      await analysisExportCommand(
        cfg,
        { from: '2026-12-15', to: '2026-12-01', anonymize: false },
        deps,
      ),
    ).toBe(2);
    expect(errors[0]).toContain('to is before from');
  });
});
