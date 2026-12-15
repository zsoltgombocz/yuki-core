import {
  localDayKey,
  type ChannelId,
  type Clock,
  type IdGenerator,
  type MemoryId,
} from '@yuki/kernel';
import type { Db } from './db.js';

/** A conversation in one channel for one local day. */
export type SessionRecord = {
  id: string;
  channel: ChannelId;
  day: string;
  startedAt: string;
  endedAt: string | null;
  summaryMemoryId: MemoryId | null;
};

/** Conversation sessions. Contains no message content. */
export interface SessionRepository {
  /** The open session of `channel` for the current local day, created if needed. */
  current(channel: ChannelId): SessionRecord;
  /** A session by id. */
  get(id: string): SessionRecord | undefined;
  /** The most recent session of `channel` that started before `day` (`YYYY-MM-DD`). */
  previous(channel: ChannelId, day: string): SessionRecord | undefined;
  /** Sessions not yet closed. */
  listOpen(): SessionRecord[];
  /** Close a session, optionally linking its episode summary. */
  close(id: string, summaryMemoryId?: MemoryId): void;
}

type Row = {
  id: string;
  channel: string;
  day: string;
  started_at: string;
  ended_at: string | null;
  summary_memory_id: string | null;
};

const toRecord = (r: Row): SessionRecord => ({
  id: r.id,
  channel: r.channel,
  day: r.day,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  summaryMemoryId: r.summary_memory_id,
});

/** Create the SQLite {@link SessionRepository}. */
export function createSessionRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator; timezone: string },
): SessionRepository {
  const findOpen = db.prepare<[string, string], Row>(
    'SELECT * FROM sessions WHERE channel = ? AND day = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1',
  );
  return {
    current(channel) {
      const now = deps.clock.now();
      const day = localDayKey(now, deps.timezone);
      const existing = findOpen.get(channel, day);
      if (existing) return toRecord(existing);
      const id = deps.ids();
      db.prepare('INSERT INTO sessions (id, channel, day, started_at) VALUES (?, ?, ?, ?)').run(
        id,
        channel,
        day,
        now.toISOString(),
      );
      return {
        id,
        channel,
        day,
        startedAt: now.toISOString(),
        endedAt: null,
        summaryMemoryId: null,
      };
    },
    get(id) {
      const r = db.prepare<[string], Row>('SELECT * FROM sessions WHERE id = ?').get(id);
      return r ? toRecord(r) : undefined;
    },
    previous(channel, day) {
      const r = db
        .prepare<[string, string], Row>(
          'SELECT * FROM sessions WHERE channel = ? AND day < ? ORDER BY day DESC, started_at DESC LIMIT 1',
        )
        .get(channel, day);
      return r ? toRecord(r) : undefined;
    },
    listOpen: () =>
      db
        .prepare<[], Row>('SELECT * FROM sessions WHERE ended_at IS NULL ORDER BY started_at')
        .all()
        .map(toRecord),
    close(id, summaryMemoryId) {
      db.prepare(
        'UPDATE sessions SET ended_at = ?, summary_memory_id = coalesce(?, summary_memory_id) WHERE id = ?',
      ).run(deps.clock.now().toISOString(), summaryMemoryId ?? null, id);
    },
  };
}
