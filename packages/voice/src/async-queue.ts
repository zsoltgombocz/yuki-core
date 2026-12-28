/** A push-fed async iterable: values in order, then an end (or an error). */
export interface AsyncQueue<T> extends AsyncIterable<T> {
  /** Add a value (ignored once closed). */
  push(value: T): void;
  /** No more values: the reader finishes after the queued ones. */
  close(): void;
  /** End with an error: the reader throws it after the queued values. */
  fail(e: unknown): void;
  /** Whether close or fail was called. */
  closed(): boolean;
}

/** Create an {@link AsyncQueue}. One reader. */
export function createAsyncQueue<T>(): AsyncQueue<T> {
  const items: T[] = [];
  let done = false;
  let error: { e: unknown } | undefined;
  let wake: (() => void) | undefined;
  const notify = (): void => {
    const w = wake;
    wake = undefined;
    w?.();
  };
  return {
    push(value) {
      if (done) return;
      items.push(value);
      notify();
    },
    close() {
      done = true;
      notify();
    },
    fail(e) {
      if (done) return;
      error = { e };
      done = true;
      notify();
    },
    closed: () => done,
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next = items.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (done) {
          if (error) throw error.e;
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}
