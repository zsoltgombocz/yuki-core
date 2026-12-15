import { sleepWith, type Clock, type TimerHandle } from './clock.js';

type Scheduled = { id: number; due: number; seq: number; cb: () => void };

/**
 * A manually advanced clock for tests. Time only moves through
 * {@link FakeClock.advance}, {@link FakeClock.advanceAsync} or {@link FakeClock.set}.
 */
export interface FakeClock extends Clock {
  /** Move time forward by `ms`, firing due callbacks in order (synchronously). */
  advance(ms: number): void;
  /**
   * Move time forward by `ms`, firing due callbacks in order and letting
   * promise chains settle after each callback. Use for async code under test.
   */
  advanceAsync(ms: number): Promise<void>;
  /** Advance to the next scheduled callback and fire it. Returns false when none is pending. */
  runNext(): Promise<boolean>;
  /** Jump to an absolute instant (must not go backwards), firing due callbacks. */
  set(at: Date | string): void;
  /** Number of pending callbacks. */
  pendingCount(): number;
  /** When the next pending callback is due (epoch ms), or undefined when none is. */
  nextDueAt(): number | undefined;
}

/** Let pending promise reactions run without waiting on real time. */
export async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

/** Create a {@link FakeClock} starting at `start` (default 2026-12-11T09:00:00Z). */
export function createFakeClock(start: Date | string = '2026-12-11T09:00:00.000Z'): FakeClock {
  let now = new Date(start).getTime();
  let nextId = 1;
  let seq = 0;
  const timers = new Map<number, Scheduled>();

  const nextDue = (limit: number): Scheduled | undefined => {
    let best: Scheduled | undefined;
    for (const t of timers.values()) {
      if (t.due > limit) continue;
      if (!best || t.due < best.due || (t.due === best.due && t.seq < best.seq)) best = t;
    }
    return best;
  };

  const fire = (t: Scheduled): void => {
    timers.delete(t.id);
    now = Math.max(now, t.due);
    t.cb();
  };

  const clock: FakeClock = {
    now: () => new Date(now),
    nowMs: () => now,
    setTimeout: (cb, ms) => {
      const id = nextId++;
      timers.set(id, { id, due: now + Math.max(0, ms), seq: seq++, cb });
      return id as unknown as TimerHandle;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as unknown as number);
    },
    sleep: (ms, signal) => sleepWith(clock, ms, signal),
    advance: (ms) => {
      const target = now + ms;
      for (let t = nextDue(target); t; t = nextDue(target)) fire(t);
      now = target;
    },
    advanceAsync: async (ms) => {
      const target = now + ms;
      await flushMicrotasks();
      for (let t = nextDue(target); t; t = nextDue(target)) {
        fire(t);
        await flushMicrotasks();
      }
      now = target;
      await flushMicrotasks();
    },
    runNext: async () => {
      await flushMicrotasks();
      const t = nextDue(Number.POSITIVE_INFINITY);
      if (!t) return false;
      fire(t);
      await flushMicrotasks();
      return true;
    },
    set: (at) => {
      const target = new Date(at).getTime();
      if (target < now) throw new Error('FakeClock cannot go backwards');
      clock.advance(target - now);
    },
    pendingCount: () => timers.size,
    nextDueAt: () => nextDue(Number.POSITIVE_INFINITY)?.due,
  };
  return clock;
}
