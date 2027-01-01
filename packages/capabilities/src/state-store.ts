import { visibilitySchema, type Visibility } from '@yuki/events';
import type { Clock, IdGenerator } from '@yuki/kernel';
import { visibilitySql, type Audience, type Db } from '@yuki/memory';
import type { CapabilityStatus } from './manifest.js';

/** One installed capability as kept between restarts. */
export type CapabilityStateRow = {
  id: string;
  version: string;
  manifestHash: string;
  nodeId: string | null;
  introducedVersion: string | null;
  status: CapabilityStatus;
  lastCode: string | null;
  updatedAt: string;
};

/** How long outcomes are kept. */
export const OUTCOME_KEEP_DAYS = 30;

/** The capability tables (`capability_state`, `capability_outcomes`). */
export interface CapabilityStateStore {
  get(id: string): CapabilityStateRow | undefined;
  put(row: Omit<CapabilityStateRow, 'updatedAt'>): void;
  setStatus(id: string, status: CapabilityStatus, lastCode: string | null): void;
  /** Record one outcome (and drop outcomes older than {@link OUTCOME_KEEP_DAYS}). */
  recordOutcome(o: {
    capabilityId: string;
    tool: string;
    ok: boolean;
    code?: string;
    runId?: string;
    runKind: string;
  }): void;
  /** Failures of a capability with this code since `sinceIso`. */
  failuresSince(capabilityId: string, code: string, sinceIso: string): number;
  /** Calls and failures per capability since `sinceIso`. */
  countsSince(sinceIso: string): { capabilityId: string; calls: number; failed: number }[];
}

type StateRow = {
  id: string;
  version: string;
  manifest_hash: string;
  node_id: string | null;
  introduced_version: string | null;
  status: CapabilityStatus;
  last_code: string | null;
  updated_at: string;
};

/** Create the SQLite {@link CapabilityStateStore} (migration 0050). */
export function createCapabilityStateStore(db: Db, deps: { clock: Clock }): CapabilityStateStore {
  const now = (): string => deps.clock.now().toISOString();
  return {
    get(id) {
      const r = db
        .prepare<[string], StateRow>('SELECT * FROM capability_state WHERE id = ?')
        .get(id);
      return r
        ? {
            id: r.id,
            version: r.version,
            manifestHash: r.manifest_hash,
            nodeId: r.node_id,
            introducedVersion: r.introduced_version,
            status: r.status,
            lastCode: r.last_code,
            updatedAt: r.updated_at,
          }
        : undefined;
    },
    put(row) {
      db.prepare(
        `INSERT INTO capability_state (id, version, manifest_hash, node_id, introduced_version, status, last_code, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET version = excluded.version, manifest_hash = excluded.manifest_hash,
           node_id = excluded.node_id, introduced_version = excluded.introduced_version,
           status = excluded.status, last_code = excluded.last_code, updated_at = excluded.updated_at`,
      ).run(
        row.id,
        row.version,
        row.manifestHash,
        row.nodeId,
        row.introducedVersion,
        row.status,
        row.lastCode,
        now(),
      );
    },
    setStatus(id, status, lastCode) {
      db.prepare(
        'UPDATE capability_state SET status = ?, last_code = ?, updated_at = ? WHERE id = ?',
      ).run(status, lastCode, now(), id);
    },
    recordOutcome(o) {
      const ts = now();
      db.prepare(
        `INSERT INTO capability_outcomes (capability_id, tool, ok, code, run_id, run_kind, ts)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(o.capabilityId, o.tool, o.ok ? 1 : 0, o.code ?? null, o.runId ?? null, o.runKind, ts);
      const cutoff = new Date(deps.clock.nowMs() - OUTCOME_KEEP_DAYS * 86_400_000).toISOString();
      db.prepare('DELETE FROM capability_outcomes WHERE ts < ?').run(cutoff);
    },
    failuresSince(capabilityId, code, sinceIso) {
      const r = db
        .prepare<[string, string, string], { n: number }>(
          `SELECT count(*) AS n FROM capability_outcomes
           WHERE capability_id = ? AND ok = 0 AND code = ? AND ts >= ?`,
        )
        .get(capabilityId, code, sinceIso);
      return r?.n ?? 0;
    },
    countsSince(sinceIso) {
      return db
        .prepare<[string], { capabilityId: string; calls: number; failed: number }>(
          `SELECT capability_id AS capabilityId, count(*) AS calls, sum(1 - ok) AS failed
           FROM capability_outcomes WHERE ts >= ? GROUP BY capability_id ORDER BY capability_id`,
        )
        .all(sinceIso);
    },
  };
}

/** A file in her workspace media folder. */
export type MediaRecord = {
  id: string;
  path: string;
  mime: string;
  bytes: number;
  sha256: string;
  source: 'generated' | 'download';
  origin: string | null;
  /** What it shows, in the words it was made from (a generated picture's prompt); null if unknown. */
  description: string | null;
  visibility: Visibility;
  runId: string | null;
  createdAt: string;
};

/** The `workspace_media` table: her pictures and downloads with their labels. */
export interface MediaRepository {
  record(
    input: Omit<MediaRecord, 'id' | 'createdAt' | 'description'> & { description?: string | null },
  ): MediaRecord;
  /** Files the audience may see, newest first. */
  list(audience: Audience, limit: number): MediaRecord[];
  get(id: string, audience: Audience): MediaRecord | undefined;
  /** Files one run saved, oldest first, that the audience may see. */
  ofRun(runId: string, audience: Audience): MediaRecord[];
  /** The newest file saved at this workspace path that the audience may see. */
  byPath(path: string, audience: Audience): MediaRecord | undefined;
  /**
   * Counts for the limits (numbers only, every label): files made and
   * downloaded since `sinceIso`, and the bytes the folder holds.
   */
  usage(sinceIso: string): { generated: number; downloads: number; bytes: number };
}

type MediaRow = {
  id: string;
  path: string;
  mime: string;
  bytes: number;
  sha256: string;
  source: 'generated' | 'download';
  origin: string | null;
  description: string | null;
  visibility_json: string;
  run_id: string | null;
  created_at: string;
};

/** A label column; a row that fails validation is a corrupt database, so this throws. */
function parseVisibility(text: string, where: string): Visibility {
  const parsed = visibilitySchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`invalid JSON in ${where}: ${parsed.error.message}`);
  return parsed.data;
}

const toMedia = (r: MediaRow): MediaRecord => ({
  id: r.id,
  path: r.path,
  mime: r.mime,
  bytes: r.bytes,
  sha256: r.sha256,
  source: r.source,
  origin: r.origin,
  description: r.description,
  visibility: parseVisibility(r.visibility_json, `workspace_media.visibility_json(${r.id})`),
  runId: r.run_id,
  createdAt: r.created_at,
});

/** Create the SQLite {@link MediaRepository}. Every read is filtered by the audience in SQL. */
export function createMediaRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): MediaRepository {
  return {
    record(input) {
      const rec: MediaRecord = {
        ...input,
        description: input.description ?? null,
        id: deps.ids(),
        createdAt: deps.clock.now().toISOString(),
      };
      db.prepare(
        `INSERT INTO workspace_media (id, path, mime, bytes, sha256, source, origin, description, visibility_json, run_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        rec.id,
        rec.path,
        rec.mime,
        rec.bytes,
        rec.sha256,
        rec.source,
        rec.origin,
        rec.description,
        JSON.stringify(rec.visibility),
        rec.runId,
        rec.createdAt,
      );
      return rec;
    },
    list(audience, limit) {
      const v = visibilitySql('visibility_json', audience);
      return db
        .prepare<unknown[], MediaRow>(
          `SELECT * FROM workspace_media WHERE ${v.sql} ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(...v.params, limit)
        .map(toMedia);
    },
    usage(sinceIso) {
      const r = db
        .prepare<
          [string, string],
          { generated: number | null; downloads: number | null; bytes: number | null }
        >(
          `SELECT
             (SELECT count(*) FROM workspace_media WHERE source = 'generated' AND created_at >= ?) AS generated,
             (SELECT count(*) FROM workspace_media WHERE source = 'download' AND created_at >= ?) AS downloads,
             (SELECT sum(bytes) FROM workspace_media) AS bytes`,
        )
        .get(sinceIso, sinceIso);
      return { generated: r?.generated ?? 0, downloads: r?.downloads ?? 0, bytes: r?.bytes ?? 0 };
    },
    ofRun(runId, audience) {
      const v = visibilitySql('visibility_json', audience);
      return db
        .prepare<unknown[], MediaRow>(
          `SELECT * FROM workspace_media WHERE run_id = ? AND ${v.sql} ORDER BY created_at ASC, id ASC LIMIT 10`,
        )
        .all(runId, ...v.params)
        .map(toMedia);
    },
    byPath(path, audience) {
      const v = visibilitySql('visibility_json', audience);
      const r = db
        .prepare<unknown[], MediaRow>(
          `SELECT * FROM workspace_media WHERE path = ? AND ${v.sql} ORDER BY created_at DESC, id DESC LIMIT 1`,
        )
        .get(path, ...v.params);
      return r ? toMedia(r) : undefined;
    },
    get(id, audience) {
      const v = visibilitySql('visibility_json', audience);
      const r = db
        .prepare<unknown[], MediaRow>(`SELECT * FROM workspace_media WHERE id = ? AND ${v.sql}`)
        .get(id, ...v.params);
      return r ? toMedia(r) : undefined;
    },
  };
}
