import type { Clock, IdGenerator } from '@yuki/kernel';
import { queuedStimulusSchema, type QueuedStimulus, type Stimulus } from './types.js';

/** The jobs-table key the queue is kept under (it survives a restart). */
export const STIMULI_JOB = 'mind_stimuli';

/** Where the queue is persisted: one JSON state (the `jobs` table). */
export type StimulusStorage = {
  get(name: string): { state: unknown } | undefined;
  saveState(name: string, state: unknown): void;
};

/** What happened to an enqueued stimulus. */
export type EnqueueResult = {
  id: string;
  /** It joined a waiting stimulus with the same key. */
  coalesced: boolean;
  /** The queue was full: this one (lowest priority, latest due) was let go (logged by the caller). */
  evicted?: QueuedStimulus;
};

/**
 * The stimulus queue: coalesced by key, ordered by priority (P0 first), then
 * due time, then age; kept in the `jobs` table so it survives restarts.
 */
export interface StimulusQueue {
  enqueue(s: Stimulus, depth?: number): EnqueueResult;
  /** The most urgent stimulus due by `nowMs`, removed from the queue. */
  takeDue(nowMs: number): QueuedStimulus | undefined;
  /** The earliest due time of anything waiting (epoch ms). */
  nextDueMs(): number | undefined;
  /** Everything waiting, in the order it would run. */
  list(): QueuedStimulus[];
  size(): number;
  has(key: string): boolean;
}

const order = (a: QueuedStimulus, b: QueuedStimulus): number =>
  a.priority - b.priority ||
  Date.parse(a.dueAt) - Date.parse(b.dueAt) ||
  Date.parse(a.enqueuedAt) - Date.parse(b.enqueuedAt) ||
  a.id.localeCompare(b.id);

/** Create the {@link StimulusQueue}; loads what a previous process left. */
export function createStimulusQueue(deps: {
  storage: StimulusStorage;
  clock: Clock;
  ids: IdGenerator;
  max: number;
  /** A stored entry that no longer validates (logged by the caller, never silently lost). */
  onInvalid?: (raw: unknown) => void;
}): StimulusQueue {
  const items: QueuedStimulus[] = [];
  const raw = deps.storage.get(STIMULI_JOB)?.state;
  if (Array.isArray(raw))
    for (const r of raw) {
      const p = queuedStimulusSchema.safeParse(r);
      if (p.success) items.push(p.data as QueuedStimulus);
      else deps.onInvalid?.(r);
    }
  const save = (): void => {
    deps.storage.saveState(STIMULI_JOB, items);
  };
  return {
    enqueue(s, depth = 0) {
      const old = items.find((i) => i.key === s.key);
      if (old) {
        if (Date.parse(s.dueAt) < Date.parse(old.dueAt)) old.dueAt = s.dueAt;
        if (s.priority < old.priority) old.priority = s.priority;
        old.payload = { ...old.payload, ...s.payload };
        old.depth = Math.min(old.depth, depth);
        old.count++;
        save();
        return { id: old.id, coalesced: true };
      }
      const q: QueuedStimulus = {
        ...s,
        id: deps.ids(),
        count: 1,
        depth,
        enqueuedAt: deps.clock.now().toISOString(),
      };
      items.push(q);
      let evicted: QueuedStimulus | undefined;
      if (items.length > deps.max) {
        items.sort(order);
        evicted = items.pop();
      }
      save();
      return { id: q.id, coalesced: false, ...(evicted ? { evicted } : {}) };
    },
    takeDue(nowMs) {
      const due = items.filter((i) => Date.parse(i.dueAt) <= nowMs).sort(order)[0];
      if (!due) return undefined;
      items.splice(items.indexOf(due), 1);
      save();
      return due;
    },
    nextDueMs() {
      let min: number | undefined;
      for (const i of items) {
        const t = Date.parse(i.dueAt);
        if (min === undefined || t < min) min = t;
      }
      return min;
    },
    list: () => [...items].sort(order),
    size: () => items.length,
    has: (key) => items.some((i) => i.key === key),
  };
}
