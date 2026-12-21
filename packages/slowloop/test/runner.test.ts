import { createFakeClock, createNullLogger } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import { createRunner, type RunnerJob, type RunnerNotice } from '../src/index.js';

function setup() {
  const clock = createFakeClock('2026-12-21T10:00:00.000Z');
  let fg = false;
  const notices: RunnerNotice[] = [];
  const ran: string[] = [];
  const runner = createRunner({
    clock,
    logger: createNullLogger(),
    foreground: () => fg,
    notify: (n) => notices.push(n),
  });
  const job = (
    key: string,
    cls: RunnerJob['class'],
    extra: Partial<RunnerJob> = {},
  ): RunnerJob => ({
    key,
    kind: key,
    class: cls,
    onAbort: 'restartable',
    ttlMs: 3_600_000,
    run: () => {
      ran.push(key);
      return Promise.resolve('ok');
    },
    ...extra,
  });
  return { clock, runner, job, ran, notices, setFg: (b: boolean) => (fg = b) };
}

describe('the runner', () => {
  it('one job at a time, deadline before project before inner life, then by age; a key queues once', async () => {
    const s = setup();
    expect(s.runner.submit(s.job('habit', 'inner'))).toBe(true);
    s.clock.advance(1000);
    expect(s.runner.submit(s.job('research', 'inner'))).toBe(true);
    expect(s.runner.submit(s.job('production', 'project'))).toBe(true);
    expect(s.runner.submit(s.job('outreach', 'deadline'))).toBe(true);
    expect(s.runner.submit(s.job('outreach', 'deadline'))).toBe(false);
    expect(s.runner.status().map((j) => j.key)).toEqual([
      'outreach',
      'production',
      'habit',
      'research',
    ]);
    while ((await s.runner.pump()) !== undefined);
    expect(s.ran).toEqual(['outreach', 'production', 'habit', 'research']);
  });

  it('nothing starts while a conversation goes on; a job that runs when one starts is aborted and restarts', async () => {
    const s = setup();
    s.setFg(true);
    s.runner.submit(s.job('habit', 'inner'));
    expect(await s.runner.pump()).toBeUndefined();
    s.setFg(false);
    let attempts = 0;
    s.runner.submit(
      s.job('research', 'inner', {
        run: (signal) =>
          new Promise((resolve) => {
            attempts++;
            if (attempts === 1) {
              // A conversation starts while it reads.
              s.runner.preempt();
              resolve(signal.aborted ? 'aborted' : 'ok');
            } else resolve('ok');
          }),
      }),
    );
    // Both are inner life: the older one (the habit) goes first.
    expect(await s.runner.pump()).toBe('habit: ok');
    expect(await s.runner.pump()).toBe('research: aborted');
    expect(s.notices).toEqual([{ type: 'job_preempted', kind: 'research' }]);
    expect(await s.runner.pump()).toBe('research: ok');
    expect(attempts).toBe(2);
  });

  it('a job aborted with drop, or waiting past its time to live, is dropped and says so', async () => {
    const s = setup();
    const dropped: string[] = [];
    s.runner.submit(
      s.job('old', 'inner', { ttlMs: 60_000, onDrop: (why) => dropped.push(`old:${why}`) }),
    );
    s.clock.advance(120_000);
    s.runner.submit(
      s.job('once', 'inner', {
        onAbort: 'drop',
        onDrop: (why) => dropped.push(`once:${why}`),
        run: () => {
          s.runner.preempt();
          return Promise.resolve('x');
        },
      }),
    );
    await s.runner.pump();
    expect(dropped).toEqual(['old:expired', 'once:aborted']);
    expect(s.notices).toContainEqual({ type: 'job_dropped', kind: 'old', reason: 'expired' });
    expect(s.notices).toContainEqual({ type: 'job_dropped', kind: 'once', reason: 'aborted' });
    expect(s.runner.status()).toEqual([]);
  });
});
