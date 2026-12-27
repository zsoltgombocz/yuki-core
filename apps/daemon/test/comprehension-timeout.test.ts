import { createFakeClock, ok } from '@yuki/kernel';
import type { Comprehender } from '@yuki/context';
import { describe, expect, it } from 'vitest';
import { comprehendWithin } from '../src/runner.js';

const INPUT = {
  text: 'did you find the list you promised me yesterday?',
  speakerName: 'Morgan',
  now: new Date('2026-12-11T13:00:00.000Z'),
  tz: 'Europe/Budapest',
  state: '(nothing)',
  recent: [],
  origin: 'utility' as const,
};
const READ = {
  literal: 'asks about the list',
  refers_to: [],
  asks_about_commitment: true,
  time_refs_resolved: [],
  needs_recall: false,
};

describe('the comprehension step has a hard time limit', () => {
  it('a slow step is aborted at the limit and the reply goes on without it', async () => {
    const clock = createFakeClock('2026-12-11T13:00:00.000Z');
    let aborted = false;
    const slow: Comprehender = {
      comprehend: (i) =>
        new Promise((resolve) => {
          i.signal?.addEventListener('abort', () => {
            aborted = true;
          });
          clock.setTimeout(() => {
            resolve(ok(READ));
          }, 5000);
        }),
    };
    const run = comprehendWithin({ step: slow }, 1800, undefined, INPUT, clock);
    let done: Awaited<typeof run> | undefined;
    void run.then((r) => (done = r));
    await clock.advanceAsync(1799);
    expect(done).toBeUndefined();
    await clock.advanceAsync(1);
    expect(done).toEqual({ value: undefined, timedOut: true });
    expect(aborted).toBe(true);
  });

  it('a quick step is used; the run aborting aborts it too', async () => {
    const clock = createFakeClock('2026-12-11T13:00:00.000Z');
    const quick: Comprehender = { comprehend: () => Promise.resolve(ok(READ)) };
    expect(await comprehendWithin({ step: quick }, 1800, undefined, INPUT, clock)).toEqual({
      value: READ,
      timedOut: false,
    });
    const ctl = new AbortController();
    let seen: AbortSignal | undefined;
    const hanging: Comprehender = {
      comprehend: (i) => {
        seen = i.signal;
        return new Promise(() => undefined);
      },
    };
    void comprehendWithin({ step: hanging }, 1800, ctl.signal, INPUT, clock);
    ctl.abort();
    expect(seen?.aborted).toBe(true);
  });
});
