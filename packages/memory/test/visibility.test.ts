import { describe, expect, it } from 'vitest';
import { PUBLIC, canSee, createTaint, joinTaint, privateTo } from '../src/index.js';

const A = 'discord:1';
const B = 'discord:2';
const C = 'discord:3';

describe('flow rule', () => {
  it.each([
    ['public item, public output', PUBLIC, PUBLIC, true],
    ['public item, DM', PUBLIC, privateTo(A), true],
    ['private item, public output', privateTo(A), PUBLIC, false],
    ['private item, its own DM', privateTo(A), privateTo(A), true],
    ['private item, other DM', privateTo(A), privateTo(B), false],
    ['group item, member DM', privateTo(A, B), privateTo(A), true],
    ['DM item, group output', privateTo(A), privateTo(A, B), false],
  ])('%s', (_name, item, audience, expected) => {
    expect(canSee(item, audience)).toBe(expected);
  });
});

describe('joinTaint', () => {
  it('public joined with anything is that thing', () => {
    expect(joinTaint(PUBLIC, PUBLIC)).toEqual({ ok: true, value: PUBLIC });
    expect(joinTaint(PUBLIC, privateTo(A))).toEqual({ ok: true, value: privateTo(A) });
    expect(joinTaint(privateTo(A), PUBLIC)).toEqual({ ok: true, value: privateTo(A) });
  });

  it('two private audiences join to their intersection', () => {
    expect(joinTaint(privateTo(A, B, C), privateTo(C, B))).toEqual({
      ok: true,
      value: privateTo(B, C),
    });
  });

  it('an empty intersection is an error', () => {
    const r = joinTaint(privateTo(A), privateTo(B));
    expect(r.ok ? '' : r.error.code).toBe('taint_empty_intersection');
  });

  it('a taint only gets stricter and stays poisoned after a failed join', () => {
    const t = createTaint(PUBLIC);
    t.join(PUBLIC);
    expect(t.current()).toEqual({ ok: true, value: PUBLIC });
    t.join(privateTo(A, B));
    t.join(PUBLIC);
    expect(t.current()).toEqual({ ok: true, value: privateTo(A, B) });
    expect(t.join(privateTo(C)).ok).toBe(false);
    expect(t.join(PUBLIC).ok).toBe(false);
    expect(t.current().ok).toBe(false);
  });
});
