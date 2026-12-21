import type { Visibility } from '@yuki/events';
import type { Clock, Logger } from '@yuki/kernel';

/**
 * Priority classes, highest first. Conversations run in their own lanes beside
 * the runner: background work never blocks a reply, and a reply never stops
 * background work.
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
  /** What she is doing, as a chat turn may be told it (with the label of what it is about). */
  describe?: { text: string; visibility: Visibility };
  /** A job still waiting this long after it was submitted is dropped. */
  ttlMs: number;
  /** Do the work. Returns what it did. */
  run: () => Promise<string>;
  /** Called when the job is dropped without running (it waited past its time to live). */
  onDrop?: () => void;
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

/** The job running now, as a chat turn may see it. */
export type BusyWith = { text: string; visibility: Visibility; sinceMs: number };

/** Activity log notices of the runner (codes and ids only). */
export type RunnerNotice = { type: 'job_dropped'; kind: string; reason: 'expired' };

/** Dependencies of {@link createRunner}. */
export type RunnerDeps = {
  clock: Clock;
  logger: Logger;
  notify: (n: RunnerNotice) => void;
};

/**
 * One runner for her background work: one priority queue (deadline > project
 * > inner life, then age) and one job at a time, so the browser and the model
 * are never used by two background jobs at once. It runs beside conversations:
 * a job is never stopped for one, and a chat turn can be told what she is busy
 * with ({@link Runner.busy}).
 */
export interface Runner {
  /** Queue a job; false when one with the same key is already waiting or running. */
  submit(job: RunnerJob): boolean;
  /** Start the next job when idle; resolves when it is done. */
  pump(): Promise<string | undefined>;
  /** The job running now, if it says what it is. */
  busy(): BusyWith | undefined;
  /** Waiting and running jobs. */
  status(): QueuedJob[];
  /** Whether a job with this key is waiting or running. */
  has(key: string): boolean;
}

type Entry = { job: RunnerJob; submittedMs: number; attempts: number; startedMs?: number };

const RANK: Readonly<Record<JobClass, number>> = { deadline: 0, project: 1, inner: 2 };

/** Create the {@link Runner}. */
export function createRunner(deps: RunnerDeps): Runner {
  const waiting: Entry[] = [];
  let running: Entry | undefined;

  const expire = (): void => {
    const nowMs = deps.clock.nowMs();
    for (let i = waiting.length - 1; i >= 0; i--) {
      const e = waiting[i];
      if (!e || nowMs - e.submittedMs < e.job.ttlMs) continue;
      waiting.splice(i, 1);
      e.job.onDrop?.();
      deps.notify({ type: 'job_dropped', kind: e.job.kind, reason: 'expired' });
    }
  };
  const next = (): Entry | undefined => {
    waiting.sort((a, b) => RANK[a.job.class] - RANK[b.job.class] || a.submittedMs - b.submittedMs);
    return waiting.shift();
  };

  return {
    submit(job) {
      if (running?.job.key === job.key || waiting.some((e) => e.job.key === job.key)) return false;
      waiting.push({ job, submittedMs: deps.clock.nowMs(), attempts: 0 });
      return true;
    },
    async pump() {
      expire();
      if (running !== undefined) return undefined;
      const entry = next();
      if (!entry) return undefined;
      running = entry;
      entry.attempts++;
      entry.startedMs = deps.clock.nowMs();
      try {
        const label = await entry.job.run();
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
    busy() {
      const d = running?.job.describe;
      return running && d ? { ...d, sinceMs: running.startedMs ?? running.submittedMs } : undefined;
    },
    status() {
      const at = (ms: number) => new Date(ms).toISOString();
      return [
        ...(running
          ? [
              {
                key: running.job.key,
                kind: running.job.kind,
                class: running.job.class,
                state: 'running' as const,
                submittedAt: at(running.submittedMs),
                attempts: running.attempts,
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
    has: (key) => running?.job.key === key || waiting.some((e) => e.job.key === key),
  };
}
