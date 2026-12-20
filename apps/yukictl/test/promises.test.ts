import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeClock, createIdGenerator, loadConfig, unwrap, type Config } from '@yuki/kernel';
import {
  createJobRepository,
  createMemoryRepository,
  createNaploRepository,
  createPersonRepository,
  createPromiseStateRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { heartbeatsCommand, promiseCommand, promiseOutcomeSchema } from '../src/promises.js';

const root = resolve(import.meta.dirname, '../../..');

function setup() {
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  const dir = mkdtempSync(join(tmpdir(), 'yukictl-promise-'));
  const cfg: Config = { ...c, paths: { ...c.paths, data_dir: dir } };
  const clock = createFakeClock('2026-12-14T10:00:00.000Z');
  const db = openDatabase(join(dir, 'yuki.db'));
  unwrap(migrate(db, { clock }));
  const ids = createIdGenerator({ clock });
  const memories = createMemoryRepository(db, { clock, ids });
  createPersonRepository(db, { clock }).ensure('discord:1', 'Morgan');
  const morgan = privateTo('discord:1');
  const decree = unwrap(
    memories.write(
      { kind: 'promise', personId: 'discord:1', content: 'read the decree' },
      createTaint(morgan),
    ),
  ).id;
  clock.set('2026-12-20T10:00:00.000Z');
  const photos = unwrap(
    memories.write(
      { kind: 'promise', personId: 'discord:1', content: 'send the photos' },
      createTaint(morgan),
    ),
  ).id;
  createPromiseStateRepository(db, { clock }).update(photos, { waitingOnOther: true });
  const lines: string[] = [];
  const deps = { clock, out: (l: string) => lines.push(l) };
  return { cfg, db, memories, morgan, decree, photos, lines, deps, clock };
}

describe('yukictl promise', () => {
  it('lists open promises with their person, state and staleness', () => {
    const s = setup();
    expect(promiseCommand(s.cfg, 'list', undefined, { json: true }, s.deps)).toBe(0);
    const out = JSON.parse(s.lines[0] ?? '') as { items: Record<string, unknown>[] };
    expect(out.items).toMatchObject([
      { id: s.decree, person: { name: 'Morgan' }, status: 'open', stale: true },
      { id: s.photos, status: 'waiting_on_other', stale: false },
    ]);
    s.lines.length = 0;
    promiseCommand(s.cfg, 'list', undefined, { json: false }, s.deps);
    expect(s.lines.join('\n')).toContain('Morgan  [stale]\n    read the decree');
    expect(s.lines.join('\n')).toContain('[waiting on someone]');
  });

  it('closes one as done, drops (archives) another, and logs both; an unknown id fails', () => {
    const s = setup();
    expect(promiseCommand(s.cfg, 'drop', s.decree, { json: true }, s.deps)).toBe(0);
    expect(promiseOutcomeSchema.parse(JSON.parse(s.lines[0] ?? ''))).toEqual({
      ok: true,
      action: 'drop',
      id: s.decree,
    });
    expect(promiseCommand(s.cfg, 'done', s.photos, { json: false }, s.deps)).toBe(0);
    expect(s.memories.get(s.decree, s.morgan)?.status).toBe('archived');
    expect(s.memories.get(s.photos, s.morgan)?.status).toBe('done');
    expect(promiseCommand(s.cfg, 'done', s.photos, { json: true }, s.deps)).toBe(1);
    expect(JSON.parse(s.lines.at(-1) ?? '')).toMatchObject({ ok: false, code: 'unknown_promise' });
    const log = createNaploRepository(s.db, { clock: s.clock }).query({}, 10);
    expect(log.map((e) => e.type)).toEqual(['promise_closed', 'promise_closed']);
  });
});

describe('yukictl heartbeats', () => {
  it('reports the last day by kind and a dominant kind', () => {
    const s = setup();
    const at = (h: number) => new Date(s.clock.nowMs() - h * 3_600_000).toISOString();
    createJobRepository(s.db, { clock: s.clock }).saveState('heartbeat', {
      kinds_log: [1, 2, 3, 4, 5, 6].map((h) => ({ at: at(h), kind: 'promise', group: 'promise' })),
    });
    heartbeatsCommand(s.cfg, { json: true }, s.deps);
    expect(JSON.parse(s.lines[0] ?? '')).toMatchObject({
      total: 6,
      dominant: { kind: 'promise', percent: 100 },
    });
  });
});
