import { createFakeClock, unwrap } from '@yuki/kernel';
import { migrate, openDatabase } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { queryCostsByModel, queryCostsByPurpose, type QueryContext } from '../src/index.js';

function setup() {
  const clock = createFakeClock('2026-12-31T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  let n = 0;
  const call = (
    model: string,
    purpose: string,
    o: { cost: number; ms: number; outcome?: string; innerLife?: boolean; at?: string },
  ): void => {
    const at = o.at ?? '2026-12-31T09:00:00.000Z';
    db.prepare(
      `INSERT INTO llm_calls (id, run_id, role, model, purpose, cost_usd, latency_ms, outcome, ts, ts_ms, inner_life)
       VALUES (?, NULL, 'chat', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `L${String(++n)}`,
      model,
      purpose,
      o.cost,
      o.ms,
      o.outcome ?? 'ok',
      at,
      Date.parse(at),
      o.innerLife === true ? 1 : 0,
    );
  };
  call('fake/big', 'reply', { cost: 0.01, ms: 900 });
  call('fake/big', 'reply', { cost: 0.01, ms: 1100 });
  call('fake/big', 'reply', { cost: 0.01, ms: 5000, outcome: 'error' });
  call('fake/small', 'mind_step', { cost: 0.002, ms: 300, innerLife: true });
  call('fake/small', 'segment_summary', { cost: 0.001, ms: 200 });
  // Before the range: not counted.
  call('fake/big', 'research', { cost: 1, ms: 1, at: '2026-11-01T00:00:00.000Z' });
  const ctx = { db, timezone: 'Europe/Budapest' } as unknown as QueryContext;
  return { ctx };
}

describe('the cost breakdown', () => {
  it('sums the range per model with failures and the median answer time of good calls', () => {
    const s = setup();
    expect(queryCostsByModel(s.ctx, { since: '2026-12-01T00:00:00.000Z' })).toEqual([
      { model: 'fake/big', calls: 3, failedCalls: 1, costUsd: 0.03, medianMs: 900 },
      { model: 'fake/small', calls: 2, failedCalls: 0, costUsd: 0.003, medianMs: 200 },
    ]);
  });

  it('sums the range per recorded purpose with the origin it counts under', () => {
    const s = setup();
    expect(queryCostsByPurpose(s.ctx, { since: '2026-12-01T00:00:00.000Z' })).toEqual([
      { purpose: 'reply', origin: 'chat', calls: 3, failedCalls: 1, costUsd: 0.03 },
      { purpose: 'mind_step', origin: 'inner_life', calls: 1, failedCalls: 0, costUsd: 0.002 },
      { purpose: 'segment_summary', origin: 'upkeep', calls: 1, failedCalls: 0, costUsd: 0.001 },
    ]);
    expect(
      queryCostsByPurpose(s.ctx, {
        since: '2026-11-01T00:00:00.000Z',
        until: '2026-12-01T00:00:00.000Z',
      }),
    ).toEqual([{ purpose: 'research', origin: 'chat', calls: 1, failedCalls: 0, costUsd: 1 }]);
  });
});
