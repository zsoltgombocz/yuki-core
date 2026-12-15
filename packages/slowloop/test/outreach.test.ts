import { describe, expect, it } from 'vitest';
import {
  outreachOptions,
  planOutreach,
  shareAllowed,
  type OutreachHistoryEntry,
} from '../src/index.js';

const CFG = { share_max_ratio: 0.25, share_window: 4 };
const h = (...kinds: OutreachHistoryEntry['kind'][]): OutreachHistoryEntry[] =>
  kinds.map((kind, i) => ({ kind, at: `2026-12-1${String(i)}T10:00:00Z` }));
const SHARE = { id: 'S1', item: 'an article about comets', why: 'they like space' };

describe('outreach kinds', () => {
  it('offers a follow-up on the newest open thread not followed up yet', () => {
    const threads = [
      { id: 'T2', text: 'newer' },
      { id: 'T1', text: 'older' },
    ];
    const done = [{ kind: 'follow_up' as const, at: 'x', ref: 'T2' }];
    expect(outreachOptions({ history: [], threads, config: CFG })).toMatchObject({
      kinds: ['follow_up', 'check_in', 'ask_opinion'],
      thread: { id: 'T2' },
      openThreads: 2,
    });
    expect(outreachOptions({ history: done, threads, config: CFG })).toMatchObject({
      thread: { id: 'T1' },
      openThreads: 1,
    });
    const all = [...done, { kind: 'follow_up' as const, at: 'y', ref: 'T1' }];
    const none = outreachOptions({ history: all, threads, config: CFG });
    expect(none.kinds).toEqual(['check_in', 'ask_opinion']);
    expect(none.thread).toBeUndefined();
  });

  it('never two shares in a row, and at most about one in four', () => {
    expect(shareAllowed([], CFG)).toBe(true);
    expect(shareAllowed(h('share'), CFG)).toBe(false);
    expect(shareAllowed(h('share', 'check_in'), CFG)).toBe(false);
    expect(shareAllowed(h('share', 'check_in', 'ask_opinion'), CFG)).toBe(false);
    expect(shareAllowed(h('share', 'check_in', 'ask_opinion', 'follow_up'), CFG)).toBe(true);
    // Choosing share every time: code keeps it at or under a quarter, never two in a row.
    const history: OutreachHistoryEntry[] = [];
    for (let i = 0; i < 40; i++) {
      const options = outreachOptions({ history, threads: [], share: SHARE, config: CFG });
      const { plan } = planOutreach('share', options);
      history.push({ kind: plan.kind, at: String(i) });
      if (i > 0)
        expect(!(history.at(-1)?.kind === 'share' && history.at(-2)?.kind === 'share')).toBe(true);
    }
    expect(history.filter((x) => x.kind === 'share').length).toBeLessThanOrEqual(10);
    expect(history.filter((x) => x.kind === 'share').length).toBeGreaterThan(0);
  });

  it('a kind the rules do not allow becomes a check-in, with the rule', () => {
    const options = outreachOptions({
      history: h('share'),
      threads: [],
      share: SHARE,
      config: CFG,
    });
    expect(options.kinds).toEqual(['check_in', 'ask_opinion']);
    expect(planOutreach('share', options)).toEqual({
      plan: { kind: 'check_in' },
      rule: 'share_rule',
    });
    expect(planOutreach('follow_up', options)).toEqual({
      plan: { kind: 'check_in' },
      rule: 'no_open_thread',
    });
    expect(planOutreach('ask_opinion', options)).toEqual({ plan: { kind: 'ask_opinion' } });
  });
});
