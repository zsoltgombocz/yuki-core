import type { Db } from './db.js';

/** A private text for the output guard: id and text, never shown to anyone. */
export type PrivateText = { id: string; text: string };

/**
 * Source of private texts for the n-gram output guard. It is the
 * one deliberately unscoped read: it returns texts only to compare against a
 * public output, and it carries no visibility label.
 */
export interface PrivateTextSource {
  /** Every live private memory, and private messages since `sinceIso`. */
  privateTexts(sinceIso: string): PrivateText[];
}

/** Create the SQLite {@link PrivateTextSource}. */
export function createPrivateTextSource(db: Db): PrivateTextSource {
  return {
    privateTexts(sinceIso) {
      const memories = db
        .prepare<[], PrivateText>(
          `SELECT id, content AS text FROM memories
           WHERE json_extract(visibility_json, '$.kind') = 'private' AND status != 'deleted'`,
        )
        .all();
      const messages = db
        .prepare<[string], PrivateText>(
          `SELECT id, text FROM messages
           WHERE json_extract(visibility_json, '$.kind') = 'private' AND ts >= ?`,
        )
        .all(sinceIso);
      return [...memories, ...messages];
    },
  };
}
