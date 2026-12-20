import type { Clock } from '@yuki/kernel';
import type { Db } from './db.js';

/**
 * How far an open promise can go on its own. Holds no promise content: the
 * text and its visibility stay on the memory, read through an audience.
 */
export type PromiseState = {
  /** It waits on the person or someone else: no heartbeat works on it. */
  waitingOnOther: boolean;
  /** Not before this time (ISO); null: whenever she can. */
  dueAt: string | null;
  /** When it last moved (recorded, kept, marked waiting, given a due time). */
  progressAt: string;
  /** When a heartbeat last worked on it. */
  heartbeatAt: string | null;
  /** When a conversation was last told to ask whether to keep or drop it. */
  staleAskedAt: string | null;
};

/** A change to a promise's state; every change counts as progress. */
export type PromiseStatePatch = {
  waitingOnOther?: boolean;
  dueAt?: string | null;
};

/** The state of promises, by memory id. A promise without a row has none yet. */
export interface PromiseStateRepository {
  /** The states that exist among `ids`. */
  get(ids: readonly string[]): Map<string, PromiseState>;
  /** Change a promise's state and record progress now (an empty patch only records progress). */
  update(id: string, patch: PromiseStatePatch): void;
  /** Record that a heartbeat worked on it now. */
  markHeartbeat(id: string): void;
  /** Record that a conversation was told to ask about them now. */
  markStaleAsked(ids: readonly string[]): void;
}

type Row = {
  memory_id: string;
  waiting_on_other: number;
  due_at: string | null;
  progress_at: string;
  heartbeat_at: string | null;
  stale_asked_at: string | null;
};

/** Create the SQLite {@link PromiseStateRepository}. */
export function createPromiseStateRepository(
  db: Db,
  deps: { clock: Clock },
): PromiseStateRepository {
  const one = db.prepare<[string], Row>('SELECT * FROM promise_states WHERE memory_id = ?');
  // A heartbeat or a stale ask on a promise without a row: its progress is when the memory last changed.
  const ensure = db.prepare<[string]>(
    `INSERT INTO promise_states (memory_id, progress_at)
       SELECT id, updated_at FROM memories WHERE id = ?
     ON CONFLICT(memory_id) DO NOTHING`,
  );
  return {
    get(ids) {
      const out = new Map<string, PromiseState>();
      for (const id of new Set(ids)) {
        const r = one.get(id);
        if (r)
          out.set(id, {
            waitingOnOther: r.waiting_on_other === 1,
            dueAt: r.due_at,
            progressAt: r.progress_at,
            heartbeatAt: r.heartbeat_at,
            staleAskedAt: r.stale_asked_at,
          });
      }
      return out;
    },
    update(id, patch) {
      const now = deps.clock.now().toISOString();
      db.transaction(() => {
        const prev = one.get(id);
        const waiting =
          patch.waitingOnOther === undefined
            ? (prev?.waiting_on_other ?? 0)
            : patch.waitingOnOther
              ? 1
              : 0;
        const due = patch.dueAt === undefined ? (prev?.due_at ?? null) : patch.dueAt;
        db.prepare(
          `INSERT INTO promise_states (memory_id, waiting_on_other, due_at, progress_at, heartbeat_at, stale_asked_at)
           VALUES (?, ?, ?, ?, ?, NULL)
           ON CONFLICT(memory_id) DO UPDATE SET waiting_on_other = excluded.waiting_on_other,
             due_at = excluded.due_at, progress_at = excluded.progress_at, stale_asked_at = NULL`,
        ).run(id, waiting, due, now, prev?.heartbeat_at ?? null);
      })();
    },
    markHeartbeat(id) {
      ensure.run(id);
      db.prepare('UPDATE promise_states SET heartbeat_at = ? WHERE memory_id = ?').run(
        deps.clock.now().toISOString(),
        id,
      );
    },
    markStaleAsked(ids) {
      const now = deps.clock.now().toISOString();
      db.transaction(() => {
        for (const id of ids) {
          ensure.run(id);
          db.prepare('UPDATE promise_states SET stale_asked_at = ? WHERE memory_id = ?').run(
            now,
            id,
          );
        }
      })();
    },
  };
}

/** Whether a promise has made no progress for `staleDays` and was not asked about since. */
export function isStalePromise(
  progressAt: string,
  staleAskedAt: string | null,
  nowMs: number,
  staleDays: number,
): boolean {
  const limit = staleDays * 86_400_000;
  if (nowMs - Date.parse(progressAt) < limit) return false;
  return staleAskedAt === null || nowMs - Date.parse(staleAskedAt) >= limit;
}
