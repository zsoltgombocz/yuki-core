import { z } from 'zod';
import type { ChannelId, Clock, EventId, IdGenerator, PersonId, RunId } from '@yuki/kernel';
import { visibilitySchema, type Visibility } from '@yuki/events';
import type { Db } from './db.js';
import { parseJsonColumn } from './json.js';
import { canSee, visibilitySql, type Audience } from './visibility.js';

/** A chat message stored in a session. */
export type MessageRecord = {
  id: string;
  sessionId: string;
  ts: string;
  role: 'user' | 'yuki';
  personId: PersonId | null;
  channel: ChannelId;
  text: string;
  visibility: Visibility;
  eventIds: EventId[];
  runId: RunId | null;
  platformMessageId: string | null;
  /** The closed segment this message belongs to; null while in the open segment. */
  segmentId: string | null;
  /** Yuki's mood tag on this message; null for user messages and untagged replies. */
  mood: string | null;
  /** The expression code appended to it; null when none. */
  expression: string | null;
  /** Her message: the pictures (workspace media paths) that actually went with it; absent when none. */
  attachments?: string[];
};

/** A full-text hit on a message. `rank` is bm25: lower is better. */
export type MessageHit = { message: MessageRecord; rank: number };

/** Options of {@link MessageRepository.listParticipated}. */
export type ParticipatedQuery = {
  participant: PersonId;
  since: string;
  channel?: ChannelId;
  excludeSessions?: readonly string[];
  limit?: number;
};

/** Options of {@link MessageRepository.search}. */
export type MessageSearchOptions = {
  /** Only messages this person wrote or that belong to a session this person took part in. */
  participant: PersonId;
  excludeIds?: readonly string[];
  /** Channels left out entirely (e.g. the current lane). */
  excludeSessions?: readonly string[];
  limit?: number;
};

/** Input of {@link MessageRepository.append}. */
export type NewMessage = {
  sessionId: string;
  role: 'user' | 'yuki';
  personId?: PersonId;
  channel: ChannelId;
  text: string;
  /** The channel's visibility (user messages: the event's; Yuki's: the output audience). */
  visibility: Visibility;
  eventIds?: EventId[];
  runId?: RunId;
  platformMessageId?: string;
  /** Yuki's mood tag. */
  mood?: string;
  /** The expression code appended to the reply. */
  expression?: string;
  /** Her message: the pictures (workspace media paths) that actually went with it. */
  attachments?: readonly string[];
  /** Defaults to the clock. */
  ts?: string;
};

/** Options of {@link MessageRepository.listChannel}. */
export type ChannelQuery = { since?: string; limit?: number; roles?: readonly ('user' | 'yuki')[] };

/** Messages. Every read takes the output audience. */
export interface MessageRepository {
  /** Store a message. Returns only its id. */
  append(input: NewMessage): { id: string };
  /** Set the platform id of a sent message (for reactions and replies). */
  setPlatformMessageId(id: string, platformMessageId: string): void;
  /** How many pictures went with one of her messages (no content; 0 when none or unknown). */
  picturesSent(id: string): number;
  /** Set the mood of one of Yuki's messages once it is known (a label made after delivery). */
  setMood(id: string, mood: string): void;
  /** Messages of a session visible to `audience`, oldest first; the newest `limit` when given. */
  listSession(sessionId: string, audience: Audience, opts?: { limit?: number }): MessageRecord[];
  /** Messages of a channel visible to `audience`, oldest first; the newest `limit` when given. */
  listChannel(channel: ChannelId, audience: Audience, opts?: ChannelQuery): MessageRecord[];
  /** A message by platform id, if visible to `audience`. */
  findByPlatformId(platformMessageId: string, audience: Audience): MessageRecord | undefined;
  /** Id and author role of the message with this platform id (no content), for feedback. */
  refByPlatformId(platformMessageId: string): { id: string; role: 'user' | 'yuki' } | undefined;
  /** Timestamp of the last message in a channel (no content). */
  lastActivity(channel: ChannelId): string | undefined;
  /** Id of the message stored for an event, if any (no content); keeps replay idempotent. */
  idForEvent(eventId: EventId): string | undefined;
  /** When the person and Yuki last wrote in a channel (no content); used for awareness stubs. */
  activitySummary(channel: ChannelId): ActivitySummary;
  /** Messages of every channel visible to `audience` since an instant, oldest first (Today). */
  listSince(
    audience: Audience,
    since: string,
    opts?: { excludeSessions?: readonly string[]; limit?: number },
  ): MessageRecord[];
  /**
   * Messages of the conversations (sessions) a person took part in since an
   * instant, Yuki's replies included, oldest first; the newest `limit` are
   * kept. Backs `conversation_lookup`.
   */
  listParticipated(audience: Audience, opts: ParticipatedQuery): MessageRecord[];
  /** Full-text search over user messages (never Yuki's), scoped to a participant. */
  search(audience: Audience, query: string, opts: MessageSearchOptions): MessageHit[];
  /** Up to `radius` visible messages before and after one message in its session, in order. */
  around(id: string, audience: Audience, radius: number): MessageRecord[];
  /** Channels where a person wrote since an instant (no content). */
  channelsOf(personId: PersonId, since: string): ChannelId[];
  /**
   * The expressions of Yuki's last `limit` messages in a channel, newest
   * first (only codes from the owner's pools, no content).
   */
  recentExpressions(channel: ChannelId, limit: number): string[];
}

/** Content-free activity of one channel. */
export type ActivitySummary = { lastUserAt: string | undefined; lastYukiAt: string | undefined };

type Row = {
  id: string;
  session_id: string;
  ts: string;
  role: 'user' | 'yuki';
  person_id: string | null;
  channel: string;
  text: string;
  visibility_json: string;
  event_ids_json: string;
  run_id: string | null;
  platform_message_id: string | null;
  segment_id: string | null;
  mood: string | null;
  expression: string | null;
  attachments_json?: string | null;
};

const eventIdsSchema = z.array(z.string());

/** Create the SQLite {@link MessageRepository}. */
export function createMessageRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): MessageRepository {
  const toRecord = (r: Row): MessageRecord => ({
    id: r.id,
    sessionId: r.session_id,
    ts: r.ts,
    role: r.role,
    personId: r.person_id,
    channel: r.channel,
    text: r.text,
    visibility: parseJsonColumn(
      visibilitySchema,
      r.visibility_json,
      `messages.visibility_json(${r.id})`,
    ),
    eventIds: parseJsonColumn(eventIdsSchema, r.event_ids_json, `messages.event_ids_json(${r.id})`),
    runId: r.run_id,
    platformMessageId: r.platform_message_id,
    segmentId: r.segment_id,
    mood: r.mood,
    expression: r.expression,
    ...((a) => (a.length > 0 ? { attachments: a } : {}))(
      r.attachments_json === undefined || r.attachments_json === null
        ? []
        : parseJsonColumn(eventIdsSchema, r.attachments_json, `messages.attachments_json(${r.id})`),
    ),
  });

  const guard = (records: MessageRecord[], audience: Audience): MessageRecord[] => {
    for (const r of records) {
      if (!canSee(r.visibility, audience))
        throw new Error(`visibility filter failed for message ${r.id}`);
    }
    return records;
  };

  const newestFirstThenReverse = (
    sql: string,
    params: unknown[],
    limit: number | undefined,
  ): Row[] => {
    if (limit === undefined)
      return db.prepare<unknown[], Row>(`${sql} ORDER BY ts ASC, id ASC`).all(...params);
    return db
      .prepare<unknown[], Row>(`${sql} ORDER BY ts DESC, id DESC LIMIT ?`)
      .all(...params, limit)
      .reverse();
  };

  return {
    append(input) {
      const id = deps.ids();
      db.prepare(
        `INSERT INTO messages (id, session_id, ts, role, person_id, channel, text, visibility_json, event_ids_json,
          run_id, platform_message_id, mood, expression, attachments_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.sessionId,
        input.ts ?? deps.clock.now().toISOString(),
        input.role,
        input.personId ?? null,
        input.channel,
        input.text,
        JSON.stringify(input.visibility),
        JSON.stringify(input.eventIds ?? []),
        input.runId ?? null,
        input.platformMessageId ?? null,
        input.mood ?? null,
        input.expression ?? null,
        input.attachments !== undefined && input.attachments.length > 0
          ? JSON.stringify(input.attachments)
          : null,
      );
      return { id };
    },
    picturesSent(id) {
      const r = db
        .prepare<[string], { a: string | null }>(
          'SELECT attachments_json AS a FROM messages WHERE id = ?',
        )
        .get(id);
      const a = r?.a ?? null;
      if (a === null) return 0;
      const p = eventIdsSchema.safeParse(JSON.parse(a));
      return p.success ? p.data.length : 0;
    },
    setPlatformMessageId(id, platformMessageId) {
      db.prepare('UPDATE messages SET platform_message_id = ? WHERE id = ?').run(
        platformMessageId,
        id,
      );
    },
    setMood(id, mood) {
      db.prepare("UPDATE messages SET mood = ? WHERE id = ? AND role = 'yuki'").run(mood, id);
    },
    listSession(sessionId, audience, opts = {}) {
      const v = visibilitySql('visibility_json', audience);
      const rows = newestFirstThenReverse(
        `SELECT * FROM messages WHERE session_id = ? AND ${v.sql}`,
        [sessionId, ...v.params],
        opts.limit,
      );
      return guard(rows.map(toRecord), audience);
    },
    listChannel(channel, audience, opts = {}) {
      const v = visibilitySql('visibility_json', audience);
      const where = ['channel = ?', v.sql];
      const params: unknown[] = [channel, ...v.params];
      if (opts.since !== undefined) {
        where.push('ts >= ?');
        params.push(opts.since);
      }
      if (opts.roles && opts.roles.length > 0) {
        where.push(`role IN (${opts.roles.map(() => '?').join(',')})`);
        params.push(...opts.roles);
      }
      const rows = newestFirstThenReverse(
        `SELECT * FROM messages WHERE ${where.join(' AND ')}`,
        params,
        opts.limit,
      );
      return guard(rows.map(toRecord), audience);
    },
    findByPlatformId(platformMessageId, audience) {
      const v = visibilitySql('visibility_json', audience);
      const row = db
        .prepare<unknown[], Row>(
          `SELECT * FROM messages WHERE platform_message_id = ? AND ${v.sql} LIMIT 1`,
        )
        .get(platformMessageId, ...v.params);
      return row ? guard([toRecord(row)], audience)[0] : undefined;
    },
    activitySummary(channel) {
      const rows = db
        .prepare<[string], { role: 'user' | 'yuki'; ts: string | null }>(
          'SELECT role, max(ts) AS ts FROM messages WHERE channel = ? GROUP BY role',
        )
        .all(channel);
      return {
        lastUserAt: rows.find((r) => r.role === 'user')?.ts ?? undefined,
        lastYukiAt: rows.find((r) => r.role === 'yuki')?.ts ?? undefined,
      };
    },
    refByPlatformId(platformMessageId) {
      return db
        .prepare<[string], { id: string; role: 'user' | 'yuki' }>(
          'SELECT id, role FROM messages WHERE platform_message_id = ? LIMIT 1',
        )
        .get(platformMessageId);
    },
    idForEvent(eventId) {
      return db
        .prepare<[string], { id: string }>(
          'SELECT m.id FROM messages m, json_each(m.event_ids_json) e WHERE e.value = ? LIMIT 1',
        )
        .get(eventId)?.id;
    },
    listSince(audience, since, opts = {}) {
      const v = visibilitySql('visibility_json', audience);
      const where = ['ts >= ?', v.sql];
      const params: unknown[] = [since, ...v.params];
      const ex = opts.excludeSessions ?? [];
      if (ex.length > 0) {
        where.push(`session_id NOT IN (${ex.map(() => '?').join(',')})`);
        params.push(...ex);
      }
      const rows = newestFirstThenReverse(
        `SELECT * FROM messages WHERE ${where.join(' AND ')}`,
        params,
        opts.limit ?? 2000,
      );
      return guard(rows.map(toRecord), audience);
    },
    listParticipated(audience, opts) {
      const v = visibilitySql('visibility_json', audience);
      const where = [
        'ts >= ?',
        v.sql,
        '(person_id = ? OR session_id IN (SELECT session_id FROM messages WHERE person_id = ?))',
      ];
      const params: unknown[] = [opts.since, ...v.params, opts.participant, opts.participant];
      if (opts.channel !== undefined) {
        where.push('channel = ?');
        params.push(opts.channel);
      }
      const ex = opts.excludeSessions ?? [];
      if (ex.length > 0) {
        where.push(`session_id NOT IN (${ex.map(() => '?').join(',')})`);
        params.push(...ex);
      }
      const rows = newestFirstThenReverse(
        `SELECT * FROM messages WHERE ${where.join(' AND ')}`,
        params,
        opts.limit ?? 100,
      );
      return guard(rows.map(toRecord), audience);
    },
    search(audience, query, opts) {
      const match = toFts(query);
      if (match === undefined) return [];
      const v = visibilitySql('m.visibility_json', audience);
      const where = [
        'messages_fts MATCH ?',
        "m.role = 'user'",
        v.sql,
        '(m.person_id = ? OR m.session_id IN (SELECT session_id FROM messages WHERE person_id = ?))',
      ];
      const params: unknown[] = [match, ...v.params, opts.participant, opts.participant];
      const ex = opts.excludeIds ?? [];
      if (ex.length > 0) {
        where.push(`m.id NOT IN (${ex.map(() => '?').join(',')})`);
        params.push(...ex);
      }
      const exs = opts.excludeSessions ?? [];
      if (exs.length > 0) {
        where.push(`m.session_id NOT IN (${exs.map(() => '?').join(',')})`);
        params.push(...exs);
      }
      const rows = db
        .prepare<unknown[], Row & { rank: number }>(
          `SELECT m.*, bm25(messages_fts) AS rank FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
           WHERE ${where.join(' AND ')} ORDER BY rank ASC, m.ts DESC LIMIT ?`,
        )
        .all(...params, opts.limit ?? 20);
      const hits = rows.map((r) => ({ message: toRecord(r), rank: r.rank }));
      guard(
        hits.map((h) => h.message),
        audience,
      );
      return hits;
    },
    around(id, audience, radius) {
      const center = db
        .prepare<[string], { session_id: string; ts: string }>(
          'SELECT session_id, ts FROM messages WHERE id = ?',
        )
        .get(id);
      if (!center) return [];
      const v = visibilitySql('visibility_json', audience);
      const before = db
        .prepare<unknown[], Row>(
          `SELECT * FROM messages WHERE session_id = ? AND (ts < ? OR (ts = ? AND id < ?)) AND ${v.sql}
           ORDER BY ts DESC, id DESC LIMIT ?`,
        )
        .all(center.session_id, center.ts, center.ts, id, ...v.params, radius)
        .reverse();
      const self = db
        .prepare<unknown[], Row>(`SELECT * FROM messages WHERE id = ? AND ${v.sql}`)
        .all(id, ...v.params);
      const after = db
        .prepare<unknown[], Row>(
          `SELECT * FROM messages WHERE session_id = ? AND (ts > ? OR (ts = ? AND id > ?)) AND ${v.sql}
           ORDER BY ts ASC, id ASC LIMIT ?`,
        )
        .all(center.session_id, center.ts, center.ts, id, ...v.params, radius);
      return guard([...before, ...self, ...after].map(toRecord), audience);
    },
    recentExpressions(channel, limit) {
      if (limit <= 0) return [];
      return db
        .prepare<[string, number], { expression: string | null }>(
          `SELECT expression FROM messages WHERE channel = ? AND role = 'yuki' ORDER BY ts DESC, id DESC LIMIT ?`,
        )
        .all(channel, limit)
        .flatMap((r) => (r.expression !== null ? [r.expression] : []));
    },
    channelsOf(personId, since) {
      return db
        .prepare<[string, string], { channel: string }>(
          'SELECT DISTINCT channel FROM messages WHERE person_id = ? AND ts >= ?',
        )
        .all(personId, since)
        .map((r) => r.channel);
    },
    lastActivity(channel) {
      return (
        db
          .prepare<[string], { ts: string }>('SELECT max(ts) AS ts FROM messages WHERE channel = ?')
          .get(channel)?.ts ?? undefined
      );
    },
  };
}

/** Quoted unicode word tokens OR-ed, as in memory search. */
function toFts(text: string): string | undefined {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  if (!tokens) return undefined;
  return [...new Set(tokens)]
    .slice(0, 32)
    .map((t) => `"${t}"`)
    .join(' OR ');
}
