import type { Clock, Logger } from '@yuki/kernel';

/**
 * Priority classes, highest first. Conversations and live sessions are the
 * foreground: they run in their own lanes, and the runner yields to them.
 */
export const JOB_CLASSES = ['deadline', 'project', 'inner'] as const;
/** A background job class. */
export type JobClass = (typeof JOB_CLASSES)[number];

/** One background job. */
export type RunnerJob = {
  /** Unique while waiting: a second submit with the same key is ignored. */
  key: string;
  /** What it is, for the status and the logs (`research`, `habit`, `outreach_check`, …). */
  kind: string;
  class: JobClass;
  /**
   * `restartable`: a job aborted by a conversation goes back to the queue and
   * starts over (research, a habit, a step); `drop`: it is dropped.
   */
  onAbort: 'restartable' | 'drop';
  /** A job still waiting this long after it was submitted is dropped. */
  ttlMs: number;
  /** Do the work; `signal` aborts it when a conversation starts. Returns what it did. */
  run: (signal: AbortSignal) => Promise<string>;
  /** Called when the job is dropped without running (expired, or aborted with `drop`). */
  onDrop?: (why: 'expired' | 'aborted') => void;
};

/** A job in the status. */
export type QueuedJob = {
  key: string;
  kind: string;
  class: JobClass;
  state: 'waiting' | 'running';
  submittedAt: string;
  attempts: number;
};

/** Activity log notices of the runner (codes and ids only). */
export type RunnerNotice =
  | { type: 'job_dropped'; kind: string; reason: 'expired' | 'aborted' }
  | { type: 'job_preempted'; kind: string };

/** Dependencies of {@link createRunner}. */
export type RunnerDeps = {
  clock: Clock;
  logger: Logger;
  /** A conversation or a running turn: background jobs wait. */
  foreground: () => boolean;
  notify: (n: RunnerNotice) => void;
};

/**
 * One runner for her background work: one priority queue (deadline > project
 * > inner life, then age), one job at a time (so the browser and the model are
 * never used by two background jobs at once), and the foreground first: no job
 * starts while a conversation goes on, and one that runs is aborted when a
 * conversation starts ({@link Runner.preempt}).
 */
export interface Runner {
  /** Queue a job; false when one with the same key is already waiting or running. */
  submit(job: RunnerJob): boolean;
  /** Start the next job when idle and not in the foreground; resolves when it is done. */
  pump(): Promise<string | undefined>;
  /** A conversation started: abort the running job (it restarts later or is dropped). */
  preempt(): void;
  /** Waiting and running jobs. */
  status(): QueuedJob[];
  /** Whether a job with this key is waiting or running. */
  has(key: string): boolean;
}

type Entry = { job: RunnerJob; submittedMs: number; attempts: number };

const RANK: Readonly<Record<JobClass, number>> = { deadline: 0, project: 1, inner: 2 };

/** Create the {@link Runner}. */
export function createRunner(deps: RunnerDeps): Runner {
  const waiting: Entry[] = [];
  let running: { entry: Entry; ac: AbortController } | undefined;

  const expire = (): void => {
    const nowMs = deps.clock.nowMs();
    for (let i = waiting.length - 1; i >= 0; i--) {
      const e = waiting[i];
      if (!e || nowMs - e.submittedMs < e.job.ttlMs) continue;
      waiting.splice(i, 1);
      e.job.onDrop?.('expired');
      deps.notify({ type: 'job_dropped', kind: e.job.kind, reason: 'expired' });
    }
  };
  const next = (): Entry | undefined => {
    waiting.sort((a, b) => RANK[a.job.class] - RANK[b.job.class] || a.submittedMs - b.submittedMs);
    return waiting.shift();
  };

  return {
    submit(job) {
      if (running?.entry.job.key === job.key || waiting.some((e) => e.job.key === job.key))
        return false;
      waiting.push({ job, submittedMs: deps.clock.nowMs(), attempts: 0 });
      return true;
    },
    async pump() {
      expire();
      if (running !== undefined || deps.foreground()) return undefined;
      const entry = next();
      if (!entry) return undefined;
      const ac = new AbortController();
      running = { entry, ac };
      entry.attempts++;
      try {
        const label = await entry.job.run(ac.signal);
        if (ac.signal.aborted) {
          if (entry.job.onAbort === 'restartable') waiting.push(entry);
          else {
            entry.job.onDrop?.('aborted');
            deps.notify({ type: 'job_dropped', kind: entry.job.kind, reason: 'aborted' });
          }
          return `${entry.job.kind}: aborted`;
        }
        return `${entry.job.kind}: ${label}`;
      } catch (e) {
        deps.logger.warn(
          { err: e instanceof Error ? e.message : String(e), job: entry.job.kind },
          'job failed',
        );
        return `${entry.job.kind}: failed`;
      } finally {
        running = undefined;
      }
    },
    preempt() {
      if (!running || running.ac.signal.aborted) return;
      running.ac.abort(new Error('a conversation started'));
      deps.notify({ type: 'job_preempted', kind: running.entry.job.kind });
    },
    status() {
      const at = (ms: number) => new Date(ms).toISOString();
      return [
        ...(running
          ? [
              {
                key: running.entry.job.key,
                kind: running.entry.job.kind,
                class: running.entry.job.class,
                state: 'running' as const,
                submittedAt: at(running.entry.submittedMs),
                attempts: running.entry.attempts,
              },
            ]
          : []),
        ...[...waiting]
          .sort((a, b) => RANK[a.job.class] - RANK[b.job.class] || a.submittedMs - b.submittedMs)
          .map((e) => ({
            key: e.job.key,
            kind: e.job.kind,
            class: e.job.class,
            state: 'waiting' as const,
            submittedAt: at(e.submittedMs),
            attempts: e.attempts,
          })),
      ];
    },
    has: (key) => running?.entry.job.key === key || waiting.some((e) => e.job.key === key),
  };
}
