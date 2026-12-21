import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeClock, createIdGenerator, loadConfig, unwrap, type Config } from '@yuki/kernel';
import { createJobRepository, createLlmCallRepository, migrate, openDatabase } from '@yuki/memory';
import { BACKUP_JOB } from '@yuki/slowloop';
import { describe, expect, it } from 'vitest';
import { statusCommand, type StatusReport } from '../src/status.js';

const root = resolve(import.meta.dirname, '../../..');

function setup() {
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  const dir = mkdtempSync(join(tmpdir(), 'yukictl-status-'));
  const cfg: Config = { ...c, paths: { ...c.paths, data_dir: dir } };
  const clock = createFakeClock('2026-12-21T20:00:00.000Z');
  const db = openDatabase(join(dir, 'yuki.db'));
  unwrap(migrate(db, { clock }));
  return { cfg, clock, db };
}

describe('yukictl status', () => {
  it('a fresh install: nothing spent, never backed up, the default mode', () => {
    const s = setup();
    s.db.close();
    const lines: string[] = [];
    expect(
      statusCommand(
        s.cfg,
        { json: false },
        {
          clock: s.clock,
          out: (l) => lines.push(l),
          version: '0.19.1',
          serviceState: () => 'active',
        },
      ),
    ).toBe(0);
    expect(lines[0]).toBe(
      `yuki-core 0.19.1 · service active · mode ${s.cfg.orchestrator.default_mode}`,
    );
    expect(lines[1]).toContain('spend today $0.00');
    expect(lines.join('\n')).toContain('last message to her never');
  });

  it('reports spend, mode and the last backup per target as JSON', () => {
    const s = setup();
    const jobs = createJobRepository(s.db, { clock: s.clock });
    jobs.saveState('orchestrator', { mode: 'quiet' });
    jobs.saveState(BACKUP_JOB, {
      lastRunAt: '2026-12-21T03:17:00.000Z',
      targets: { homelab: { at: '2026-12-21T03:17:00.000Z', ok: false, error: 'unreachable' } },
      checks: {},
      restoreTests: {},
    });
    createLlmCallRepository(s.db, {
      clock: s.clock,
      ids: createIdGenerator({ clock: s.clock }),
    }).record({
      runId: null,
      role: 'chat',
      model: 'm',
      purpose: 'reply',
      attempt: 1,
      inputTokens: 10,
      outputTokens: 5,
      cachedTokens: 0,
      costUsd: 0.25,
      latencyMs: 100,
      outcome: 'ok',
    });
    s.db.close();
    const cfg: Config = {
      ...s.cfg,
      slowloop: {
        ...s.cfg.slowloop,
        backup: {
          ...s.cfg.slowloop.backup,
          targets: [
            {
              name: 'homelab',
              repository: 'rest:http://backup.example:8000/yuki/',
              password_env: 'RESTIC_PASSWORD',
              credentials_env: 'RESTIC_REST_CREDENTIALS',
            },
          ],
        },
      },
    };
    const lines: string[] = [];
    statusCommand(
      cfg,
      { json: true },
      {
        clock: s.clock,
        out: (l) => lines.push(l),
        version: undefined,
        serviceState: () => undefined,
      },
    );
    const r = JSON.parse(lines[0] ?? '{}') as StatusReport;
    expect(r.mode).toBe('quiet');
    expect(r.service).toBeNull();
    expect(r.spend.today).toBeCloseTo(0.25);
    expect(r.backup.targets).toEqual([
      { name: 'homelab', ok: false, at: '2026-12-21T03:17:00.000Z', error: 'unreachable' },
    ]);
  });
});
