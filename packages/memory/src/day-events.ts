import { z } from 'zod';
import type { ChannelId, Clock, IdGenerator, PersonId } from '@yuki/kernel';
import { visibilitySchema, type Visibility } from '@yuki/events';
import type { Db } from './db.js';
import { parseJsonColumn } from './json.js';
import { canSee, visibilitySql, type Audience } from './visibility.js';

/** Kinds of notable events shown in Today. */
export const DAY_EVENT_KINDS = [
  'reminder_fired',
  'proactive_sent',
  'delivery_held',
  'run_failed',
] as const;
/** A day-event kind. */
export type DayEventKind = (typeof DAY_EVENT_KINDS)[number];

/** A notable event of the day. */
export type DayEvent = {
  id: string;
  ts: string;
  kind: DayEventKind;
  channel: ChannelId | null;
  personId: PersonId | null;
  text: string;
  visibility: Visibility;
};

/** Notable events for the Today layer. Reads take the audience. */
export interface DayEventRepository {
  record(e: Omit<DayEvent, 'id' | 'ts'> & { ts?: string }): { id: string };
  listSince(audience: Audience, since: string, limit?: number): DayEvent[];
}

type Row = {
  id: string;
  ts: string;
  kind: DayEventKind;
  channel: string | null;
  person_id: string | null;
  text: string;
  visibility_json: string;
};

/** Create the SQLite {@link DayEventRepository}. */
export function createDayEventRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): DayEventRepository {
  const kindSchema = z.enum(DAY_EVENT_KINDS);
  return {
    record(e) {
      const id = deps.ids();
      db.prepare(
        'INSERT INTO day_events (id, ts, kind, channel, person_id, text, visibility_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        e.ts ?? deps.clock.now().toISOString(),
        kindSchema.parse(e.kind),
        e.channel,
        e.personId,
        e.text,
        JSON.stringify(e.visibility),
      );
      return { id };
    },
    listSince(audience, since, limit = 200) {
      const v = visibilitySql('visibility_json', audience);
      const rows = db
        .prepare<unknown[], Row>(
          `SELECT * FROM day_events WHERE ts >= ? AND ${v.sql} ORDER BY ts DESC, id DESC LIMIT ?`,
        )
        .all(since, ...v.params, limit)
        .reverse();
      return rows.map((r) => {
        const visibility = parseJsonColumn(
          visibilitySchema,
          r.visibility_json,
          `day_events(${r.id})`,
        );
        if (!canSee(visibility, audience))
          throw new Error(`visibility filter failed for day event ${r.id}`);
        return {
          id: r.id,
          ts: r.ts,
          kind: r.kind,
          channel: r.channel,
          personId: r.person_id,
          text: r.text,
          visibility,
        };
      });
    },
  };
}
