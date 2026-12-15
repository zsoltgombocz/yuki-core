import type { ChannelId, Clock, IdGenerator, PersonId, RunId } from '@yuki/kernel';
import { visibilitySchema, type Visibility } from '@yuki/events';
import type { Db } from './db.js';
import { parseJsonColumn } from './json.js';
import { canSee, visibilitySql, type Audience } from './visibility.js';

/** A stored reminder. */
export type ReminderRecord = {
  id: string;
  dueAt: string;
  note: string;
  origin: 'self' | 'requested';
  requestedBy: PersonId | null;
  personId: PersonId | null;
  channel: ChannelId | null;
  visibility: Visibility;
  status: 'pending' | 'delivered' | 'cancelled' | 'failed';
  createdRunId: RunId | null;
  deliveredAt: string | null;
  error: string | null;
};

/** Input of {@link ReminderRepository.create}. */
export type NewReminder = {
  dueAt: Date;
  note: string;
  origin: 'self' | 'requested';
  requestedBy?: PersonId;
  personId?: PersonId;
  channel?: ChannelId;
  visibility: Visibility;
  createdRunId?: RunId;
};

/** Reminders. Tool-facing reads are audience-scoped; the scheduler reads pending rows. */
export interface ReminderRepository {
  create(input: NewReminder): { id: string };
  /** Pending reminders visible to `audience`, soonest first. */
  listVisible(audience: Audience): ReminderRecord[];
  /** Cancel a pending reminder visible to `audience`. */
  cancel(id: string, audience: Audience): boolean;
  /** All pending reminders, soonest first (scheduler only). */
  listPending(): ReminderRecord[];
  /** Number of pending reminders. */
  countPending(): number;
  markDelivered(id: string): void;
  markFailed(id: string, error: string): void;
}

type Row = {
  id: string;
  due_at: string;
  note: string;
  origin: 'self' | 'requested';
  requested_by: string | null;
  person_id: string | null;
  channel: string | null;
  visibility_json: string;
  status: ReminderRecord['status'];
  created_run_id: string | null;
  delivered_at: string | null;
  error: string | null;
};

const toRecord = (r: Row): ReminderRecord => ({
  id: r.id,
  dueAt: r.due_at,
  note: r.note,
  origin: r.origin,
  requestedBy: r.requested_by,
  personId: r.person_id,
  channel: r.channel,
  visibility: parseJsonColumn(
    visibilitySchema,
    r.visibility_json,
    `reminders.visibility_json(${r.id})`,
  ),
  status: r.status,
  createdRunId: r.created_run_id,
  deliveredAt: r.delivered_at,
  error: r.error,
});

/** Create the SQLite {@link ReminderRepository}. */
export function createReminderRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): ReminderRepository {
  return {
    create(input) {
      const id = deps.ids();
      db.prepare(
        `INSERT INTO reminders (id, due_at, due_ms, note, origin, requested_by, person_id, channel, visibility_json,
          status, created_run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      ).run(
        id,
        input.dueAt.toISOString(),
        input.dueAt.getTime(),
        input.note,
        input.origin,
        input.requestedBy ?? null,
        input.personId ?? null,
        input.channel ?? null,
        JSON.stringify(input.visibility),
        input.createdRunId ?? null,
      );
      return { id };
    },
    listVisible(audience) {
      const v = visibilitySql('visibility_json', audience);
      const rows = db
        .prepare<unknown[], Row>(
          `SELECT * FROM reminders WHERE status = 'pending' AND ${v.sql} ORDER BY due_ms`,
        )
        .all(...v.params)
        .map(toRecord);
      for (const r of rows)
        if (!canSee(r.visibility, audience))
          throw new Error(`visibility filter failed for reminder ${r.id}`);
      return rows;
    },
    cancel(id, audience) {
      const visible = this.listVisible(audience).some((r) => r.id === id);
      if (!visible) return false;
      return (
        db
          .prepare("UPDATE reminders SET status = 'cancelled' WHERE id = ? AND status = 'pending'")
          .run(id).changes > 0
      );
    },
    listPending: () =>
      db
        .prepare<[], Row>("SELECT * FROM reminders WHERE status = 'pending' ORDER BY due_ms")
        .all()
        .map(toRecord),
    countPending: () =>
      db
        .prepare<[], { n: number }>("SELECT count(*) AS n FROM reminders WHERE status = 'pending'")
        .get()?.n ?? 0,
    markDelivered(id) {
      db.prepare("UPDATE reminders SET status = 'delivered', delivered_at = ? WHERE id = ?").run(
        deps.clock.now().toISOString(),
        id,
      );
    },
    markFailed(id, error) {
      db.prepare("UPDATE reminders SET status = 'failed', error = ? WHERE id = ?").run(error, id);
    },
  };
}

/** A stored persona proposal. `diff` holds the edits as JSON. */
export type ProposalRecord = {
  id: string;
  ts: string;
  target: string;
  diff: string;
  reason: string | null;
  status: 'open' | 'applied' | 'rejected';
};

/**
 * Yuki's proposals to change her persona files. They are only
 * stored and listed; the owner applies or rejects them (`yukictl proposals`).
 */
export interface ProposalRepository {
  create(input: { target: string; diff: string; reason: string }): { id: string };
  /** Proposals with this status (default `open`), oldest first. */
  list(status?: ProposalRecord['status']): ProposalRecord[];
  get(id: string): ProposalRecord | undefined;
  /** Close an open proposal; false when it is not open. */
  decide(id: string, status: 'applied' | 'rejected'): boolean;
}

/** Create the SQLite {@link ProposalRepository}. */
export function createProposalRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): ProposalRepository {
  return {
    create(input) {
      const id = deps.ids();
      db.prepare(
        "INSERT INTO proposals (id, ts, target, diff, reason, status) VALUES (?, ?, ?, ?, ?, 'open')",
      ).run(id, deps.clock.now().toISOString(), input.target, input.diff, input.reason);
      return { id };
    },
    list(status = 'open') {
      return db
        .prepare<[string], ProposalRecord>(
          'SELECT id, ts, target, diff, reason, status FROM proposals WHERE status = ? ORDER BY ts, id',
        )
        .all(status);
    },
    get(id) {
      return db
        .prepare<[string], ProposalRecord>(
          'SELECT id, ts, target, diff, reason, status FROM proposals WHERE id = ?',
        )
        .get(id);
    },
    decide(id, status) {
      return (
        db
          .prepare("UPDATE proposals SET status = ? WHERE id = ? AND status = 'open'")
          .run(status, id).changes === 1
      );
    },
  };
}
