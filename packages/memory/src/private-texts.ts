import type { Db } from './db.js';

/**
 * A private text for the output guard: id and text, never shown to anyone, and who
 * may see it (the private audience, as stored; absent when unknown).
 */
export type PrivateText = { id: string; text: string; audience?: readonly string[] };

type Row = { id: string; text: string; aud: string | null };

/** A row with its audience parsed (a broken or missing audience stays unknown). */
function withAudience(r: Row): PrivateText {
  if (r.aud === null) return { id: r.id, text: r.text };
  try {
    const a: unknown = JSON.parse(r.aud);
    return Array.isArray(a) && a.every((x) => typeof x === 'string')
      ? { id: r.id, text: r.text, audience: a }
      : { id: r.id, text: r.text };
  } catch {
    return { id: r.id, text: r.text };
  }
}

/**
 * The private texts minus those only the owner could ever see: for a post the owner
 * reviews and approves, the owner's own DM and what came from it are the owner's to
 * make public. Anyone else's private text (or one whose audience is unknown) still counts.
 */
export function withoutOwnerOnly(source: PrivateTextSource, ownerId: string): PrivateTextSource {
  return {
    privateTexts(sinceIso) {
      return source
        .privateTexts(sinceIso)
        .filter((t) => !(t.audience?.length === 1 && t.audience[0] === ownerId));
    },
  };
}

/**
 * Source of private texts for the n-gram output guard. It is the
 * one deliberately unscoped read: it returns texts only to compare against a
 * public output, and it carries no visibility label.
 */
export interface PrivateTextSource {
  /**
   * Every live private memory, every live private mind node (title and body),
   * every private thought still kept, and private messages since `sinceIso`.
   */
  privateTexts(sinceIso: string): PrivateText[];
}

/** Create the SQLite {@link PrivateTextSource}. */
export function createPrivateTextSource(db: Db): PrivateTextSource {
  return {
    privateTexts(sinceIso) {
      const memories = db
        .prepare<[], Row>(
          `SELECT id, content AS text, json_extract(visibility_json, '$.audience') AS aud FROM memories
           WHERE json_extract(visibility_json, '$.kind') = 'private' AND status != 'deleted'`,
        )
        .all();
      const messages = db
        .prepare<[string], Row>(
          `SELECT id, text, json_extract(visibility_json, '$.audience') AS aud FROM messages
           WHERE json_extract(visibility_json, '$.kind') = 'private' AND ts >= ?`,
        )
        .all(sinceIso);
      // Her own private questions, opinions and notes are as private as a
      // memory: a public reply must not repeat them either.
      const nodes = db
        .prepare<[], Row>(
          `SELECT id, title || '\n' || body AS text, json_extract(visibility_json, '$.audience') AS aud FROM mind_nodes
           WHERE json_extract(visibility_json, '$.kind') = 'private'
             AND status NOT IN ('archived', 'deleted')
             -- A node mirroring a memory is compared once, as that memory.
             AND id NOT IN (SELECT id FROM memories)`,
        )
        .all();
      // Thoughts are pruned after their keep window, so all kept ones count.
      const thoughts = db
        .prepare<[], Row>(
          `SELECT id, text, json_extract(visibility_json, '$.audience') AS aud FROM thoughts
           WHERE json_extract(visibility_json, '$.kind') = 'private'`,
        )
        .all();
      return [...memories, ...messages, ...nodes, ...thoughts].map(withAudience);
    },
  };
}
