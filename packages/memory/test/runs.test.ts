import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import { createRunRepository, migrate, openDatabase } from '../src/index.js';

describe('runs', () => {
  it('after a restart, runs left without an end are marked interrupted, never left running', () => {
    const clock = createFakeClock('2026-12-20T17:40:00.000Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const runs = createRunRepository(db, { clock, ids: createIdGenerator({ clock }) });
    const done = runs.start({ kind: 'heartbeat', taint: { kind: 'public' } });
    runs.finish(done, 'replied');
    const left = runs.start({ kind: 'heartbeat', taint: { kind: 'public' } });
    clock.advance(60_000);
    expect(runs.interruptOpen()).toEqual([left]);
    const rows = db
      .prepare<[], { id: string; outcome: string; ended_at: string | null }>(
        'SELECT id, outcome, ended_at FROM runs ORDER BY started_at, rowid',
      )
      .all();
    expect(rows).toEqual([
      { id: done, outcome: 'replied', ended_at: '2026-12-20T17:40:00.000Z' },
      { id: left, outcome: 'interrupted', ended_at: '2026-12-20T17:41:00.000Z' },
    ]);
    expect(runs.interruptOpen()).toEqual([]);
  });
});
