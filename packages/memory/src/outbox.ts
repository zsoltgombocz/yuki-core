import type { ChannelId, Clock, IdGenerator } from '@yuki/kernel';
import type { Db } from './db.js';

/** One outbox row; `payload` is validated by its reader. */
export type OutboxRow = {
  id: string;
  channel: ChannelId;
  createdAt: string;
  firstFailedAt: string | null;
  nextAt: string;
  attempts: number;
  status: 'pending' | 'sent' | 'failed';
  lastError: string | null;
  payload: unknown;
  sentIds: string[];
};

/**
 * Persistence of the outbound outbox. It only stores outputs that already
 * passed the output guard, for delivery to their original destination; it is
 * never read into a context, so it takes no audience.
 */
export interface OutboxRepository {
  enqueue(item: {
    channel: ChannelId;
    payload: unknown;
    nextAt: string;
    failed?: { error: string };
  }): OutboxRow;
  /** Pending rows, oldest first. */
  pending(): OutboxRow[];
  hasPending(channel: ChannelId): boolean;
  /** Record a failed attempt (sets `first_failed_at` on the first one). */
  retryLater(id: string, nextAt: string, error: string): void;
  /** Keep chunks already delivered and the text still to send. */
  partial(id: string, sentIds: readonly string[], payload: unknown): void;
  markSent(id: string): void;
  markFailed(id: string, error: string): void;
}

type Row = {
  id: string;
  channel: string;
  created_at: string;
  first_failed_at: string | null;
  next_at: string;
  attempts: number;
  status: OutboxRow['status'];
  last_error: string | null;
  payload_json: string;
  sent_ids_json: string;
};

const toRow = (r: Row): OutboxRow => ({
  id: r.id,
  channel: r.channel,
  createdAt: r.created_at,
  firstFailedAt: r.first_failed_at,
  nextAt: r.next_at,
  attempts: r.attempts,
  status: r.status,
  lastError: r.last_error,
  payload: JSON.parse(r.payload_json) as unknown,
  sentIds: (JSON.parse(r.sent_ids_json) as unknown[]).filter(
    (x): x is string => typeof x === 'string',
  ),
});

/** Create the {@link OutboxRepository}. */
export function createOutboxRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): OutboxRepository {
  const now = (): string => deps.clock.now().toISOString();
  const get = (id: string): OutboxRow | undefined => {
    const r = db.prepare<[string], Row>('SELECT * FROM outbox WHERE id = ?').get(id);
    return r ? toRow(r) : undefined;
  };
  return {
    enqueue(item) {
      const id = deps.ids();
      const ts = now();
      db.prepare(
        `INSERT INTO outbox (id, channel, created_at, first_failed_at, next_at, attempts, status, last_error, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      ).run(
        id,
        item.channel,
        ts,
        item.failed ? ts : null,
        item.nextAt,
        item.failed ? 1 : 0,
        item.failed?.error ?? null,
        JSON.stringify(item.payload),
      );
      const row = get(id);
      if (!row) throw new Error('outbox row vanished');
      return row;
    },
    pending() {
      return db
        .prepare<[], Row>(
          "SELECT * FROM outbox WHERE status = 'pending' ORDER BY created_at, rowid",
        )
        .all()
        .map(toRow);
    },
    hasPending(channel) {
      return (
        db
          .prepare<[string], { n: number }>(
            "SELECT count(*) AS n FROM outbox WHERE status = 'pending' AND channel = ?",
          )
          .get(channel)?.n !== 0
      );
    },
    retryLater(id, nextAt, error) {
      db.prepare(
        `UPDATE outbox SET attempts = attempts + 1, next_at = ?, last_error = ?,
           first_failed_at = coalesce(first_failed_at, ?) WHERE id = ?`,
      ).run(nextAt, error, now(), id);
    },
    partial(id, sentIds, payload) {
      db.prepare('UPDATE outbox SET sent_ids_json = ?, payload_json = ? WHERE id = ?').run(
        JSON.stringify(sentIds),
        JSON.stringify(payload),
        id,
      );
    },
    markSent(id) {
      db.prepare("UPDATE outbox SET status = 'sent', done_at = ? WHERE id = ?").run(now(), id);
    },
    markFailed(id, error) {
      db.prepare(
        "UPDATE outbox SET status = 'failed', last_error = ?, done_at = ? WHERE id = ?",
      ).run(error, now(), id);
    },
  };
}
