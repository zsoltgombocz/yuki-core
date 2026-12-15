/** Opaque handle for a scheduled callback. */
export type TimerHandle = { readonly __timer: unique symbol };

/**
 * Source of time and timers. Every module takes a `Clock`; no code reads
 * `Date.now()` or calls `setTimeout` directly.
 */
export interface Clock {
  /** Current instant. */
  now(): Date;
  /** Current instant in epoch milliseconds. */
  nowMs(): number;
  /** Run `cb` after `ms` milliseconds. */
  setTimeout(cb: () => void, ms: number): TimerHandle;
  /** Cancel a callback scheduled with {@link Clock.setTimeout}. */
  clearTimeout(handle: TimerHandle): void;
  /** Resolve after `ms` milliseconds, or reject with the signal's reason when aborted. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** Shared `sleep` implementation on top of a clock's timers. */
export function sleepWith(clock: Clock, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = (): void => {
      clock.clearTimeout(handle);
      reject(abortReason(signal));
    };
    const handle = clock.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortReason(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  return reason instanceof Error ? reason : new Error('aborted');
}

/** The production clock backed by the system time and Node timers. */
export function createSystemClock(): Clock {
  const clock: Clock = {
    now: () => new Date(),
    nowMs: () => Date.now(),
    setTimeout: (cb, ms) => {
      const t = setTimeout(cb, Math.max(0, ms));
      t.unref();
      return t as unknown as TimerHandle;
    },
    clearTimeout: (handle) => {
      clearTimeout(handle as unknown as NodeJS.Timeout);
    },
    sleep: (ms, signal) => sleepWith(clock, ms, signal),
  };
  return clock;
}
