import type { Clock, IdGenerator } from '@yuki/kernel';
import type { Audience } from '@yuki/memory';
import { queuedStimulusSchema, type QueuedStimulus, type Stimulus } from './types.js';

/**
 * A stable key of a label: stimuli coalesce only when key and label are both
 * equal, so a payload never moves from one compartment into another.
 */
export function labelKey(a: Audience): string {
  return a.kind === 'public' ? 'public' : `private:${[...new Set(a.audience)].sort().join(',')}`;
}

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
 * The stimulus queue: coalesced by key and label, ordered by priority (P0 first), then
 * due time, then age; kept in the `jobs` table so it survives restarts.
 */
export interface StimulusQueue {
  enqueue(s: Stimulus, depth?: number): EnqueueResult;
  /**
   * The most urgent stimulus due by `nowMs`, marked in flight: it stays
   * stored until {@link StimulusQueue.done}, so a crash while it is handled
   * runs it again after the restart instead of losing it.
   */
  takeDue(nowMs: number): QueuedStimulus | undefined;
  /** A stimulus taken by `takeDue` was handled: remove it. */
  done(id: string): void;
  /**
   * A stimulus taken by `takeDue` waits again until `dueAt` (the night, a
   * pause, a retry) instead of being handled: it is no longer in flight, keeps
   * its id, count and age, and a later {@link StimulusQueue.done} for it changes
   * nothing. When a stimulus with the same key and label arrived while it was
   * in flight, the two become one (as {@link StimulusQueue.enqueue} would join
   * them). `payload` replaces the stored payload (e.g. a failure count).
   * Returns false when `id` is not in flight.
   */
  defer(id: string, dueAt: string, payload?: Record<string, unknown>): boolean;
  /** The earliest due time of anything waiting (epoch ms). */
  nextDueMs(): number | undefined;
  /** Everything waiting (not in flight), in the order it would run. */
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
      if (!p.success) {
        deps.onInvalid?.(r);
        continue;
      }
      // One in flight when the process stopped was not finished: it waits again.
      const { takenAt: _taken, ...q } = p.data;
      const loaded = q as QueuedStimulus;
      // A twin (same key and label) that arrived while it was in flight joins
      // it, so the restart does not run the same stimulus twice.
      const label = labelKey(loaded.audience);
      const twin = items.find((i) => i.key === loaded.key && labelKey(i.audience) === label);
      if (twin) {
        if (Date.parse(loaded.dueAt) < Date.parse(twin.dueAt)) twin.dueAt = loaded.dueAt;
        if (loaded.priority < twin.priority) twin.priority = loaded.priority;
        twin.payload = { ...twin.payload, ...loaded.payload };
        twin.depth = Math.min(twin.depth, loaded.depth);
        twin.count += loaded.count;
        if (Date.parse(loaded.enqueuedAt) < Date.parse(twin.enqueuedAt))
          twin.enqueuedAt = loaded.enqueuedAt;
        continue;
      }
      items.push(loaded);
    }
  const save = (): void => {
    deps.storage.saveState(STIMULI_JOB, items);
  };
  const waiting = (): QueuedStimulus[] => items.filter((i) => i.takenAt === undefined);
  return {
    enqueue(s, depth = 0) {
      const label = labelKey(s.audience);
      const old = waiting().find((i) => i.key === s.key && labelKey(i.audience) === label);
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
      const queued = waiting();
      if (queued.length > deps.max) {
        evicted = queued.sort(order).pop();
        if (evicted) items.splice(items.indexOf(evicted), 1);
      }
      save();
      return { id: q.id, coalesced: false, ...(evicted ? { evicted } : {}) };
    },
    takeDue(nowMs) {
      const due = waiting()
        .filter((i) => Date.parse(i.dueAt) <= nowMs)
        .sort(order)[0];
      if (!due) return undefined;
      due.takenAt = deps.clock.now().toISOString();
      save();
      const { takenAt: _taken, ...out } = due;
      return out;
    },
    done(id) {
      const i = items.findIndex((x) => x.id === id && x.takenAt !== undefined);
      if (i < 0) return;
      items.splice(i, 1);
      save();
    },
    defer(id, dueAt, payload) {
      const it = items.find((x) => x.id === id && x.takenAt !== undefined);
      if (!it) return false;
      delete it.takenAt;
      it.dueAt = dueAt;
      if (payload !== undefined) it.payload = payload;
      const label = labelKey(it.audience);
      const twin = waiting().find(
        (i) => i !== it && i.key === it.key && labelKey(i.audience) === label,
      );
      if (twin) {
        if (Date.parse(it.dueAt) < Date.parse(twin.dueAt)) twin.dueAt = it.dueAt;
        if (it.priority < twin.priority) twin.priority = it.priority;
        twin.payload = { ...it.payload, ...twin.payload };
        twin.depth = Math.min(twin.depth, it.depth);
        twin.count += it.count;
        items.splice(items.indexOf(it), 1);
      }
      save();
      return true;
    },
    nextDueMs() {
      let min: number | undefined;
      for (const i of waiting()) {
        const t = Date.parse(i.dueAt);
        if (min === undefined || t < min) min = t;
      }
      return min;
    },
    list: () => waiting().sort(order),
    size: () => waiting().length,
    has: (key) => waiting().some((i) => i.key === key),
  };
}
