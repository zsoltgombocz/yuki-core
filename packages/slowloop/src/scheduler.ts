import { toError, type Clock, type Logger } from '@yuki/kernel';
import type { JobRepository } from '@yuki/memory';
import { nextRun, parseCron, previousRun, type Cron } from './cron.js';

/** What happens to a run missed while the daemon was down. */
export type MissedPolicy = 'skip' | 'catch_up_12h';

/** One scheduled job. `run` returns a short outcome code for `jobs` and the activity log. */
export type ScheduledJob = {
  name: string;
  cron: string;
  missed: MissedPolicy;
  run: (at: Date) => Promise<string>;
};

/** The in-process scheduler of the slow loop. */
export interface Scheduler {
  start(): Promise<void>;
  /** Stop arming jobs: none starts any more (one already running goes on). */
  stop(): void;
  /**
   * Wait until the running jobs finish, at most `maxMs`; returns the jobs
   * still running then (a stop or restart exits anyway).
   */
  drain(maxMs: number): Promise<string[]>;
  /** Run a job now (owner command, tests); resolves with its outcome. */
  runNow(name: string): Promise<string | undefined>;
  /** Pause or resume all jobs (`!pause slow`). */
  setPaused(paused: boolean): void;
  /** The jobs running right now, the earliest started first. */
  running(): string[];
  status(): {
    name: string;
    next: string | null;
    lastRunAt: string | null;
    lastOutcome: string | null;
  }[];
}

/** How far back a missed nightly, weekly or backup run is still made up. */
const CATCH_UP_MS = 12 * 3_600_000;

/**
 * Cron scheduler in local time with job state in `jobs`. Jobs never overlap
 * themselves. On start, a `catch_up_12h` job whose last occurrence in the
 * past 12 hours has not run is run once; missed `skip` jobs (the heartbeat)
 * are not made up. Each run is recorded (`jobs.recordRun`) and reported as
 * a `job_run` activity log notice.
 */
export function createScheduler(deps: {
  jobs: readonly ScheduledJob[];
  repo: Pick<JobRepository, 'get' | 'recordRun'>;
  clock: Clock;
  timezone: string;
  logger: Logger;
  notify: (n: { type: 'job_run'; job: string; outcome: string }) => void;
}): Scheduler {
  const parsed = new Map<string, { job: ScheduledJob; cron: Cron }>();
  for (const job of deps.jobs) {
    const c = parseCron(job.cron);
    if (!c.ok) throw new Error(`slow loop: job ${job.name}: ${c.error.message}`);
    parsed.set(job.name, { job, cron: c.value });
  }
  const timers = new Map<string, ReturnType<Clock['setTimeout']>>();
  const running = new Set<string>();
  const inflight = new Map<string, Promise<string | undefined>>();
  let paused = false;
  let stopped = true;

  const execute = (name: string, at: Date): Promise<string | undefined> => {
    const entry = parsed.get(name);
    if (!entry || running.has(name)) return Promise.resolve(undefined);
    const p = executeEntry(name, entry.job, at).finally(() => inflight.delete(name));
    inflight.set(name, p);
    return p;
  };
  const executeEntry = async (
    name: string,
    job: ScheduledJob,
    at: Date,
  ): Promise<string | undefined> => {
    running.add(name);
    let outcome: string;
    try {
      outcome = await job.run(at);
    } catch (e) {
      deps.logger.error({ err: toError(e), job: name }, 'job failed');
      outcome = 'failed';
    } finally {
      running.delete(name);
    }
    deps.repo.recordRun(name, outcome);
    deps.notify({ type: 'job_run', job: name, outcome });
    return outcome;
  };

  const arm = (name: string): void => {
    const entry = parsed.get(name);
    if (!entry || stopped) return;
    const now = deps.clock.now();
    const next = nextRun(entry.cron, now, deps.timezone);
    if (!next) return;
    timers.set(
      name,
      deps.clock.setTimeout(() => {
        timers.delete(name);
        const run = paused || stopped ? Promise.resolve(undefined) : execute(name, next);
        void run.finally(() => {
          arm(name);
        });
      }, next.getTime() - now.getTime()),
    );
  };

  return {
    async start() {
      if (!stopped) return;
      stopped = false;
      const now = deps.clock.now();
      for (const [name, { job, cron }] of parsed) {
        if (job.missed !== 'catch_up_12h') continue;
        const due = previousRun(cron, now, deps.timezone, CATCH_UP_MS);
        if (!due) continue;
        const last = deps.repo.get(name)?.lastRunAt;
        if (last === null || last === undefined || Date.parse(last) < due.getTime()) {
          deps.logger.info({ job: name, due: due.toISOString() }, 'running a missed job once');
          await execute(name, due);
        }
      }
      for (const name of parsed.keys()) arm(name);
    },
    stop() {
      stopped = true;
      for (const t of timers.values()) deps.clock.clearTimeout(t);
      timers.clear();
    },
    async drain(maxMs) {
      if (inflight.size === 0) return [];
      let timer: ReturnType<Clock['setTimeout']> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = deps.clock.setTimeout(resolve, maxMs);
      });
      await Promise.race([
        Promise.allSettled([...inflight.values()]).then(() => undefined),
        timeout,
      ]);
      if (timer !== undefined) deps.clock.clearTimeout(timer);
      return [...running];
    },
    runNow: (name) => execute(name, deps.clock.now()),
    setPaused(p) {
      paused = p;
    },
    running: () => [...running],
    status() {
      const now = deps.clock.now();
      return [...parsed.values()].map(({ job, cron }) => {
        const rec = deps.repo.get(job.name);
        return {
          name: job.name,
          next: nextRun(cron, now, deps.timezone)?.toISOString() ?? null,
          lastRunAt: rec?.lastRunAt ?? null,
          lastOutcome: rec?.lastOutcome ?? null,
        };
      });
    },
  };
}
