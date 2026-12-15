import { describe, expect, it, vi } from 'vitest';
import { createFakeClock, createSystemClock } from '../src/index.js';

describe('FakeClock', () => {
  it('starts at the given instant and only moves when advanced', () => {
    const clock = createFakeClock('2026-12-11T10:00:00Z');
    expect(clock.now().toISOString()).toBe('2026-12-11T10:00:00.000Z');
    clock.advance(1500);
    expect(clock.nowMs()).toBe(Date.parse('2026-12-11T10:00:01.500Z'));
  });

  it('fires scheduled callbacks in due order, ties in scheduling order', () => {
    const clock = createFakeClock();
    const fired: string[] = [];
    clock.setTimeout(() => fired.push('b'), 200);
    clock.setTimeout(() => fired.push('a'), 100);
    clock.setTimeout(() => fired.push('c'), 200);
    clock.advance(150);
    expect(fired).toEqual(['a']);
    clock.advance(50);
    expect(fired).toEqual(['a', 'b', 'c']);
  });

  it('sees the due time inside callbacks and fires callbacks scheduled during advance', () => {
    const clock = createFakeClock('2026-12-11T10:00:00Z');
    const seen: number[] = [];
    clock.setTimeout(() => {
      seen.push(clock.nowMs());
      clock.setTimeout(() => seen.push(clock.nowMs()), 100);
    }, 100);
    clock.advance(1000);
    const t0 = Date.parse('2026-12-11T10:00:00Z');
    expect(seen).toEqual([t0 + 100, t0 + 200]);
    expect(clock.nowMs()).toBe(t0 + 1000);
  });

  it('cancels callbacks', () => {
    const clock = createFakeClock();
    const cb = vi.fn();
    const h = clock.setTimeout(cb, 10);
    clock.clearTimeout(h);
    clock.advance(100);
    expect(cb).not.toHaveBeenCalled();
    expect(clock.pendingCount()).toBe(0);
  });

  it('drives async code with advanceAsync', async () => {
    const clock = createFakeClock();
    const steps: string[] = [];
    const task = (async () => {
      await clock.sleep(1000);
      steps.push('one');
      await clock.sleep(1000);
      steps.push('two');
    })();
    await clock.advanceAsync(1500);
    expect(steps).toEqual(['one']);
    await clock.advanceAsync(500);
    expect(steps).toEqual(['one', 'two']);
    await task;
  });

  it('sleep rejects on abort', async () => {
    const clock = createFakeClock();
    const ac = new AbortController();
    const p = clock.sleep(1000, ac.signal);
    ac.abort(new Error('stop'));
    await expect(p).rejects.toThrow('stop');
    expect(clock.pendingCount()).toBe(0);
  });

  it('runNext jumps to the next callback', async () => {
    const clock = createFakeClock('2026-12-11T10:00:00Z');
    const cb = vi.fn();
    clock.setTimeout(cb, 60_000);
    expect(await clock.runNext()).toBe(true);
    expect(cb).toHaveBeenCalledOnce();
    expect(clock.now().toISOString()).toBe('2026-12-11T10:01:00.000Z');
    expect(await clock.runNext()).toBe(false);
  });

  it('nextDueAt names the next callback without firing it', () => {
    const clock = createFakeClock('2026-12-11T09:00:00Z');
    expect(clock.nextDueAt()).toBeUndefined();
    const t0 = clock.nowMs();
    const late = clock.setTimeout(() => undefined, 5000);
    clock.setTimeout(() => undefined, 2000);
    expect(clock.nextDueAt()).toBe(t0 + 2000);
    expect(clock.pendingCount()).toBe(2);
    clock.advance(2000);
    expect(clock.nextDueAt()).toBe(t0 + 5000);
    clock.clearTimeout(late);
    expect(clock.nextDueAt()).toBeUndefined();
  });

  it('cannot go backwards', () => {
    const clock = createFakeClock('2026-12-11T10:00:00Z');
    expect(() => {
      clock.set('2026-12-10T00:00:00Z');
    }).toThrow();
  });
});

describe('system clock', () => {
  it('reports the current time', () => {
    const clock = createSystemClock();
    expect(Math.abs(clock.nowMs() - clock.now().getTime())).toBeLessThan(1000);
  });
});
