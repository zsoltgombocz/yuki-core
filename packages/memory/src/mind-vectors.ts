import type { Clock, Result } from '@yuki/kernel';
import { z } from 'zod';
import type { Db } from './db.js';
import { embeddingHash } from './embeddings.js';

/** What a mind vector belongs to. */
export type MindVectorKind = 'thought' | 'opinion' | 'reply';

/** A thought or an opinion statement waiting for its vector. */
export type PendingMindVector = {
  kind: 'thought' | 'opinion';
  id: string;
  text: string;
  hash: string;
};

/**
 * Vectors of her thoughts, opinion statements and delivered replies, kept for
 * measuring only: nothing she thinks or says is decided by them. Operator reads.
 */
export interface MindVectorStore {
  /** Thoughts and opinion statements without a current vector for `model`, newest first. */
  pending(model: string, limit: number): PendingMindVector[];
  put(kind: MindVectorKind, id: string, model: string, vector: Float32Array, hash: string): void;
  /** The vectors of these items (missing ones left out). */
  get(kind: MindVectorKind, ids: readonly string[], model?: string): Map<string, Float32Array>;
  /** Every vector of a kind (the newest model when several). */
  all(kind: MindVectorKind): Map<string, Float32Array>;
  count(kind: MindVectorKind): number;
}

/** The id of an opinion statement: `<node id>@<statement time>`. */
export const opinionStatementId = (nodeId: string, at: string): string => `${nodeId}@${at}`;

const statementsSchema = z
  .array(z.object({ at: z.string(), statement: z.string() }).loose())
  .catch([]);

const toBlob = (v: Float32Array): Buffer => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const fromBlob = (b: Buffer): Float32Array =>
  new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

/** The vectors of a kind (all, or these ids), the newest model winning. Read only. */
export function readMindVectors(
  db: Db,
  kind: MindVectorKind,
  ids?: readonly string[],
  model?: string,
): Map<string, Float32Array> {
  if (ids?.length === 0) return new Map();
  const marks = ids?.map(() => '?').join(', ');
  const rows = db
    .prepare<unknown[], { item_id: string; vector: Buffer }>(
      `SELECT item_id, vector FROM mind_vectors WHERE item_kind = ?${marks !== undefined ? ` AND item_id IN (${marks})` : ''}${model !== undefined ? ' AND model = ?' : ''} ORDER BY updated_ms`,
    )
    .all(kind, ...(ids ?? []), ...(model !== undefined ? [model] : []));
  const out = new Map<string, Float32Array>();
  for (const r of rows) out.set(r.item_id, fromBlob(r.vector));
  return out;
}

/** Create the {@link MindVectorStore}. */
export function createMindVectorStore(db: Db, deps: { clock: Clock }): MindVectorStore {
  let lastMs = 0;
  return {
    pending(model, limit) {
      const have = new Map(
        db
          .prepare<[string], { k: string; content_hash: string }>(
            "SELECT item_kind || ':' || item_id AS k, content_hash FROM mind_vectors WHERE model = ? AND item_kind IN ('thought', 'opinion')",
          )
          .all(model)
          .map((r) => [r.k, r.content_hash]),
      );
      const out: PendingMindVector[] = [];
      const add = (kind: 'thought' | 'opinion', id: string, raw: string): boolean => {
        const text = raw.slice(0, 4000);
        const hash = embeddingHash(text);
        if (text.trim() !== '' && have.get(`${kind}:${id}`) !== hash)
          out.push({ kind, id, text, hash });
        return out.length >= limit;
      };
      for (const o of db
        .prepare<[], { id: string; data_json: string }>(
          "SELECT id, data_json FROM mind_nodes WHERE type = 'opinion' ORDER BY updated_at DESC",
        )
        .all()) {
        let data: unknown = {};
        try {
          data = (JSON.parse(o.data_json) as { statements?: unknown }).statements;
        } catch {
          data = [];
        }
        for (const s of statementsSchema.parse(data))
          if (add('opinion', opinionStatementId(o.id, s.at), s.statement)) return out;
      }
      for (const t of db
        .prepare<[], { id: string; text: string }>(
          'SELECT id, text FROM thoughts ORDER BY ts_ms DESC, id DESC',
        )
        .iterate())
        if (add('thought', t.id, t.text)) return out;
      return out;
    },
    put(kind, id, model, vector, hash) {
      const ms = Math.max(deps.clock.nowMs(), lastMs + 1);
      lastMs = ms;
      db.prepare(
        `INSERT INTO mind_vectors (item_kind, item_id, model, dims, vector, content_hash, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_kind, item_id, model) DO UPDATE SET dims = excluded.dims,
           vector = excluded.vector, content_hash = excluded.content_hash, updated_ms = excluded.updated_ms`,
      ).run(kind, id, model, vector.length, toBlob(vector), hash, ms);
    },
    get: (kind, ids, model) => readMindVectors(db, kind, ids, model),
    all: (kind) => readMindVectors(db, kind),
    count(kind) {
      return (
        db
          .prepare<[string], { n: number }>(
            'SELECT count(*) AS n FROM mind_vectors WHERE item_kind = ?',
          )
          .get(kind)?.n ?? 0
      );
    },
  };
}

/** A label of the owner on an influence candidate. */
export type InfluenceLabelValue = 'uses' | 'no' | 'unsure';
/** What kind of mind item a candidate is about. */
export type InfluenceKind = 'finding' | 'thought' | 'opinion';

/** One stored label. */
export type InfluenceLabel = {
  kind: InfluenceKind;
  runId: string;
  itemId: string;
  label: InfluenceLabelValue;
  similarity: number | null;
  labelledAt: string;
};

/** The owner's labels on influence candidates. They change nothing about her. */
export interface InfluenceLabelStore {
  /** Set (or replace) the label of one candidate. */
  set(l: Omit<InfluenceLabel, 'labelledAt'>): InfluenceLabel;
  all(): InfluenceLabel[];
}

/** Every label of the owner, oldest first. Read only. */
export function readInfluenceLabels(db: Db): InfluenceLabel[] {
  return db
    .prepare<
      [],
      {
        kind: InfluenceKind;
        run_id: string;
        item_id: string;
        label: InfluenceLabelValue;
        similarity: number | null;
        labelled_at: string;
      }
    >('SELECT * FROM influence_labels ORDER BY labelled_at')
    .all()
    .map((r) => ({
      kind: r.kind,
      runId: r.run_id,
      itemId: r.item_id,
      label: r.label,
      similarity: r.similarity,
      labelledAt: r.labelled_at,
    }));
}

/** Create the {@link InfluenceLabelStore}. */
export function createInfluenceLabelStore(db: Db, deps: { clock: Clock }): InfluenceLabelStore {
  return {
    set(l) {
      const labelledAt = deps.clock.now().toISOString();
      db.prepare(
        `INSERT INTO influence_labels (kind, run_id, item_id, label, similarity, labelled_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(kind, run_id, item_id) DO UPDATE SET label = excluded.label,
           similarity = excluded.similarity, labelled_at = excluded.labelled_at`,
      ).run(l.kind, l.runId, l.itemId, l.label, l.similarity, labelledAt);
      return { ...l, labelledAt };
    },
    all: () => readInfluenceLabels(db),
  };
}

/** The part of an embedder the mind vector index needs. */
export type MindEmbedder = {
  model: string;
  embed(
    texts: readonly string[],
    purpose: string,
  ): Promise<Result<Float32Array[], { code: string }>>;
};

/**
 * Embed up to `limit` thoughts and opinion statements still without a vector
 * (newest first, so new ones come within one run and older ones catch up over
 * runs), in calls of 50, purpose `mind_vectors`. Stops at the first refused call
 * (a spent budget, an outage) and says how far it got.
 */
export async function indexMindVectors(
  store: MindVectorStore,
  embedder: MindEmbedder,
  limit: number,
): Promise<string> {
  const todo = store.pending(embedder.model, limit);
  let done = 0;
  for (let i = 0; i < todo.length; i += 50) {
    const chunk = todo.slice(i, i + 50);
    const r = await embedder.embed(
      chunk.map((t) => t.text),
      'mind_vectors',
    );
    if (!r.ok) return `stopped after ${String(done)}: ${r.error.code}`;
    chunk.forEach((t, k) => {
      const v = r.value[k];
      if (v) store.put(t.kind, t.id, embedder.model, v, t.hash);
    });
    done += chunk.length;
  }
  return `${String(done)} embedded`;
}
