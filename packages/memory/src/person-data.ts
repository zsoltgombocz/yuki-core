import type { ChannelId, PersonId } from '@yuki/kernel';
import { visibilitySchema, type Visibility } from '@yuki/events';
import type { Db } from './db.js';
import { parseJsonColumn } from './json.js';
import { PURGED_TEXT, type MemoryRepository } from './memories.js';
import type { MessageRepository } from './messages.js';
import { MIND_FORGET_KEPT_TYPES } from './mind-forget.js';
import { privateTo } from './visibility.js';

/** A message of a person's own talk lane as their copy of their data shows it. */
export type PersonDataMessage = {
  id: string;
  /** `person`: what they wrote; `yuki`: her reply. */
  role: 'person' | 'yuki';
  text: string;
  time: string;
  mood?: string;
  expression?: string;
};

/** A memory entry private to the person alone. */
export type PersonDataMemory = {
  id: string;
  kind: string;
  title: string | null;
  content: string;
  status: string;
  createdAt: string;
  updatedAt: string;
};

/** A mind node private to the person alone (not one that only mirrors a memory entry). */
export type PersonDataMindNode = {
  id: string;
  type: string;
  title: string;
  body: string;
  status: string;
  createdAt: string;
  updatedAt: string;
};

/** Everything {@link PersonDataStore.collect} found, newest kept when a bound cuts. */
export type PersonDataCollection = {
  messages: PersonDataMessage[];
  memories: PersonDataMemory[];
  mindNodes: PersonDataMindNode[];
  /** Which parts had more than their bound. */
  truncated: { messages: boolean; memories: boolean; mindNodes: boolean };
};

/** How many rows of each part {@link PersonDataStore.collect} reads at most. */
export type PersonDataLimits = { messages: number; memories: number; mindNodes: number };

/** What {@link PersonDataStore.erase} removed (counts only). */
export type PersonDataErased = {
  messages: number;
  memories: number;
  mindNodes: number;
  thoughts: number;
  /**
   * Picture files that only their deleted messages used: the caller removes them from disk (a
   * file shared with anything still stored stays).
   */
  files: string[];
};

/**
 * A person's own data, for their copy of it and for deleting it at their request. Only what
 * is private to that person alone counts: a label naming anyone else (the owner, a group, a
 * channel) or a public one is never read or removed here, so nothing of another person's
 * reaches the copy and nothing shared with others is taken from them.
 */
export interface PersonDataStore {
  /** Their talk lane's messages and the memories and mind nodes private to them alone. */
  collect(personId: PersonId, lane: ChannelId, limits: PersonDataLimits): PersonDataCollection;
  /**
   * Delete their talk lane (messages, its conversation summaries and sessions, the stored
   * events' text and pictures) and forget for good what is private to them alone: memory
   * entries and mind nodes through the forget machinery (derived thoughts scrubbed), their
   * vectors, their day lines and reminders. One transaction.
   */
  erase(personId: PersonId, lane: ChannelId): PersonDataErased;
}

/** Dependencies of {@link createPersonDataStore}. */
export type PersonDataStoreDeps = {
  memories: Pick<MemoryRepository, 'purge' | 'purgeMind'>;
  messages: Pick<MessageRepository, 'listChannel'>;
};

/** SQL: the label in `col` is private to exactly one person (the single parameter). */
const exactlyPrivate = (col: string): string =>
  `(json_extract(${col}, '$.kind') = 'private' AND json_array_length(${col}, '$.audience') = 1
    AND json_extract(${col}, '$.audience[0]') = ?)`;

/** In code again (the SQL filter is not trusted alone): private to exactly this person. */
function isOnlyFor(v: Visibility, personId: PersonId): boolean {
  return v.kind === 'private' && v.audience.length === 1 && v.audience[0] === personId;
}

/** Create the SQLite {@link PersonDataStore}. */
export function createPersonDataStore(db: Db, deps: PersonDataStoreDeps): PersonDataStore {
  const label = (text: string, where: string): Visibility =>
    parseJsonColumn(visibilitySchema, text, where);

  return {
    collect(personId, lane, limits) {
      // The lane's messages through the audience-scoped read, then only those for them alone.
      const lanes = deps.messages
        .listChannel(lane, privateTo(personId), { limit: limits.messages + 1 })
        .filter((m) => isOnlyFor(m.visibility, personId));
      const messages = lanes.slice(-limits.messages).map((m): PersonDataMessage => ({
        id: m.id,
        role: m.role === 'yuki' ? 'yuki' : 'person',
        text: m.text,
        time: m.ts,
        ...(m.mood !== null ? { mood: m.mood } : {}),
        ...(m.expression !== null ? { expression: m.expression } : {}),
      }));

      type MemoryRow = {
        id: string;
        kind: string;
        title: string | null;
        content: string;
        status: string;
        created_at: string;
        updated_at: string;
        visibility_json: string;
      };
      const memoryRows = db
        .prepare<[string, number], MemoryRow>(
          `SELECT id, kind, title, content, status, created_at, updated_at, visibility_json
           FROM memories WHERE status != 'deleted' AND ${exactlyPrivate('visibility_json')}
           ORDER BY updated_at DESC, seq DESC LIMIT ?`,
        )
        .all(personId, limits.memories + 1)
        .filter((r) => isOnlyFor(label(r.visibility_json, `memories ${r.id}`), personId));
      const memories = memoryRows.slice(0, limits.memories).map((r): PersonDataMemory => ({
        id: r.id,
        kind: r.kind,
        title: r.title,
        content: r.content,
        status: r.status,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));

      type NodeRow = {
        id: string;
        type: string;
        title: string;
        body: string;
        status: string;
        created_at: string;
        updated_at: string;
        visibility_json: string;
      };
      const nodeRows = db
        .prepare<[string, number], NodeRow>(
          `SELECT id, type, title, body, status, created_at, updated_at, visibility_json
           FROM mind_nodes WHERE ${exactlyPrivate('visibility_json')}
             AND (legacy_ref IS NULL OR legacy_ref NOT LIKE 'memories:%')
           ORDER BY updated_at DESC, id DESC LIMIT ?`,
        )
        .all(personId, limits.mindNodes + 1)
        .filter((r) => isOnlyFor(label(r.visibility_json, `mind_nodes ${r.id}`), personId));
      const mindNodes = nodeRows.slice(0, limits.mindNodes).map((r): PersonDataMindNode => ({
        id: r.id,
        type: r.type,
        title: r.title,
        body: r.body,
        status: r.status,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));

      return {
        messages,
        memories,
        mindNodes,
        truncated: {
          messages: lanes.length > limits.messages,
          memories: memoryRows.length > limits.memories,
          mindNodes: nodeRows.length > limits.mindNodes,
        },
      };
    },

    erase(personId, lane) {
      const out: PersonDataErased = {
        messages: 0,
        memories: 0,
        mindNodes: 0,
        thoughts: 0,
        files: [],
      };
      const onlyFor = (rows: { id: string; visibility_json: string }[], table: string): string[] =>
        rows
          .filter((r) => isOnlyFor(label(r.visibility_json, `${table} ${r.id}`), personId))
          .map((r) => r.id);
      type IdRow = { id: string; visibility_json: string };
      db.transaction(() => {
        // Her mind first, through the forget machinery: nodes private to them alone (never
        // the kept types: a person's anchor, an ability, the owner's content desk), the old
        // entries they mirror, and the thoughts derived from them.
        const kept = MIND_FORGET_KEPT_TYPES.map(() => '?').join(',');
        const nodeRows = db
          .prepare<string[], IdRow & { legacy_ref: string | null }>(
            `SELECT id, visibility_json, legacy_ref FROM mind_nodes
             WHERE type NOT IN (${kept}) AND ${exactlyPrivate('visibility_json')}`,
          )
          .all(...MIND_FORGET_KEPT_TYPES, personId);
        const nodeIds = onlyFor(nodeRows, 'mind_nodes');
        // A node that only mirrors a memory entry is counted as that entry.
        const mirrors = new Set(
          nodeRows.filter((r) => r.legacy_ref?.startsWith('memories:') === true).map((r) => r.id),
        );
        const mind = deps.memories.purgeMind(nodeIds);
        out.mindNodes = mind.nodes.filter((id) => !mirrors.has(id)).length;
        out.thoughts = mind.thoughts;
        // Then the memory entries private to them alone, purged for good like a forget.
        const memoryIds = onlyFor(
          db
            .prepare<[string], IdRow>(
              `SELECT id, visibility_json FROM memories
               WHERE status != 'deleted' AND ${exactlyPrivate('visibility_json')}`,
            )
            .all(personId),
          'memories',
        );
        const purged = [...mind.memories.map((m) => m.id), ...deps.memories.purge(memoryIds)];
        out.memories = purged.length;
        const dropVector = db.prepare('DELETE FROM embeddings WHERE memory_id = ?');
        for (const id of purged) dropVector.run(id);
        // Thoughts private to them alone that no removed node named.
        const thoughtIds = onlyFor(
          db
            .prepare<[string, string], IdRow>(
              `SELECT id, visibility_json FROM thoughts
               WHERE text != ? AND ${exactlyPrivate('visibility_json')}`,
            )
            .all(PURGED_TEXT, personId),
          'thoughts',
        );
        for (const id of thoughtIds) {
          db.prepare('UPDATE thoughts SET text = ? WHERE id = ?').run(PURGED_TEXT, id);
          db.prepare("DELETE FROM mind_vectors WHERE item_kind = 'thought' AND item_id = ?").run(
            id,
          );
        }
        out.thoughts += thoughtIds.length;
        // Their talk lane: it is theirs alone (one lane per person), so all of it goes.
        const inLane = 'SELECT id FROM messages WHERE channel = ?';
        db.prepare(`DELETE FROM feedback WHERE message_id IN (${inLane})`).run(lane);
        db.prepare(
          `DELETE FROM mind_vectors WHERE item_kind = 'reply' AND item_id IN (${inLane})`,
        ).run(lane);
        out.messages = db.prepare('DELETE FROM messages WHERE channel = ?').run(lane).changes;
        db.prepare('DELETE FROM segments WHERE channel = ?').run(lane);
        db.prepare('DELETE FROM sessions WHERE channel = ?').run(lane);
        // The events the lane's messages came from: their text, name and pictures go; the row
        // stays as a bare record of what was processed.
        const pictures = db
          .prepare<[string], { sha256: string; storage_path: string }>(
            `SELECT DISTINCT sha256, storage_path FROM attachments
             WHERE event_id IN (SELECT id FROM events WHERE channel = ?)`,
          )
          .all(lane);
        db.prepare(
          'DELETE FROM attachments WHERE event_id IN (SELECT id FROM events WHERE channel = ?)',
        ).run(lane);
        // Files are stored by content: one goes only when nothing stored uses it any more.
        const stillUsed = db.prepare<[string, string], { n: number }>(
          `SELECT (SELECT COUNT(*) FROM attachments WHERE sha256 = ?)
                + (SELECT COUNT(*) FROM run_attachments WHERE sha256 = ?) AS n`,
        );
        for (const p of pictures)
          if ((stillUsed.get(p.sha256, p.sha256)?.n ?? 0) === 0) out.files.push(p.storage_path);
        db.prepare(
          `UPDATE events SET text = NULL, person_name = NULL, attachments_json = '[]', meta_json = '{}'
           WHERE channel = ?`,
        ).run(lane);
        // Day lines and reminders private to them alone.
        const dayIds = onlyFor(
          db
            .prepare<[string], IdRow>(
              `SELECT id, visibility_json FROM day_events WHERE ${exactlyPrivate('visibility_json')}`,
            )
            .all(personId),
          'day_events',
        );
        for (const id of dayIds) db.prepare('DELETE FROM day_events WHERE id = ?').run(id);
        const reminderIds = onlyFor(
          db
            .prepare<[string], IdRow>(
              `SELECT id, visibility_json FROM reminders WHERE ${exactlyPrivate('visibility_json')}`,
            )
            .all(personId),
          'reminders',
        );
        for (const id of reminderIds)
          db.prepare(
            `UPDATE reminders SET note = ?, status = CASE status WHEN 'pending' THEN 'cancelled' ELSE status END
             WHERE id = ?`,
          ).run(PURGED_TEXT, id);
      })();
      return out;
    },
  };
}
