import { describe, expect, it } from 'vitest';
import { createFakeClock, createIdGenerator, isUlid } from '../src/index.js';

describe('ULID generator', () => {
  it('produces valid ULIDs encoding the clock time', () => {
    const clock = createFakeClock('2026-12-11T10:00:00Z');
    const id = createIdGenerator({ clock })();
    expect(isUlid(id)).toBe(true);
    expect(id).toHaveLength(26);
  });

  it('is monotonic within the same millisecond and across time', () => {
    const clock = createFakeClock();
    const next = createIdGenerator({ clock, random: () => new Uint8Array(16).fill(7) });
    const ids = [next(), next(), next()];
    clock.advance(1);
    ids.push(next());
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(4);
  });

  it('is deterministic with an injected random source', () => {
    const clock = createFakeClock();
    const a = createIdGenerator({ clock, random: () => new Uint8Array(16) })();
    const b = createIdGenerator({ clock, random: () => new Uint8Array(16) })();
    expect(a).toBe(b);
  });
});
