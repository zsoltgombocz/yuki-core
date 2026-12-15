import type { Clock, EventId } from '@yuki/kernel';
import { visibilitySchema, type Visibility, type YukiEvent } from '@yuki/events';
import type { Db } from './db.js';
import { parseJsonColumn } from './json.js';
import { visibilitySql, type Audience } from './visibility.js';

/** A stored attachment. Always carries its event's visibility. */
export type AttachmentRecord = {
  id: string;
  eventId: EventId;
  kind: 'image' | 'audio' | 'file';
  mime: string;
  bytes: number;
  sha256: string;
  storagePath: string;
  visibility: Visibility;
  caption: string | null;
  captionModel: string | null;
  createdAt: string;
  expiresAt: string | null;
};

/** The `attachments` table. Reads are audience-scoped. */
export interface AttachmentRepository {
  /** Record the attachments of a stored event, with the event's visibility. Idempotent. */
  recordForEvent(event: YukiEvent, opts: { retentionDays: number }): void;
  /** Attachments of an event that the audience may see. */
  forEvent(eventId: EventId, audience: Audience): AttachmentRecord[];
  /** A cached caption for these bytes, from a copy the audience may see. */
  captionFor(
    sha256: string,
    audience: Audience,
  ): { caption: string; model: string | null } | undefined;
  /** Store a caption on every copy of these bytes. */
  setCaption(sha256: string, caption: string, model: string): void;
}

type Row = {
  id: string;
  event_id: string;
  kind: 'image' | 'audio' | 'file';
  mime: string;
  bytes: number;
  sha256: string;
  storage_path: string;
  visibility_json: string;
  caption: string | null;
  caption_model: string | null;
  created_at: string;
  expires_at: string | null;
};

const toRecord = (r: Row): AttachmentRecord => ({
  id: r.id,
  eventId: r.event_id,
  kind: r.kind,
  mime: r.mime,
  bytes: r.bytes,
  sha256: r.sha256,
  storagePath: r.storage_path,
  visibility: parseJsonColumn(
    visibilitySchema,
    r.visibility_json,
    `attachments.visibility_json(${r.id})`,
  ),
  caption: r.caption,
  captionModel: r.caption_model,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
});

/** Create the SQLite {@link AttachmentRepository}. */
export function createAttachmentRepository(db: Db, deps: { clock: Clock }): AttachmentRepository {
  return {
    recordForEvent(event, opts) {
      const now = deps.clock.now();
      const expires = new Date(now.getTime() + opts.retentionDays * 86_400_000).toISOString();
      const insert = db.prepare(
        `INSERT OR IGNORE INTO attachments
           (id, event_id, kind, mime, bytes, sha256, storage_path, visibility_json, caption, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      db.transaction(() => {
        for (const a of event.attachments) {
          insert.run(
            a.id,
            event.id,
            a.kind,
            a.mime,
            a.bytes,
            a.sha256,
            a.storagePath,
            JSON.stringify(event.visibility),
            a.caption ?? null,
            now.toISOString(),
            expires,
          );
        }
      })();
    },
    forEvent(eventId, audience) {
      const v = visibilitySql('visibility_json', audience);
      return db
        .prepare<string[], Row>(
          `SELECT * FROM attachments WHERE event_id = ? AND ${v.sql} ORDER BY id`,
        )
        .all(eventId, ...v.params)
        .map(toRecord);
    },
    captionFor(sha256, audience) {
      const v = visibilitySql('visibility_json', audience);
      const r = db
        .prepare<string[], { caption: string; caption_model: string | null }>(
          `SELECT caption, caption_model FROM attachments
           WHERE sha256 = ? AND caption IS NOT NULL AND ${v.sql} LIMIT 1`,
        )
        .get(sha256, ...v.params);
      return r ? { caption: r.caption, model: r.caption_model } : undefined;
    },
    setCaption(sha256, caption, model) {
      db.prepare('UPDATE attachments SET caption = ?, caption_model = ? WHERE sha256 = ?').run(
        caption,
        model,
        sha256,
      );
    },
  };
}
