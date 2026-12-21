import { createHash } from 'node:crypto';
import type { Clock } from '@yuki/kernel';
import type { Db } from './db.js';
import type { MemoryKind } from './memories.js';
import { visibilitySql, type Audience } from './visibility.js';

/** A memory waiting for its vector (new, or its text changed since). */
export type PendingEmbedding = { id: string; text: string; hash: string };

/** A semantic hit: a memory id and its cosine similarity to the query. */
export type VectorHit = { id: string; similarity: number };

/**
 * Vectors of memories for semantic recall. A vector is only ever found
 * through its memory, filtered by the audience like every read.
 */
export interface EmbeddingStore {
  /** Live memories of these kinds without a current vector for `model`, oldest first. */
  pending(model: string, kinds: readonly MemoryKind[], limit: number): PendingEmbedding[];
  put(memoryId: string, model: string, vector: Float32Array, hash: string): void;
  /**
   * The most similar live memories the audience may see, best first, at or
   * above `minSimilarity`.
   */
  search(
    audience: Audience,
    model: string,
    query: Float32Array,
    opts: {
      kinds: readonly MemoryKind[];
      excludeIds: readonly string[];
      limit: number;
      minSimilarity: number;
    },
  ): VectorHit[];
  /**
   * The most similar live private memories (any kind, any private audience),
   * best first, at or above `minSimilarity`. Only for the output guard, which
   * compares a public output against everything that must not leave.
   */
  searchPrivate(
    model: string,
    query: Float32Array,
    opts: { limit: number; minSimilarity: number },
  ): VectorHit[];
  /** How many memories have a vector for `model`. */
  count(model: string): number;
}

/** The text a memory is embedded from (title and content). */
export function embeddingText(m: { title: string | null; content: string }): string {
  return `${m.title ? `${m.title}: ` : ''}${m.content}`.slice(0, 8000);
}

/** A short hash of the embedded text, so a changed memory is embedded again. */
export function embeddingHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

/** Cosine similarity of two vectors of the same length. */
export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

const toBlob = (v: Float32Array): Buffer => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const fromBlob = (b: Buffer): Float32Array =>
  new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

/**
 * Create the {@link EmbeddingStore}. Vectors are kept in memory once read
 * (a few thousand short vectors) and refreshed from the rows changed since.
 */
export function createEmbeddingStore(db: Db, deps: { clock: Clock }): EmbeddingStore {
  const cache = new Map<string, Map<string, Float32Array>>();
  const seenMs = new Map<string, number>();
  const refresh = (model: string): Map<string, Float32Array> => {
    const vectors = cache.get(model) ?? new Map<string, Float32Array>();
    const since = seenMs.get(model) ?? -1;
    const rows = db
      .prepare<[string, number], { memory_id: string; vector: Buffer; updated_ms: number }>(
        'SELECT memory_id, vector, updated_ms FROM embeddings WHERE model = ? AND updated_ms > ? ORDER BY updated_ms',
      )
      .all(model, since);
    for (const r of rows) {
      vectors.set(r.memory_id, fromBlob(r.vector));
      seenMs.set(model, r.updated_ms);
    }
    cache.set(model, vectors);
    return vectors;
  };
  const kindList = (kinds: readonly MemoryKind[]) => kinds.map(() => '?').join(', ');

  return {
    pending(model, kinds, limit) {
      const rows = db
        .prepare<
          unknown[],
          { id: string; title: string | null; content: string; hash: string | null }
        >(
          `SELECT m.id, m.title, m.content, e.content_hash AS hash FROM memories m
           LEFT JOIN embeddings e ON e.memory_id = m.id AND e.model = ?
           WHERE m.kind IN (${kindList(kinds)}) AND m.status IN ('open', 'done')
           ORDER BY m.created_at`,
        )
        .all(model, ...kinds);
      const out: PendingEmbedding[] = [];
      for (const r of rows) {
        const text = embeddingText(r);
        const hash = embeddingHash(text);
        if (r.hash === hash) continue;
        out.push({ id: r.id, text, hash });
        if (out.length >= limit) break;
      }
      return out;
    },
    put(memoryId, model, vector, hash) {
      // Strictly increasing per write, so the cache refresh never misses one.
      const ms = Math.max(deps.clock.nowMs(), (seenMs.get(`w:${model}`) ?? 0) + 1);
      seenMs.set(`w:${model}`, ms);
      db.prepare(
        `INSERT INTO embeddings (memory_id, model, dims, vector, content_hash, updated_ms) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(memory_id, model) DO UPDATE SET dims = excluded.dims, vector = excluded.vector,
           content_hash = excluded.content_hash, updated_ms = excluded.updated_ms`,
      ).run(memoryId, model, vector.length, toBlob(vector), hash, ms);
    },
    search(audience, model, query, opts) {
      const vectors = refresh(model);
      const vis = visibilitySql('visibility_json', audience);
      const exclude = new Set(opts.excludeIds);
      // Only memories the audience may see are ever compared.
      const ids = db
        .prepare<unknown[], { id: string }>(
          `SELECT id FROM memories WHERE kind IN (${kindList(opts.kinds)}) AND status IN ('open', 'done') AND ${vis.sql}`,
        )
        .all(...opts.kinds, ...vis.params);
      const hits: VectorHit[] = [];
      for (const { id } of ids) {
        if (exclude.has(id)) continue;
        const v = vectors.get(id);
        if (!v) continue;
        const similarity = cosine(query, v);
        if (similarity >= opts.minSimilarity) hits.push({ id, similarity });
      }
      return hits.sort((a, b) => b.similarity - a.similarity).slice(0, opts.limit);
    },
    searchPrivate(model, query, opts) {
      const vectors = refresh(model);
      const ids = db
        .prepare<[], { id: string }>(
          `SELECT id FROM memories WHERE status IN ('open', 'done') AND json_extract(visibility_json, '$.kind') = 'private'`,
        )
        .all();
      const hits: VectorHit[] = [];
      for (const { id } of ids) {
        const v = vectors.get(id);
        if (!v) continue;
        const similarity = cosine(query, v);
        if (similarity >= opts.minSimilarity) hits.push({ id, similarity });
      }
      return hits.sort((a, b) => b.similarity - a.similarity).slice(0, opts.limit);
    },
    count(model) {
      return (
        db
          .prepare<[string], { n: number }>('SELECT count(*) AS n FROM embeddings WHERE model = ?')
          .get(model)?.n ?? 0
      );
    },
  };
}
