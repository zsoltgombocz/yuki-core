import type { Clock, IdGenerator, PersonId } from '@yuki/kernel';
import type { Db } from './db.js';

/** Feedback labels. */
export type FeedbackLabel = 'good' | 'bad';

/** A feedback row: a label on one of Yuki's messages, maybe with a corrected version. */
export type FeedbackRecord = {
  id: string;
  messageId: string;
  personId: PersonId;
  label: FeedbackLabel;
  /** The owner's `better:` correction. */
  note: string | null;
  ts: string;
};

/** The `feedback` table. */
export interface FeedbackRepository {
  /** Add a label (idempotent per message, person and label). */
  add(messageId: string, personId: PersonId, label: FeedbackLabel): void;
  /** Remove a label (reaction removed). */
  remove(messageId: string, personId: PersonId, label: FeedbackLabel): void;
  /** Store a `better:` correction on a message that has a `bad` label from this person. */
  setCorrection(messageId: string, personId: PersonId, note: string): boolean;
  /** All rows, oldest first (training export). */
  list(): FeedbackRecord[];
}

type Row = {
  id: string;
  message_id: string;
  person_id: string;
  label: FeedbackLabel;
  note: string | null;
  ts: string;
};

/** Create the SQLite {@link FeedbackRepository}. */
export function createFeedbackRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): FeedbackRepository {
  return {
    add(messageId, personId, label) {
      const exists = db
        .prepare<[string, string, string], { id: string }>(
          'SELECT id FROM feedback WHERE message_id = ? AND person_id = ? AND label = ?',
        )
        .get(messageId, personId, label);
      if (exists) return;
      db.prepare(
        'INSERT INTO feedback (id, message_id, person_id, label, ts) VALUES (?, ?, ?, ?, ?)',
      ).run(deps.ids(), messageId, personId, label, deps.clock.now().toISOString());
    },
    remove(messageId, personId, label) {
      db.prepare('DELETE FROM feedback WHERE message_id = ? AND person_id = ? AND label = ?').run(
        messageId,
        personId,
        label,
      );
    },
    setCorrection(messageId, personId, note) {
      const r = db
        .prepare(
          "UPDATE feedback SET note = ? WHERE message_id = ? AND person_id = ? AND label = 'bad'",
        )
        .run(note, messageId, personId);
      return r.changes > 0;
    },
    list: () =>
      db
        .prepare<[], Row>('SELECT * FROM feedback ORDER BY ts, id')
        .all()
        .map((r) => ({
          id: r.id,
          messageId: r.message_id,
          personId: r.person_id,
          label: r.label,
          note: r.note,
          ts: r.ts,
        })),
  };
}
