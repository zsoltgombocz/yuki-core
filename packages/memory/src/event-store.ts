import { z } from 'zod';
import {
  attachmentSchema,
  compareEvents,
  isTerminal,
  validateEvent,
  visibilitySchema,
  type EventStatus,
  type EventStore,
  type StoredEvent,
  type YukiEvent,
} from '@yuki/events';
import type { Db } from './db.js';
import { parseJsonColumn } from './json.js';

type Row = {
  id: string;
  ts: string;
  source: string;
  channel: string;
  person_id: string | null;
  person_name: string | null;
  kind: string;
  text: string | null;
  addressed: number;
  visibility_json: string;
  attachments_json: string;
  meta_json: string;
  causation: string | null;
  status: EventStatus;
  status_reason: string | null;
};

const attachmentsSchema = z.array(attachmentSchema);
const metaSchema = z.record(z.string(), z.unknown());

/** The `events` table as the bus's write-ahead {@link EventStore}. */
export function createSqliteEventStore(db: Db): EventStore {
  const toEvent = (r: Row): YukiEvent => {
    const raw = {
      id: r.id,
      ts: r.ts,
      source: r.source,
      channel: r.channel,
      kind: r.kind,
      addressed: r.addressed === 1,
      visibility: parseJsonColumn(
        visibilitySchema,
        r.visibility_json,
        `events.visibility_json(${r.id})`,
      ),
      attachments: parseJsonColumn(
        attachmentsSchema,
        r.attachments_json,
        `events.attachments_json(${r.id})`,
      ),
      meta: parseJsonColumn(metaSchema, r.meta_json, `events.meta_json(${r.id})`),
      ...(r.person_id !== null
        ? { person: { id: r.person_id, name: r.person_name ?? r.person_id } }
        : {}),
      ...(r.text !== null ? { text: r.text } : {}),
      ...(r.causation !== null ? { causation: r.causation } : {}),
    };
    const v = validateEvent(raw);
    if (!v.ok) throw new Error(`stored event ${r.id} is invalid: ${v.error.message}`);
    return v.value;
  };

  const select = db.prepare<[string], Row>('SELECT * FROM events WHERE id = ?');

  return {
    append(event) {
      const r = db
        .prepare(
          `INSERT OR IGNORE INTO events (id, ts, ts_ms, source, channel, person_id, person_name, kind, text, addressed,
            visibility_json, attachments_json, meta_json, causation, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received')`,
        )
        .run(
          event.id,
          event.ts,
          Date.parse(event.ts),
          event.source,
          event.channel,
          event.person?.id ?? null,
          event.person?.name ?? null,
          event.kind,
          event.text ?? null,
          event.addressed ? 1 : 0,
          JSON.stringify(event.visibility),
          JSON.stringify(event.attachments),
          JSON.stringify(event.meta),
          event.causation ?? null,
        );
      return r.changes > 0;
    },
    get(id): StoredEvent | undefined {
      const r = select.get(id);
      return r ? { event: toEvent(r), status: r.status, statusReason: r.status_reason } : undefined;
    },
    setStatus(id, status, reason) {
      db.prepare('UPDATE events SET status = ?, status_reason = ? WHERE id = ?').run(
        status,
        reason ?? null,
        id,
      );
    },
    listNonTerminal() {
      const rows = db
        .prepare<[], Row>(
          "SELECT * FROM events WHERE status IN ('received', 'dispatched') ORDER BY ts_ms, id",
        )
        .all();
      return rows
        .filter((r) => !isTerminal(r.status))
        .map(toEvent)
        .sort(compareEvents);
    },
  };
}
