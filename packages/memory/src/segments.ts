import type { ChannelId, Clock, IdGenerator, MemoryId } from '@yuki/kernel';
import { visibilitySchema, type Visibility } from '@yuki/events';
import type { Db } from './db.js';
import { parseJsonColumn } from './json.js';
import type { MemoryRecord, MemoryRepository } from './memories.js';
import type { MessageRecord, MessageRepository } from './messages.js';
import { joinTaint, type Audience } from './visibility.js';

/** Segment status. */
export type SegmentStatus = 'pending' | 'summarized' | 'verbatim';

/**
 * Fact-extraction state of a segment. `none`: nothing to
 * extract (closed before the feature, no common label, or no person spoke).
 */
export type SegmentFactsStatus = 'none' | 'pending' | 'done' | 'failed';

/** The open (not yet segmented) messages of one session: counts and times only. */
export type OpenSegment = {
  sessionId: string;
  channel: ChannelId;
  count: number;
  firstTs: string;
  lastTs: string;
};

/** A closed segment, without content. */
export type SegmentMeta = {
  id: string;
  channel: ChannelId;
  sessionId: string;
  startTs: string;
  endTs: string;
  messageCount: number;
  status: SegmentStatus;
  memoryId: MemoryId | null;
  attempts: number;
  /** Join of the message labels; null when they have no common audience. */
  visibility: Visibility | null;
  factsStatus: SegmentFactsStatus;
};

/** Segments of lanes. Reads of content take an audience. */
export interface SegmentRepository {
  /** Sessions that have open messages. */
  open(): OpenSegment[];
  /**
   * Close the oldest `max` (default: all) open messages of a session into a
   * segment; status `pending` when it has at least `minToSummarize` messages,
   * else `verbatim`. Returns the segment, or undefined when nothing is open.
   */
  close(sessionId: string, opts: { max?: number; minToSummarize: number }): SegmentMeta | undefined;
  /** Segments waiting for a summary, oldest first. */
  pending(limit?: number): SegmentMeta[];
  /** Every segment of a session, oldest first (no content). */
  ofSession(sessionId: string): SegmentMeta[];
  get(id: string): SegmentMeta | undefined;
  /** Messages of a segment visible to `audience`, in order. */
  messagesOf(id: string, audience: Audience): MessageRecord[];
  markSummarized(id: string, memoryId: MemoryId): void;
  /** Count a failed summary; after `maxAttempts` the segment stays verbatim. */
  markFailed(id: string, maxAttempts: number): SegmentStatus;
  /** Segments waiting for fact extraction, oldest first. */
  factsPending(limit?: number): SegmentMeta[];
  /** Record an extraction: `done`, or a failed attempt (after `maxAttempts`: `failed`). */
  markFacts(id: string, outcome: 'done' | 'failed', maxAttempts: number): SegmentFactsStatus;
  /** Summaries of the given segments that `audience` may see, by segment id. */
  summaries(ids: readonly string[], audience: Audience): Map<string, MemoryRecord>;
}

type Row = {
  id: string;
  channel: string;
  session_id: string;
  start_ts: string;
  end_ts: string;
  message_count: number;
  status: SegmentStatus;
  memory_id: string | null;
  attempts: number;
  visibility_json: string | null;
  facts_status: SegmentFactsStatus;
};

/** Create the SQLite {@link SegmentRepository}. */
export function createSegmentRepository(
  db: Db,
  deps: {
    clock: Clock;
    ids: IdGenerator;
    messages: Pick<MessageRepository, 'listSession'>;
    memories: Pick<MemoryRepository, 'get'>;
  },
): SegmentRepository {
  const toMeta = (r: Row): SegmentMeta => ({
    id: r.id,
    channel: r.channel,
    sessionId: r.session_id,
    startTs: r.start_ts,
    endTs: r.end_ts,
    messageCount: r.message_count,
    status: r.status,
    memoryId: r.memory_id,
    attempts: r.attempts,
    visibility:
      r.visibility_json === null
        ? null
        : parseJsonColumn(visibilitySchema, r.visibility_json, `segments(${r.id})`),
    factsStatus: r.facts_status,
  });
  const getRow = db.prepare<[string], Row>('SELECT * FROM segments WHERE id = ?');

  return {
    open() {
      return db
        .prepare<
          [],
          { session_id: string; channel: string; n: number; first: string; last: string }
        >(
          `SELECT session_id, channel, count(*) AS n, min(ts) AS first, max(ts) AS last
           FROM messages WHERE segment_id IS NULL GROUP BY session_id, channel ORDER BY first`,
        )
        .all()
        .map((r) => ({
          sessionId: r.session_id,
          channel: r.channel,
          count: r.n,
          firstTs: r.first,
          lastTs: r.last,
        }));
    },

    close(sessionId, opts) {
      return db.transaction(() => {
        const rows = db
          .prepare<
            [string, number],
            {
              id: string;
              ts: string;
              channel: string;
              visibility_json: string;
              role: string;
              person_id: string | null;
            }
          >(
            `SELECT id, ts, channel, visibility_json, role, person_id FROM messages
             WHERE session_id = ? AND segment_id IS NULL ORDER BY ts ASC, id ASC LIMIT ?`,
          )
          .all(sessionId, opts.max ?? -1);
        const first = rows[0];
        const last = rows.at(-1);
        if (!first || !last) return undefined;
        let label: Visibility | null = null;
        for (const r of rows) {
          const v = parseJsonColumn(visibilitySchema, r.visibility_json, `messages(${r.id})`);
          if (label === null) {
            label = v;
            continue;
          }
          const j = joinTaint(label, v);
          if (!j.ok) {
            label = null;
            break;
          }
          label = j.value;
        }
        const id = deps.ids();
        const status: SegmentStatus =
          rows.length >= opts.minToSummarize && label !== null ? 'pending' : 'verbatim';
        const someoneSpoke = rows.some((r) => r.role === 'user' && r.person_id !== null);
        const facts: SegmentFactsStatus = label !== null && someoneSpoke ? 'pending' : 'none';
        db.prepare(
          `INSERT INTO segments (id, channel, session_id, start_ts, end_ts, message_count, status, visibility_json, closed_at, facts_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          first.channel,
          sessionId,
          first.ts,
          last.ts,
          rows.length,
          status,
          label === null ? null : JSON.stringify(label),
          deps.clock.now().toISOString(),
          facts,
        );
        const mark = db.prepare('UPDATE messages SET segment_id = ? WHERE id = ?');
        for (const r of rows) mark.run(id, r.id);
        const row = getRow.get(id);
        if (!row) throw new Error('segment vanished');
        return toMeta(row);
      })();
    },

    pending(limit = 20) {
      return db
        .prepare<[number], Row>(
          "SELECT * FROM segments WHERE status = 'pending' ORDER BY start_ts LIMIT ?",
        )
        .all(limit)
        .map(toMeta);
    },

    ofSession(sessionId) {
      return db
        .prepare<[string], Row>('SELECT * FROM segments WHERE session_id = ? ORDER BY start_ts')
        .all(sessionId)
        .map(toMeta);
    },

    get(id) {
      const r = getRow.get(id);
      return r ? toMeta(r) : undefined;
    },

    messagesOf(id, audience) {
      const seg = getRow.get(id);
      if (!seg) return [];
      return deps.messages.listSession(seg.session_id, audience).filter((m) => m.segmentId === id);
    },

    markSummarized(id, memoryId) {
      db.prepare("UPDATE segments SET status = 'summarized', memory_id = ? WHERE id = ?").run(
        memoryId,
        id,
      );
    },

    markFailed(id, maxAttempts) {
      db.prepare(
        "UPDATE segments SET attempts = attempts + 1, status = CASE WHEN attempts + 1 >= ? THEN 'verbatim' ELSE status END WHERE id = ?",
      ).run(maxAttempts, id);
      return getRow.get(id)?.status ?? 'verbatim';
    },

    factsPending(limit = 20) {
      return db
        .prepare<[number], Row>(
          "SELECT * FROM segments WHERE facts_status = 'pending' ORDER BY start_ts LIMIT ?",
        )
        .all(limit)
        .map(toMeta);
    },

    markFacts(id, outcome, maxAttempts) {
      if (outcome === 'done')
        db.prepare("UPDATE segments SET facts_status = 'done' WHERE id = ?").run(id);
      else
        db.prepare(
          "UPDATE segments SET facts_attempts = facts_attempts + 1, facts_status = CASE WHEN facts_attempts + 1 >= ? THEN 'failed' ELSE facts_status END WHERE id = ?",
        ).run(maxAttempts, id);
      return getRow.get(id)?.facts_status ?? 'failed';
    },

    summaries(ids, audience) {
      const out = new Map<string, MemoryRecord>();
      for (const id of new Set(ids)) {
        const r = getRow.get(id);
        if (r?.status !== 'summarized' || r.memory_id === null) continue;
        const m = deps.memories.get(r.memory_id, audience);
        if (m) out.set(id, m);
      }
      return out;
    },
  };
}
