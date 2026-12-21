import { createFakeClock, createNullLogger, unwrap } from '@yuki/kernel';
import { createJobRepository, migrate, openDatabase } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import {
  createScheduler,
  nextRun,
  parseCron,
  previousRun,
  type ScheduledJob,
} from '../src/index.js';

const TZ = 'Europe/Budapest';

describe('cron', () => {
  it('parses fields and finds the next and previous local occurrences', () => {
    const c = unwrap(parseCron('13 8-21 * * *'));
    // 2026-12-12 10:20 local (09:20Z) → 11:13 local.
    expect(nextRun(c, new Date('2026-12-12T09:20:00Z'), TZ)?.toISOString()).toBe(
      '2026-12-12T10:13:00.000Z',
    );
    // 21:30 local → next day 08:13 local.
    expect(nextRun(c, new Date('2026-12-12T20:30:00Z'), TZ)?.toISOString()).toBe(
      '2026-12-13T07:13:00.000Z',
    );
    const weekly = unwrap(parseCron('50 23 * * 0'));
    expect(nextRun(weekly, new Date('2026-12-12T10:00:00Z'), TZ)?.toISOString()).toBe(
      '2026-12-13T22:50:00.000Z',
    );
    const nightly = unwrap(parseCron('30 3 * * *'));
    expect(
      previousRun(nightly, new Date('2026-12-12T08:00:00Z'), TZ, 12 * 3_600_000)?.toISOString(),
    ).toBe('2026-12-12T02:30:00.000Z');
    expect(unwrap(parseCron('*/15 0 1,15 * 1-5')).minutes).toEqual(new Set([0, 15, 30, 45]));
  });

  it.each(['* * *', '60 * * * *', '5-1 * * * *', 'x * * * *'])('rejects %s', (s) => {
    expect(parseCron(s).ok).toBe(false);
  });
});

function setup(
  start: string,
  jobs: (log: string[]) => ScheduledJob[],
  seed?: (repo: ReturnType<typeof createJobRepository>) => void,
) {
  const clock = createFakeClock(start);
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const repo = createJobRepository(db, { clock });
  seed?.(repo);
  const log: string[] = [];
  const notices: { job: string; outcome: string }[] = [];
  const s = createScheduler({
    jobs: jobs(log),
    repo,
    clock,
    timezone: TZ,
    logger: createNullLogger(),
    notify: (n) => notices.push(n),
  });
  return { clock, repo, log, notices, s };
}

const job = (
  name: string,
  cron: string,
  missed: ScheduledJob['missed'],
  log: string[],
): ScheduledJob => ({
  name,
  cron,
  missed,
  run: () => {
    log.push(name);
    return Promise.resolve('ok');
  },
});

describe('scheduler', () => {
  it('runs jobs at their local times, records them and reports an activity log line', async () => {
    const t = setup('2026-12-12T09:00:00Z', (log) => [
      job('heartbeat', '13 8-21 * * *', 'skip', log),
    ]);
    await t.s.start();
    await t.clock.advanceAsync(12 * 60_000); // 10:12 local
    expect(t.log).toEqual([]);
    await t.clock.advanceAsync(60_000); // 10:13
    expect(t.log).toEqual(['heartbeat']);
    await t.clock.advanceAsync(60 * 60_000);
    expect(t.log).toEqual(['heartbeat', 'heartbeat']);
    expect(t.repo.get('heartbeat')?.lastOutcome).toBe('ok');
    expect(t.notices[0]).toEqual({ type: 'job_run', job: 'heartbeat', outcome: 'ok' });
    t.s.stop();
  });

  it('a missed nightly within 12 h runs once on start; a missed heartbeat is skipped', async () => {
    // 08:00 local; nightly was due at 03:30 and never ran; heartbeat 08:13 is later.
    const t = setup('2026-12-12T07:00:00Z', (log) => [
      job('nightly', '30 3 * * *', 'catch_up_12h', log),
      job('weekly', '50 23 * * 0', 'catch_up_12h', log),
      job('heartbeat', '13 * * * *', 'skip', log),
    ]);
    await t.s.start();
    expect(t.log).toEqual(['nightly']);
    // A restart does not run it again.
    t.s.stop();
    await t.s.start();
    expect(t.log).toEqual(['nightly']);
    t.s.stop();
  });

  it('a missed run older than 12 h is not made up', async () => {
    const t = setup('2026-12-12T17:00:00Z', (log) => [
      job('nightly', '30 3 * * *', 'catch_up_12h', log),
    ]);
    await t.s.start();
    expect(t.log).toEqual([]);
    t.s.stop();
  });

  it('paused jobs do not run; a job never overlaps itself', async () => {
    let release: (() => void) | undefined;
    let runs = 0;
    const t = setup('2026-12-12T09:00:00Z', () => [
      {
        name: 'slow',
        cron: '* * * * *',
        missed: 'skip',
        run: () => {
          runs++;
          return new Promise<string>((r) => {
            release = () => {
              r('ok');
            };
          });
        },
      },
    ]);
    await t.s.start();
    void t.s.runNow('slow');
    expect(await t.s.runNow('slow')).toBeUndefined();
    release?.();
    expect(runs).toBe(1);
    t.s.setPaused(true);
    await t.clock.advanceAsync(5 * 60_000);
    expect(runs).toBe(1);
    t.s.stop();
  });
});

describe('scheduler: what runs now', () => {
  it('names the jobs running right now', async () => {
    let release = (): void => undefined;
    const t = setup('2026-12-12T09:00:00Z', () => [
      {
        name: 'nightly',
        cron: '30 3 * * *',
        missed: 'skip',
        run: () =>
          new Promise<string>((resolve) => {
            release = () => {
              resolve('done');
            };
          }),
      },
    ]);
    expect(t.s.running()).toEqual([]);
    const done = t.s.runNow('nightly');
    expect(t.s.running()).toEqual(['nightly']);
    release();
    await done;
    expect(t.s.running()).toEqual([]);
  });
});

describe('scheduler: stopping', () => {
  it('starts nothing after stop and waits for a running job, at most the grace period', async () => {
    let release = (): void => undefined;
    const t = setup('2026-12-12T09:00:00Z', () => [
      {
        name: 'nightly',
        cron: '30 3 * * *',
        missed: 'skip',
        run: () =>
          new Promise<string>((resolve) => {
            release = () => {
              resolve('done');
            };
          }),
      },
    ]);
    expect(await t.s.drain(1000)).toEqual([]);
    const done = t.s.runNow('nightly');
    t.s.stop();
    const waiting = t.s.drain(60_000);
    release();
    expect(await waiting).toEqual([]);
    await done;
    // A job that does not finish in time is reported, and the wait ends anyway.
    void t.s.runNow('nightly');
    const late = t.s.drain(60_000);
    t.clock.advance(60_000);
    expect(await late).toEqual(['nightly']);
  });
});
