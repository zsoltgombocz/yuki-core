import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configRequest, readConfigHistory, type ConfigSystem } from '../src/admin-config.js';

const EXAMPLE = readFileSync(join(import.meta.dirname, '../../../config/example.yaml'), 'utf8');
const NOW = Date.parse('2026-12-21T10:00:00Z');
const sha = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(health: (string | undefined)[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'yuki-config-'));
  dirs.push(dir);
  const file = join(dir, 'config.yaml');
  writeFileSync(file, EXAMPLE);
  const adminDir = join(dir, 'admin');
  const restarts: string[] = [];
  const sys: ConfigSystem = {
    file,
    ownConfig: () => undefined,
    ownForWeb: () => undefined,
    restart: () => {
      restarts.push(readFileSync(file, 'utf8'));
      return true;
    },
    healthy: () => Promise.resolve(health.shift()),
  };
  let n = 0;
  const run = (action: 'config_apply' | 'config_rollback', params: unknown) =>
    configRequest(action, params, {
      adminDir,
      nowMs: NOW + n++ * 1000,
      id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      sys,
    });
  const text = (): string => readFileSync(file, 'utf8');
  return { file, adminDir, restarts, run, text };
}

describe('config from the web', () => {
  it('a form edit changes only the touched keys; comments and key order survive; the old file is saved', async () => {
    const s = setup();
    const r = await s.run('config_apply', {
      base: sha(EXAMPLE),
      changes: [
        { path: ['mind', 'research', 'web_slots_per_day'], value: 6 },
        { path: ['slowloop', 'heartbeat', 'cron'], value: '13 9-21 * * *' },
      ],
      note: 'fewer web hours',
    });
    expect(r).toMatchObject({
      status: 'applied',
      code: 'ok',
      restarted: true,
      paths: ['mind.research.web_slots_per_day', 'slowloop.heartbeat.cron'],
    });
    const after = s.text();
    const changed = after.split('\n').filter((l, i) => l !== EXAMPLE.split('\n')[i]);
    expect(changed).toEqual(["    cron: '13 9-21 * * *'", '    web_slots_per_day: 6']);
    expect(after).toContain('# Web-using runs (research or roam) per day');
    expect(s.restarts).toHaveLength(1);
    const history = readConfigHistory(s.adminDir);
    expect(history.versions).toMatchObject([
      { id: r.historyId, action: 'config_apply', sha256: sha(EXAMPLE), note: 'fewer web hours' },
    ]);
    expect(
      readFileSync(join(s.adminDir, 'config-history', r.historyId ?? '', 'config.yaml'), 'utf8'),
    ).toBe(EXAMPLE);
  });

  it('refuses a stale base, an invalid value, a secret-looking value and a read-only key, each with its own code; nothing is installed', async () => {
    const s = setup();
    const base = sha(EXAMPLE);
    expect(
      await s.run('config_apply', {
        base: sha('other'),
        changes: [{ path: ['timezone'], value: 'UTC' }],
      }),
    ).toMatchObject({ status: 'refused', code: 'stale' });
    const invalid = await s.run('config_apply', {
      base,
      changes: [{ path: ['mind', 'research', 'itch_threshold'], value: 3 }],
    });
    expect(invalid).toMatchObject({ status: 'refused', code: 'invalid_config' });
    expect(invalid.problems?.[0]).toMatch(/^mind\.research\.itch_threshold: /);
    expect(
      await s.run('config_apply', {
        base,
        changes: [{ path: ['owner', 'display_name'], value: 'sk-ant-abcdefghijklmnopqrstuvwxyz' }],
      }),
    ).toMatchObject({ status: 'refused', code: 'secret_value', problems: ['owner.display_name'] });
    const locked = await s.run('config_apply', {
      base,
      changes: [{ path: ['tools', 'web_search', 'api_key_env'], value: 'OTHER_KEY' }],
    });
    expect(locked).toMatchObject({
      status: 'refused',
      code: 'read_only_key',
      problems: ['tools.web_search.api_key_env'],
    });
    expect(s.text()).toBe(EXAMPLE);
    expect(s.restarts).toHaveLength(0);
    expect(readConfigHistory(s.adminDir).versions).toEqual([]);
  });

  it('a config that loads but keeps the daemon down is rolled back and reported', async () => {
    const s = setup(['the daemon did not start within 60 s', undefined]);
    const r = await s.run('config_apply', {
      base: sha(EXAMPLE),
      changes: [{ path: ['mind', 'tick_minutes'], value: 30 }],
    });
    expect(r).toMatchObject({ status: 'failed', code: 'rolled_back', rolledBack: true });
    expect(r.message).toContain('the daemon did not start within 60 s');
    expect(s.text()).toBe(EXAMPLE);
    expect(s.restarts).toHaveLength(2);
  });

  it('a rollback restores a saved file through the same checks; a whole file in YAML works too', async () => {
    const s = setup();
    const edited = EXAMPLE.replace('    web_slots_per_day: 10', '    web_slots_per_day: 4');
    const a = await s.run('config_apply', { base: sha(EXAMPLE), yaml: edited });
    expect(a).toMatchObject({ status: 'applied', paths: ['mind.research.web_slots_per_day'] });
    expect(s.text()).toBe(edited);
    const back = await s.run('config_rollback', { historyId: a.historyId, base: sha(edited) });
    expect(back).toMatchObject({ status: 'applied', paths: ['mind.research.web_slots_per_day'] });
    expect(s.text()).toBe(EXAMPLE);
    expect(readConfigHistory(s.adminDir).versions.map((v) => v.action)).toEqual([
      'config_rollback',
      'config_apply',
    ]);
    expect(
      await s.run('config_rollback', { historyId: '20260101T000000Z-abcdef', base: sha(EXAMPLE) }),
    ).toMatchObject({ code: 'unknown_history' });
  });
});
