import { createFakeClock, createNullLogger } from '@yuki/kernel';
import { PUBLIC } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { createRunner, type RunnerJob, type RunnerNotice } from '../src/index.js';

function setup() {
  const clock = createFakeClock('2026-12-21T10:00:00.000Z');
  const notices: RunnerNotice[] = [];
  const ran: string[] = [];
  const runner = createRunner({
    clock,
    logger: createNullLogger(),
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
    ttlMs: 3_600_000,
    run: () => {
      ran.push(key);
      return Promise.resolve('ok');
    },
    ...extra,
  });
  return { clock, runner, job, ran, notices };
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

  it('a second pump while a job runs starts nothing; the running job says what she is busy with', async () => {
    const s = setup();
    let release: (v: string) => void = () => undefined;
    s.runner.submit(
      s.job('research', 'inner', {
        describe: { text: 'reading about tide pools', visibility: PUBLIC },
        run: () =>
          new Promise<string>((resolve) => {
            release = resolve;
          }),
      }),
    );
    s.runner.submit(s.job('habit', 'inner'));
    const first = s.runner.pump();
    s.clock.advance(5 * 60_000);
    expect(await s.runner.pump()).toBeUndefined();
    expect(s.runner.busy()).toEqual({
      text: 'reading about tide pools',
      visibility: PUBLIC,
      sinceMs: Date.parse('2026-12-21T10:00:00.000Z'),
    });
    release('done');
    expect(await first).toBe('research: done');
    expect(s.runner.busy()).toBeUndefined();
  });

  it('a job waiting past its time to live is dropped and says so', async () => {
    const s = setup();
    const dropped: string[] = [];
    s.runner.submit(s.job('old', 'inner', { ttlMs: 60_000, onDrop: () => dropped.push('old') }));
    s.clock.advance(120_000);
    expect(await s.runner.pump()).toBeUndefined();
    expect(dropped).toEqual(['old']);
    expect(s.notices).toEqual([{ type: 'job_dropped', kind: 'old', reason: 'expired' }]);
  });
});
