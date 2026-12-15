import type { Clock, IdGenerator } from '@yuki/kernel';
import { visibilitySchema, type Visibility } from '@yuki/events';
import type { Db } from './db.js';
import { parseJsonColumn } from './json.js';
import { visibilitySql, type Audience } from './visibility.js';

/** An attachment made inside a run, e.g. a `web_fetch` screenshot. */
export type RunAttachment = {
  id: string;
  runId: string;
  kind: 'screenshot';
  mime: string;
  bytes: number;
  sha256: string;
  storagePath: string;
  /** The run's taint when it was taken. */
  visibility: Visibility;
  caption: string | null;
  captionModel: string | null;
  createdAt: string;
  expiresAt: string;
};

/** The `run_attachments` table (migration 0008). Reads are audience-scoped. */
export interface RunAttachmentRepository {
  record(input: {
    runId: string;
    kind: 'screenshot';
    mime: string;
    bytes: number;
    sha256: string;
    storagePath: string;
    visibility: Visibility;
    retentionDays: number;
  }): RunAttachment;
  setCaption(id: string, caption: string, model: string): void;
  /** A run's attachments that the audience may see. */
  forRun(runId: string, audience: Audience): RunAttachment[];
  /** Delete expired rows; returns their storage paths (the caller removes the files). */
  pruneExpired(): string[];
}

type Row = {
  id: string;
  run_id: string;
  kind: 'screenshot';
  mime: string;
  bytes: number;
  sha256: string;
  storage_path: string;
  visibility_json: string;
  caption: string | null;
  caption_model: string | null;
  created_at: string;
  expires_at: string;
};

const toRecord = (r: Row): RunAttachment => ({
  id: r.id,
  runId: r.run_id,
  kind: r.kind,
  mime: r.mime,
  bytes: r.bytes,
  sha256: r.sha256,
  storagePath: r.storage_path,
  visibility: parseJsonColumn(
    visibilitySchema,
    r.visibility_json,
    `run_attachments.visibility_json(${r.id})`,
  ),
  caption: r.caption,
  captionModel: r.caption_model,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
});

/** Create the SQLite {@link RunAttachmentRepository}. */
export function createRunAttachmentRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): RunAttachmentRepository {
  return {
    record(input) {
      const now = deps.clock.now();
      const row: Row = {
        id: deps.ids(),
        run_id: input.runId,
        kind: input.kind,
        mime: input.mime,
        bytes: input.bytes,
        sha256: input.sha256,
        storage_path: input.storagePath,
        visibility_json: JSON.stringify(input.visibility),
        caption: null,
        caption_model: null,
        created_at: now.toISOString(),
        expires_at: new Date(now.getTime() + input.retentionDays * 86_400_000).toISOString(),
      };
      db.prepare(
        `INSERT INTO run_attachments (id, run_id, kind, mime, bytes, sha256, storage_path, visibility_json,
           caption, caption_model, created_at, expires_at)
         VALUES (@id, @run_id, @kind, @mime, @bytes, @sha256, @storage_path, @visibility_json,
           @caption, @caption_model, @created_at, @expires_at)`,
      ).run(row);
      return toRecord(row);
    },
    setCaption(id, caption, model) {
      db.prepare('UPDATE run_attachments SET caption = ?, caption_model = ? WHERE id = ?').run(
        caption,
        model,
        id,
      );
    },
    forRun(runId, audience) {
      const v = visibilitySql('visibility_json', audience);
      return db
        .prepare<string[], Row>(
          `SELECT * FROM run_attachments WHERE run_id = ? AND ${v.sql} ORDER BY created_at, id`,
        )
        .all(runId, ...v.params)
        .map(toRecord);
    },
    pruneExpired() {
      const now = deps.clock.now().toISOString();
      const rows = db
        .prepare<[string], { storage_path: string }>(
          'SELECT storage_path FROM run_attachments WHERE expires_at < ?',
        )
        .all(now);
      db.prepare('DELETE FROM run_attachments WHERE expires_at < ?').run(now);
      return rows.map((r) => r.storage_path);
    },
  };
}
