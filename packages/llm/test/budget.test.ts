import { describe, expect, it } from 'vitest';
import { ask, setupLlm } from './helpers.js';

const chat = { role: 'chat', purpose: 'reply', origin: 'chat' } as const;
const slow = { role: 'background', purpose: 'heartbeat', origin: 'slow_loop' } as const;
const ownerDm = { role: 'chat', purpose: 'reply', origin: 'owner_dm' } as const;

describe('budget guard', () => {
  it('stops the inner life at its share of the day, while replies go on', async () => {
    const { spend, llm, notices, budget, rows } = setupLlm();
    const tick = { role: 'utility', purpose: 'mind_tick', origin: 'mind' } as const;
    spend(0.2, true);
    expect((await llm.complete(ask, tick)).ok).toBe(true);
    // The tick itself is recorded as inner life; the share of a $1 day is $0.30.
    expect(budget.status().innerLife).toMatchObject({ capUsd: 0.3 });
    spend(0.1, true);
    const refused = await llm.complete(ask, tick);
    expect(refused.ok ? '' : refused.error.code).toBe('budget_exceeded');
    const heartbeat = await llm.complete(ask, slow);
    expect(heartbeat.ok).toBe(false);
    expect((await llm.complete(ask, chat)).ok).toBe(true);
    expect(notices.filter((n) => n.type === 'budget_denied')).toEqual([
      expect.objectContaining({ reason: 'inner_life_budget', origin: 'mind' }),
    ]);
    expect(rows().length).toBeGreaterThan(0);
  });

  it('is ok below the soft limit', () => {
    const { budget, spend } = setupLlm();
    spend(0.5);
    expect(budget.status()).toMatchObject({ level: 'ok', slowLoop: 'normal', spentUsd: 0.5 });
  });

  it('posts one activity log notice per day at the soft limit and throttles the slow loop', async () => {
    const { budget, spend, llm, notices, clock } = setupLlm();
    spend(0.85);
    await llm.complete(ask, chat);
    await llm.complete(ask, chat);
    expect(budget.status()).toMatchObject({ level: 'soft', slowLoop: 'throttled' });
    expect(notices.filter((n) => n.type === 'budget_soft')).toHaveLength(1);
    clock.set('2026-12-12T09:00:00Z'); // next local day: spend resets
    spend(0.9);
    await llm.complete(ask, chat);
    expect(notices.filter((n) => n.type === 'budget_soft')).toHaveLength(2);
  });

  it('downgrade: chat uses the background model, slow loop pauses', async () => {
    const { spend, llm, fake, notices, budget } = setupLlm({ onExceeded: 'downgrade' });
    spend(1.2);
    const r = await llm.complete(ask, chat);
    expect(r.ok && r.value.model).toBe('anthropic/haiku');
    expect(fake.lastRequest()?.reasoning).toBe('none');
    const s = await llm.complete(ask, slow);
    expect(s.ok ? '' : s.error.code).toBe('budget_exceeded');
    expect(budget.status().slowLoop).toBe('paused');
    expect(notices.filter((n) => n.type === 'budget_exceeded')).toHaveLength(1);
  });

  it('pause_slow_loop: chat keeps its model, slow loop pauses', async () => {
    const { spend, llm } = setupLlm({ onExceeded: 'pause_slow_loop' });
    spend(1.2);
    const r = await llm.complete(ask, chat);
    expect(r.ok && r.value.model).toBe('anthropic/sonnet');
    const s = await llm.complete(ask, slow);
    expect(s.ok ? '' : s.error.code).toBe('budget_exceeded');
  });

  it('stop: nothing runs except owner DMs on the utility model, until local midnight', async () => {
    const { spend, llm, fake, clock } = setupLlm({ onExceeded: 'stop' });
    spend(1.2);
    for (const opts of [
      chat,
      slow,
      { role: 'utility', purpose: 'x', origin: 'utility' } as const,
    ]) {
      const r = await llm.complete(ask, opts);
      expect(r.ok ? '' : r.error.code).toBe('budget_exceeded');
    }
    expect(fake.requests).toHaveLength(0);
    const owner = await llm.complete(ask, ownerDm);
    expect(owner.ok && owner.value.model).toBe('deepseek/flash');
    clock.set('2026-12-11T23:00:00Z'); // local midnight
    const after = await llm.complete(ask, chat);
    expect(after.ok && after.value.model).toBe('anthropic/sonnet');
  });

  it('counts spend per local day, not per UTC day', () => {
    const { budget, spend, clock } = setupLlm();
    clock.set('2026-12-11T22:30:00Z'); // 23:30 local
    spend(0.9);
    expect(budget.status().level).toBe('soft');
    clock.set('2026-12-11T23:00:01Z'); // 00:00:01 local next day
    expect(budget.status().level).toBe('ok');
  });
});
